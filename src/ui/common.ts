/**
 * Shared pieces for command handlers: host picker with recent hosts and quick connect,
 * error reporting with retry, connection holds, remote path helpers.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { Logger } from '../core/log'
import { errorMessage, isCancelled } from '../core/util'
import { AuthMode, describeProfile, HostProfile } from '../config/profile'
import { ProfileStore } from '../config/profileStore'
import { parseQuickConnect } from '../config/quickConnect'
import { SecretStore } from '../config/secrets'
import { ConnectionManager } from '../ssh/connectionManager'
import { SshConnection } from '../ssh/connection'
import { SftpFileSystemProvider, sftpUri } from '../sftp/sftpFileSystem'
import { ForwardNode, profileFromArg } from './hostTree'
import { VscodeConnectionUi } from './prompts'

const RECENT_KEY = 'dari.recentHosts'
/** Stored ids; `dari.recentHostsCount` (default 5) decides how many are shown (DATA-14). */
const RECENT_STORED = 20

/** Recently used hosts, newest first (UI-13; Tabby kept these in localStorage). */
export class RecentHosts {
    constructor (private readonly state: vscode.Memento, private readonly shown: () => number = () => 5) { }

    ids (): string[] {
        return this.stored().slice(0, Math.max(0, this.shown()))
    }

    private stored (): string[] {
        return this.state.get<string[]>(RECENT_KEY, [])
    }

    async add (id: string): Promise<void> {
        await this.state.update(RECENT_KEY, [id, ...this.stored().filter(x => x !== id)].slice(0, RECENT_STORED))
    }
}

/**
 * Keeps a connection open without a terminal — used for "forwards only" connections (FWD-08).
 * Released on disconnect or when its last forward is stopped.
 */
export class ConnectionHolds {
    private holds = new Map<string, SshConnection>()

    constructor (private readonly manager: ConnectionManager) { }

    acquire (profile: HostProfile): SshConnection {
        const held = this.holds.get(profile.id)
        if (held && held.state !== 'disconnected') {
            return held
        }
        const conn = this.manager.acquire(profile, { shared: true })
        this.holds.set(profile.id, conn)
        conn.onDidChangeState(s => {
            if (s === 'disconnected' && this.holds.get(profile.id) === conn) {
                this.holds.delete(profile.id)
            }
        })
        return conn
    }

    release (id: string): void {
        const conn = this.holds.get(id)
        if (conn) {
            this.holds.delete(id)
            conn.unref()
        }
    }

    releaseAll (): void {
        for (const id of [...this.holds.keys()]) {
            this.release(id)
        }
    }
}

export interface CommandContext {
    store: ProfileStore
    manager: ConnectionManager
    fs: SftpFileSystemProvider
    secrets: SecretStore
    logger: Logger
    showLog: () => void
    ui: VscodeConnectionUi
    recent: RecentHosts
    holds: ConnectionHolds
}

export const AUTH_LABELS: Record<AuthMode, { label: string, detail: string }> = {
    auto: { label: '$(lightbulb) 자동', detail: '에이전트 → 개인 키 → 비밀번호 순서로 시도 (권장)' },
    password: { label: '$(symbol-key) 비밀번호', detail: '비밀번호만 사용' },
    publicKey: { label: '$(key) 개인 키', detail: '지정한 개인 키 파일 사용' },
    agent: { label: '$(person) SSH 에이전트', detail: 'ssh-agent / Windows OpenSSH 에이전트' },
    keyboardInteractive: { label: '$(keyboard) 대화형 (OTP)', detail: '서버가 묻는 질문에 답하는 방식 (2단계 인증 등)' },
}

interface HostPick extends vscode.QuickPickItem {
    profile?: HostProfile
    quick?: string
}

/** Host chooser: recent hosts first, then all; typing `user@host:port` offers a quick connection (UI-11/12/13). */
export async function pickHost (ctx: CommandContext, title: string, opts: { allowQuick: boolean, filter?: (p: HostProfile) => boolean }): Promise<HostProfile | undefined> {
    const hosts = ctx.store.all().filter(p => (opts.filter ? opts.filter(p) : true))
    const toItem = (p: HostProfile): HostPick => ({
        label: `$(${ctx.manager.isConnected(p.id) ? 'vm-running' : 'vm'}) ${p.name}`,
        description: describeProfile(p),
        detail: p.source === 'sshConfig' ? '~/.ssh/config' : p.group,
        profile: p,
    })
    const recentIds = ctx.recent.ids().filter(id => hosts.some(h => h.id === id))
    const recent = recentIds.map(id => hosts.find(h => h.id === id)!)
    const rest = hosts.filter(h => !recentIds.includes(h.id))
    const base: HostPick[] = recent.length
        ? [
            { label: '최근', kind: vscode.QuickPickItemKind.Separator },
            ...recent.map(toItem),
            { label: '전체', kind: vscode.QuickPickItemKind.Separator },
            ...rest.map(toItem),
        ]
        : rest.map(toItem)

    const qp = vscode.window.createQuickPick<HostPick>()
    qp.title = title
    qp.placeholder = opts.allowQuick ? '호스트를 고르거나 user@host:port 를 입력하세요' : '호스트를 고르세요'
    qp.matchOnDescription = true
    qp.items = base
    if (opts.allowQuick) {
        qp.onDidChangeValue(value => {
            const target = parseQuickConnect(value)
            const exact = hosts.some(h => describeProfile(h) === value.trim())
            qp.items = target && !exact
                ? [{ label: `$(plug) 빠른 연결: ${value.trim()}`, description: '저장하지 않고 바로 연결', quick: value.trim(), alwaysShow: true }, ...base]
                : base
        })
    }
    const picked = await new Promise<HostPick | undefined>(resolve => {
        qp.onDidAccept(() => {
            resolve(qp.selectedItems[0])
            qp.hide()
        })
        qp.onDidHide(() => {
            resolve(undefined)
            qp.dispose()
        })
        qp.show()
    })
    if (!picked) {
        return undefined
    }
    if (picked.quick) {
        return ctx.store.addQuick(parseQuickConnect(picked.quick)!, picked.quick)
    }
    return picked.profile
}

/**
 * The host a command was invoked for: a tree node, or — from keybindings / other extensions —
 * a host id or name, `{ host: 'name' }` or `{ profileId: 'id' }` (UI-38).
 */
export function resolveHost (ctx: CommandContext, arg: unknown): HostProfile | undefined {
    const fromNode = profileFromArg(arg) ?? (arg instanceof ForwardNode ? arg.profile : undefined)
    if (fromNode) {
        return fromNode
    }
    if (typeof arg === 'string') {
        return ctx.store.findByRef(arg)
    }
    if (arg && typeof arg === 'object' && !(arg instanceof vscode.Uri)) {
        const ref = (arg as { profileId?: unknown, host?: unknown }).profileId ?? (arg as { host?: unknown }).host
        if (typeof ref === 'string') {
            return ctx.store.findByRef(ref)
        }
    }
    return undefined
}

export async function hostArg (ctx: CommandContext, arg: unknown, title: string, allowQuick = true): Promise<HostProfile | undefined> {
    return resolveHost(ctx, arg) ?? pickHost(ctx, title, { allowQuick })
}

/** Error notification with "다시 시도" (UI-32) and "로그 보기". */
export function reportError (ctx: CommandContext, what: string, e: unknown, retry?: () => void): void {
    if (isCancelled(e)) {
        return
    }
    ctx.logger.error(`${what}: ${errorMessage(e)}`)
    const actions = retry ? ['다시 시도', '로그 보기'] : ['로그 보기']
    void vscode.window.showErrorMessage(`SSH: ${what} — ${errorMessage(e)}`, ...actions).then(pick => {
        if (pick === '다시 시도') {
            retry?.()
        } else if (pick === '로그 보기') {
            ctx.showLog()
        }
    })
}

/** Connects with a cancellable progress notification. */
export async function connectWithProgress (conn: SshConnection): Promise<void> {
    if (conn.state === 'connected') {
        return
    }
    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `SSH: ${conn.profile.name} 연결 중…`, cancellable: true },
        (_progress, token) => {
            const abort = new AbortController()
            token.onCancellationRequested(() => abort.abort())
            return conn.connect(abort.signal)
        },
    )
}

/** Quick-connect hosts vanish on reload; offer to save one before it becomes a workspace folder. */
export async function ensurePersistent (ctx: CommandContext, profile: HostProfile): Promise<HostProfile | undefined> {
    if (profile.source !== 'quick') {
        return profile
    }
    const save = '호스트로 저장'
    const pick = await vscode.window.showWarningMessage(
        '빠른 연결 호스트는 창을 다시 로드하면 사라져서, 작업 영역 폴더로 열면 다시 열 수 없습니다.',
        { modal: true, detail: '호스트 목록에 저장한 뒤 엽니다.' },
        save,
    )
    if (pick !== save) {
        return undefined
    }
    const fields: Record<string, unknown> = { name: profile.name, host: profile.host }
    if (profile.port !== 22) {
        fields.port = profile.port
    }
    if (profile.user) {
        fields.user = profile.user
    }
    const id = await ctx.store.addHost(fields)
    return ctx.store.get(id)
}

export async function askRemotePath (ctx: CommandContext, profile: HostProfile, title: string, start?: string): Promise<string | undefined> {
    const initial = start ?? profile.remotePath ?? await ctx.fs.homeDirectory(profile.id)
    const value = await vscode.window.showInputBox({
        title,
        prompt: '원격 경로 (절대 경로)',
        value: initial,
        ignoreFocusOut: true,
        validateInput: v => (v.trim().startsWith('/') ? undefined : '/ 로 시작하는 절대 경로를 입력하세요'),
    })
    return value === undefined ? undefined : posixPath.normalize(value.trim())
}

/** Adds sftp://<host>/<path> as a workspace folder and shows the explorer. */
export async function addRemoteFolder (ctx: CommandContext, profile: HostProfile, remote: string): Promise<void> {
    const uri = sftpUri(profile.id, remote)
    const stat = await ctx.fs.stat(uri)
    if (!(stat.type & vscode.FileType.Directory)) {
        throw new Error(`${remote} 는 폴더가 아닙니다`)
    }
    const folders = vscode.workspace.workspaceFolders ?? []
    if (!folders.some(f => f.uri.toString() === uri.toString())) {
        const ok = vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name: `${profile.name}: ${remote}` })
        if (!ok) {
            throw new Error('작업 영역에 폴더를 추가하지 못했습니다')
        }
    }
    void ctx.recent.add(profile.id)
    await vscode.commands.executeCommand('workbench.view.explorer')
}

/** Validates "host:port" / "[v6]:port" / "port" (host defaults to localhost). */
export function parseTarget (s: string): { host: string, port: number } | undefined {
    const v = s.trim()
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(v) ?? /^([^:]+):(\d+)$/.exec(v) ?? /^()(\d+)$/.exec(v)
    if (!m) {
        return undefined
    }
    const port = parseInt(m[2], 10)
    if (port < 1 || port > 65535) {
        return undefined
    }
    return { host: m[1] || 'localhost', port }
}
