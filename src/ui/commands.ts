/**
 * Command handlers (UI-11…19, UI-37). Every command that needs a host accepts a tree node
 * and otherwise asks with a QuickPick, so all of them also work from the command palette.
 * Feature-specific commands live in forwardCommands / sftpCommands / terminalCommands / editHost.
 */
import * as os from 'os'
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { AUTH_MODES, describeProfile, resolveUsername } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { parseQuickConnect } from '../config/quickConnect'
import { passwordKey } from '../config/secrets'
import { sftpUri } from '../sftp/sftpFileSystem'
import { openSshTerminal } from '../terminal/sshPty'
import { addRemoteFolder, askRemotePath, AUTH_LABELS, CommandContext, ensurePersistent, hostArg, pickHost, reportError , resolveHost } from './common'
import { registerEditHostCommands } from './editHost'
import { registerForwardCommands } from './forwardCommands'
import { registerSftpCommands } from './sftpCommands'
import { registerSearchCommands } from './searchCommands'
import { registerStatusCommands } from './statusBar'
import { registerTerminalCommands } from './terminalCommands'

export type { CommandContext } from './common'

// ---- host management -------------------------------------------------------------------

async function addHost (ctx: CommandContext): Promise<void> {
    const total = 5
    const title = (n: number) => `SSH: 호스트 추가 (${n}/${total})`

    const hostInput = await vscode.window.showInputBox({
        title: title(1),
        prompt: '서버 주소 (예: 192.168.0.10, example.com, user@host:2222)',
        ignoreFocusOut: true,
        validateInput: v => (parseQuickConnect(v) ? undefined : '올바른 주소를 입력하세요'),
    })
    if (hostInput === undefined) {
        return
    }
    const target = parseQuickConnect(hostInput)!

    const user = await vscode.window.showInputBox({
        title: title(2),
        prompt: '사용자 이름 (비워 두면 접속할 때마다 묻습니다)',
        value: target.user ?? '',
        ignoreFocusOut: true,
    })
    if (user === undefined) {
        return
    }

    const portStr = await vscode.window.showInputBox({
        title: title(3),
        prompt: '포트',
        value: String(target.port),
        ignoreFocusOut: true,
        validateInput: v => (/^\d+$/.test(v) && +v >= 1 && +v <= 65535 ? undefined : '1~65535 사이 숫자'),
    })
    if (portStr === undefined) {
        return
    }
    const port = parseInt(portStr, 10)

    const defaultName = describeProfile({ user: user.trim() || undefined, host: target.host, port })
    const name = await vscode.window.showInputBox({
        title: title(4),
        prompt: '표시 이름 (그룹을 쓰려면 설정에서 group 항목을 추가하세요)',
        value: defaultName,
        ignoreFocusOut: true,
    })
    if (name === undefined) {
        return
    }

    const authPick = await vscode.window.showQuickPick(
        AUTH_MODES.map(m => ({ ...AUTH_LABELS[m], mode: m })),
        { title: title(5), placeHolder: '인증 방식', ignoreFocusOut: true },
    )
    if (!authPick) {
        return
    }

    let privateKeys: string[] = []
    if (authPick.mode === 'publicKey') {
        const files = await vscode.window.showOpenDialog({
            title: '개인 키 파일 선택',
            defaultUri: vscode.Uri.file(posixPath.join(os.homedir().replace(/\\/g, '/'), '.ssh')),
            canSelectMany: true,
            openLabel: '이 키 사용',
        })
        if (!files?.length) {
            return
        }
        privateKeys = files.map(f => f.fsPath)
    }

    const fields: Record<string, unknown> = { name: name.trim() || defaultName, host: target.host }
    if (port !== 22) {
        fields.port = port
    }
    if (user.trim()) {
        fields.user = user.trim()
    }
    if (authPick.mode !== 'auto') {
        fields.auth = authPick.mode
    }
    if (privateKeys.length) {
        fields.privateKeys = privateKeys
    }
    const id = await ctx.store.addHost(fields)

    const connect = '지금 연결'
    const pick = await vscode.window.showInformationMessage(`SSH: '${fields.name}' 호스트를 추가했습니다.`, connect)
    const profile = ctx.store.get(id)
    if (pick === connect && profile) {
        openSshTerminal(profile, ctx.manager, ctx.logger)
    }
}

async function editHostJson (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = resolveHost(ctx, arg) ?? await pickHost(ctx, 'SSH: settings.json에서 편집', { allowQuick: false, filter: p => p.source === 'settings' })
    await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: `${CONFIG_SECTION}.hosts` } })
    if (!profile || profile.source !== 'settings') {
        return
    }
    const editor = vscode.window.activeTextEditor
    if (!editor) {
        return
    }
    const text = editor.document.getText()
    const at = text.indexOf(`"${profile.id}"`)
    if (at >= 0) {
        const pos = editor.document.positionAt(at)
        editor.selection = new vscode.Selection(pos, pos)
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
    }
}

async function deleteHost (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = resolveHost(ctx, arg) ?? await pickHost(ctx, 'SSH: 호스트 삭제', { allowQuick: false, filter: p => p.source === 'settings' })
    if (!profile) {
        return
    }
    if (profile.source !== 'settings') {
        void vscode.window.showInformationMessage('SSH: ~/.ssh/config 호스트는 해당 파일에서 직접 지워야 합니다.')
        return
    }
    const del = '삭제'
    const pick = await vscode.window.showWarningMessage(
        `'${profile.name}' 호스트를 삭제할까요?`,
        { modal: true, detail: '설정에서 지우고, 저장된 비밀번호도 함께 지웁니다.' },
        del,
    )
    if (pick !== del) {
        return
    }
    ctx.fs.release(profile.id)
    ctx.manager.disconnect(profile.id)
    await ctx.store.removeHost(profile.id)
}

async function setPassword (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, 'SSH: 비밀번호 저장', false)
    if (!profile) {
        return
    }
    let user = resolveUsername(profile.user, process.env)
    if (!user) {
        user = (await vscode.window.showInputBox({ title: `SSH: ${profile.name}`, prompt: '사용자 이름', ignoreFocusOut: true }))?.trim()
        if (!user) {
            return
        }
    }
    const pw = await vscode.window.showInputBox({
        title: `SSH: ${user}@${profile.host} 비밀번호 저장`,
        prompt: 'OS 키체인에 저장됩니다 (settings.json에는 저장하지 않음)',
        password: true,
        ignoreFocusOut: true,
    })
    if (pw === undefined) {
        return
    }
    await ctx.secrets.set(passwordKey(user, profile.host, profile.port), pw)
    await ctx.ui.clearDeclined(passwordKey(user, profile.host, profile.port))
    void vscode.window.showInformationMessage(`SSH: ${user}@${profile.host} 비밀번호를 저장했습니다.`)
}

async function forgetPassword (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, 'SSH: 저장된 비밀번호 삭제', false)
    if (!profile) {
        return
    }
    const user = resolveUsername(profile.user, process.env) ?? ctx.manager.get(profile.id)?.username
    if (!user) {
        void vscode.window.showInformationMessage('SSH: 사용자 이름이 정해지지 않은 호스트입니다.')
        return
    }
    await ctx.secrets.delete(passwordKey(user, profile.host, profile.port))
    void vscode.window.showInformationMessage(`SSH: ${user}@${profile.host} 의 저장된 비밀번호를 지웠습니다.`)
}

// ---- terminals & files -----------------------------------------------------------------

async function openTerminal (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, 'SSH: 연결')
    if (profile) {
        openSshTerminal(profile, ctx.manager, ctx.logger)
        void ctx.recent.add(profile.id)
    }
}

async function openRemoteFolder (ctx: CommandContext, arg: unknown): Promise<void> {
    let profile = await hostArg(ctx, arg, 'SSH: 원격 폴더 열기')
    if (!profile) {
        return
    }
    profile = await ensurePersistent(ctx, profile)
    if (!profile) {
        return
    }
    const remote = await askRemotePath(ctx, profile, `SSH: ${profile.name} — 원격 폴더 열기`)
    if (!remote) {
        return
    }
    await addRemoteFolder(ctx, profile, remote)
}

async function openRemoteFile (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, 'SSH: 원격 파일 열기')
    if (!profile) {
        return
    }
    const remote = await askRemotePath(ctx, profile, `SSH: ${profile.name} — 원격 파일 열기`)
    if (!remote) {
        return
    }
    const uri = sftpUri(profile.id, remote)
    const stat = await ctx.fs.stat(uri)
    if (stat.type & vscode.FileType.Directory) {
        throw new Error(`${remote} 는 폴더입니다. "원격 폴더 열기"를 사용하세요`)
    }
    await vscode.commands.executeCommand('vscode.open', uri)
}

async function disconnect (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = resolveHost(ctx, arg) ?? await pickHost(ctx, 'SSH: 연결 끊기', { allowQuick: false, filter: p => ctx.manager.isConnected(p.id) })
    if (!profile) {
        return
    }
    ctx.fs.release(profile.id)
    ctx.holds.release(profile.id)
    ctx.manager.disconnect(profile.id)
}

export function registerCommands (ctx: CommandContext): vscode.Disposable[] {
    const reg = registrar(ctx)
    return [
        ...registerForwardCommands(ctx, reg),
        ...registerSftpCommands(ctx, reg),
        ...registerSearchCommands(ctx, reg),
        ...registerStatusCommands(ctx, reg),
        ...registerTerminalCommands(ctx, reg),
        ...registerEditHostCommands(ctx, reg),
        reg('connect', '연결', arg => openTerminal(ctx, arg)),
        reg('newTerminal', '터미널 열기', arg => openTerminal(ctx, arg)),
        reg('addHost', '호스트 추가', () => addHost(ctx)),
        reg('editHostJson', '설정 편집', arg => editHostJson(ctx, arg)),
        reg('deleteHost', '호스트 삭제', arg => deleteHost(ctx, arg)),
        reg('openRemoteFolder', '원격 폴더 열기', arg => openRemoteFolder(ctx, arg)),
        reg('openRemoteFile', '원격 파일 열기', arg => openRemoteFile(ctx, arg)),
        reg('disconnect', '연결 끊기', arg => disconnect(ctx, arg)),
        reg('disconnectAll', '모든 연결 끊기', () => {
            for (const c of ctx.manager.connections()) {
                ctx.fs.release(c.profile.id)
            }
            ctx.holds.releaseAll()
            ctx.manager.disconnectAll()
        }),
        reg('setPassword', '비밀번호 저장', arg => setPassword(ctx, arg)),
        reg('forgetPassword', '비밀번호 삭제', arg => forgetPassword(ctx, arg)),
        reg('showLog', '로그 보기', () => ctx.showLog()),
        reg('refresh', '새로고침', () => ctx.store.reload()),
        reg('openSettings', '설정 열기', async () => {
            await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:idevel.dari-ssh')
        }),
    ]
}

export type Register = (id: string, what: string, fn: (...args: unknown[]) => Promise<void> | void) => vscode.Disposable

/** Registers `dari.<id>`; failures show an error with "다시 시도" that re-runs with the same arguments (UI-32). */
export function registrar (ctx: CommandContext): Register {
    return (id, what, fn) => {
        const run = async (...args: unknown[]): Promise<void> => {
            try {
                await fn(...args)
            } catch (e) {
                reportError(ctx, what, e, () => void run(...args))
            }
        }
        return vscode.commands.registerCommand(`${CONFIG_SECTION}.${id}`, run)
    }
}
