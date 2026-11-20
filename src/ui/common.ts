/**
 * Shared pieces for command handlers: host picker with recent hosts and quick connect,
 * error reporting with retry, connection holds, remote path helpers.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { errorMessage, isCancelled } from '../core/util'
import { AuthMode, describeProfile, HostProfile } from '../config/profile'
import { ProfileStore } from '../config/profileStore'
import { parseQuickConnect } from '../config/quickConnect'
import { SecretStore } from '../config/secrets'
import { ConnectionManager } from '../ssh/connectionManager'
import { KnownHostsStore } from '../ssh/knownHosts'
import { SshConnection } from '../ssh/connection'
import { SftpFileSystemProvider, sftpUri } from '../sftp/sftpFileSystem'
import { BrowseMode } from '../sftp/remoteBrowser'
import { browseRemote } from './remoteBrowser'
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
    /** Trusted host keys (~/.ssh/known_hosts + extension storage) — host key manager */
    knownHosts: KnownHostsStore
    /** Root of the installed extension (Webview assets) */
    extensionUri: vscode.Uri
    /**
     * SEC-26: running under the extension test host (ExtensionMode.Test). Only then do command
     * arguments skip confirmations, pickers and previews (src/core/unattended.ts).
     */
    testMode: boolean
}

/** Quick pick labels per auth mode (a function: translations are only available after activation). */
export function authLabels (): Record<AuthMode, { label: string, detail: string }> {
    return {
        auto: { label: t('$(lightbulb) Automatic'), detail: t('Tries agent → private key → password, in that order (recommended)') },
        password: { label: t('$(symbol-key) Password'), detail: t('Password only') },
        publicKey: { label: t('$(key) Private key'), detail: t('Uses the specified private key files') },
        agent: { label: t('$(person) SSH agent'), detail: t('ssh-agent / Windows OpenSSH agent') },
        keyboardInteractive: { label: t('$(keyboard) Interactive (OTP)'), detail: t('Answers questions asked by the server (two-factor authentication, etc.)') },
    }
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
            { label: t('Recent'), kind: vscode.QuickPickItemKind.Separator },
            ...recent.map(toItem),
            { label: t('All'), kind: vscode.QuickPickItemKind.Separator },
            ...rest.map(toItem),
        ]
        : rest.map(toItem)

    const qp = vscode.window.createQuickPick<HostPick>()
    qp.title = title
    qp.placeholder = opts.allowQuick ? t('Pick a host or type user@host:port') : t('Pick a host')
    qp.matchOnDescription = true
    qp.items = base
    if (opts.allowQuick) {
        qp.onDidChangeValue(value => {
            const target = parseQuickConnect(value)
            const exact = hosts.some(h => describeProfile(h) === value.trim())
            qp.items = target && !exact
                ? [{ label: t('$(plug) Quick connect: {0}', value.trim()), description: t('Connect right away without saving'), quick: value.trim(), alwaysShow: true }, ...base]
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

/** Error notification with "Retry" (UI-32) and "Show log". */
export function reportError (ctx: CommandContext, what: string, e: unknown, retry?: () => void): void {
    if (isCancelled(e)) {
        return
    }
    ctx.logger.error(`${what}: ${errorMessage(e)}`)
    const retryLabel = t('Retry')
    const showLog = t('Show log')
    const actions = retry ? [retryLabel, showLog] : [showLog]
    void vscode.window.showErrorMessage(t('SSH: {0} — {1}', what, errorMessage(e)), ...actions).then(pick => {
        if (pick === retryLabel) {
            retry?.()
        } else if (pick === showLog) {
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
        { location: vscode.ProgressLocation.Notification, title: t('SSH: Connecting to {0}…', conn.profile.name), cancellable: true },
        (_progress, token) => {
            const abort = new AbortController()
            token.onCancellationRequested(() => abort.abort())
            return conn.connect(abort.signal)
        },
    )
}

/** Runs `fn` on a shared connection to the host (connecting first when needed), then lets it go */
export async function withConnection<T> (ctx: CommandContext, profile: HostProfile, fn: (conn: SshConnection) => Promise<T>): Promise<T> {
    const conn = ctx.manager.acquire(profile, { shared: true })
    try {
        if (conn.state !== 'connected') {
            await conn.connect()
        }
        return await fn(conn)
    } finally {
        conn.unref()
    }
}

/** Quick-connect hosts vanish on reload; offer to save one before it becomes a workspace folder. */
export async function ensurePersistent (ctx: CommandContext, profile: HostProfile): Promise<HostProfile | undefined> {
    if (profile.source !== 'quick') {
        return profile
    }
    const save = t('Save as host')
    const pick = await vscode.window.showWarningMessage(
        t('Quick connect hosts disappear when the window reloads, so a workspace folder opened from one cannot be reopened.'),
        { modal: true, detail: t('The host will be saved to the host list, then opened.') },
        save,
    )
    if (pick !== save) {
        return undefined
    }
    return saveQuickHost(ctx, profile)
}

/** Saves a quick-connect host (user@host:port) to the host list (TERM-23). */
export async function saveQuickHost (ctx: CommandContext, profile: HostProfile, loginUser?: string): Promise<HostProfile | undefined> {
    const fields: Record<string, unknown> = { name: profile.name, host: profile.host }
    if (profile.port !== 22) {
        fields.port = profile.port
    }
    const user = profile.user ?? loginUser
    if (user) {
        fields.user = user
    }
    const id = await ctx.store.addHost(fields)
    return ctx.store.get(id)
}

/** Lets the user pick a remote folder (or file) by browsing the server (SFTP-25). */
export function askRemotePath (
    ctx: CommandContext, profile: HostProfile, title: string, start?: string,
    opts: { mode?: BrowseMode, selectLabel?: string } = {},
): Promise<string | undefined> {
    return browseRemote(ctx, profile, { title, start, mode: opts.mode ?? 'folder', selectLabel: opts.selectLabel })
}

/** Adds sftp://<host>/<path> as a workspace folder and shows the explorer. */
export async function addRemoteFolder (ctx: CommandContext, profile: HostProfile, remote: string): Promise<void> {
    const uri = sftpUri(profile.id, remote)
    const stat = await ctx.fs.stat(uri)
    if (!(stat.type & vscode.FileType.Directory)) {
        throw new Error(t('{0} is not a folder', remote))
    }
    const folders = vscode.workspace.workspaceFolders ?? []
    if (!folders.some(f => f.uri.toString() === uri.toString())) {
        const ok = vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name: `${profile.name}: ${remote}` })
        if (!ok) {
            throw new Error(t('Could not add the folder to the workspace'))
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
