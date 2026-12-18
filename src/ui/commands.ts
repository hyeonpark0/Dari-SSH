/**
 * Command handlers (UI-11…19, UI-37). Every command that needs a host accepts a tree node
 * and otherwise asks with a QuickPick, so all of them also work from the command palette.
 * Feature-specific commands live in forwardCommands / sftpCommands / terminalCommands / editHost.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { mustConfirm } from '../core/unattended'
import { AUTH_MODES, AuthMode, describeProfile, resolveUsername } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { parseQuickConnect } from '../config/quickConnect'
import { hostPasswordKey } from '../config/secrets'
import { sftpUri, SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { openSshTerminal } from '../terminal/sshPty'
import { addRemoteFolder, askRemotePath, authLabels, CommandContext, ensurePersistent, hostArg, pickHost, reportError , resolveHost } from './common'
import { profileFromArg } from './hostTree'
import { pickPrivateKeyFiles } from './keyFilePicker'
import { registerEditHostCommands } from './editHost'
import { registerForwardCommands } from './forwardCommands'
import { registerSftpCommands } from './sftpCommands'
import { registerSudoCommands } from './sudoFiles'
import { registerSearchCommands } from './searchCommands'
import { registerStatusCommands } from './statusBar'
import { registerImportCommands } from './importTabby'
import { registerInventoryImportCommands } from './importInventory'
import { registerExportCommands } from './exportSshConfig'
import { registerMoveCommands } from './hostMove'
import { registerKeySetupCommands } from './keySetup'
import { registerKeyManagerCommands } from './keyManager'
import { registerSnippetCommands } from './snippetCommands'
import { registerPacedSendCommands } from './pacedSend'
import { registerMultiRunCommands } from './multiRun'
import { registerLogCommands } from './terminalLogging'
import { registerHighlightCommands } from './terminalHighlight'
import { registerSuggestCommands } from './terminalSuggest'
import { registerTriggerCommands } from './terminalTriggers'
import { registerSyncCommands } from './sync'
import { registerServerStatusCommands } from './serverStatus'
import { registerFollowCommands } from './followFile'
import { registerDockerCommands } from './docker'
import { registerComposeCommands } from './compose'
import { registerServiceCommands } from './services'
import { registerPortCommands } from './serverPorts'
import { registerDiskUsageCommands } from './diskUsage'
import { registerProcessCommands } from './processes'
import { registerCrontab } from './crontab'
import { registerTimerCommands } from './timers'
import { registerPackageUpdateCommands } from './packageUpdates'
import { registerLoginHistoryCommands } from './loginHistory'
import { registerUserAccountCommands } from './userAccounts'
import { registerAuthorizedKeysCommands } from './authorizedKeys'
import { registerRecentErrorsCommands } from './recentErrors'
import { registerTlsCertificateCommands } from './tlsCertificates'
import { registerFirewallCommands } from './firewall'
import { registerHostKeyCommands } from './hostKeys'
import { registerFtpCertificateCommands } from './ftpCertificates'
import { registerNetworkCommands } from './network'
import { registerHostDiffCommands } from './hostDiff'
import { registerFleetCommands } from './fleet'
import { registerWebServerCommands } from './webServer'
import { registerOutputDocuments } from './outputDocument'
import { registerTerminalCommands } from './terminalCommands'
import { setupBroadcast } from './broadcast'
import { registerTerminalNotifyCommands } from './terminalNotify'
import { registerZmodemCommands } from './zmodem'
import { registerAuthProfileCommands } from './authProfiles'
import { EXTENSION_ID } from './conflicts'

export type { CommandContext } from './common'

// ---- host management -------------------------------------------------------------------

/** Settings fields of a new host: defaults (port 22, no user, auto auth, no keys) are left out */
function newHostFields (h: { name: string, host: string, port: number, user: string, auth: AuthMode, privateKeys: string[] }): Record<string, unknown> {
    const fields: Record<string, unknown> = { name: h.name, host: h.host }
    if (h.port !== 22) {
        fields.port = h.port
    }
    if (h.user) {
        fields.user = h.user
    }
    if (h.auth !== 'auto') {
        fields.auth = h.auth
    }
    if (h.privateKeys.length) {
        fields.privateKeys = h.privateKeys
    }
    return fields
}

async function addHost (ctx: CommandContext): Promise<void> {
    const total = 5
    const title = (n: number) => t('SSH: Add host ({0}/{1})', n, total)

    const hostInput = await vscode.window.showInputBox({
        title: title(1),
        prompt: t('Server address (e.g. 192.168.0.10, example.com, user@host:2222)'),
        ignoreFocusOut: true,
        validateInput: v => (parseQuickConnect(v) ? undefined : t('Enter a valid address')),
    })
    if (hostInput === undefined) {
        return
    }
    const target = parseQuickConnect(hostInput)!

    const user = await vscode.window.showInputBox({
        title: title(2),
        prompt: t('User name (leave empty to be asked on every connection)'),
        value: target.user ?? '',
        ignoreFocusOut: true,
    })
    if (user === undefined) {
        return
    }

    const portStr = await vscode.window.showInputBox({
        title: title(3),
        prompt: t('Port'),
        value: String(target.port),
        ignoreFocusOut: true,
        validateInput: v => (/^\d+$/.test(v) && +v >= 1 && +v <= 65535 ? undefined : t('A number between 1 and 65535')),
    })
    if (portStr === undefined) {
        return
    }
    const port = parseInt(portStr, 10)

    const defaultName = describeProfile({ user: user.trim() || undefined, host: target.host, port })
    const name = await vscode.window.showInputBox({
        title: title(4),
        prompt: t('Display name (to use groups, add a group entry in the settings)'),
        value: defaultName,
        ignoreFocusOut: true,
    })
    if (name === undefined) {
        return
    }

    const labels = authLabels()
    const authPick = await vscode.window.showQuickPick(
        AUTH_MODES.map(m => ({ ...labels[m], mode: m })),
        { title: title(5), placeHolder: t('Authentication method'), ignoreFocusOut: true },
    )
    if (!authPick) {
        return
    }

    let privateKeys: string[] = []
    if (authPick.mode === 'publicKey') {
        const picked = await pickPrivateKeyFiles()
        if (!picked) {
            return
        }
        privateKeys = picked
    }

    const fields = newHostFields({ name: name.trim() || defaultName, host: target.host, port, user: user.trim(), auth: authPick.mode, privateKeys })
    const id = await ctx.store.addHost(fields)

    const connect = t('Connect now')
    const pick = await vscode.window.showInformationMessage(t('SSH: Added host \'{0}\'.', String(fields.name)), connect)
    const profile = ctx.store.get(id)
    if (pick === connect && profile) {
        openSshTerminal(profile, ctx.manager, ctx.logger)
    }
}

async function editHostJson (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Edit in settings.json'), { allowQuick: false, filter: p => p.source === 'settings' })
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
    const profile = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Delete host'), { allowQuick: false, filter: p => p.source === 'settings' })
    if (!profile) {
        return
    }
    if (profile.source !== 'settings') {
        void vscode.window.showInformationMessage(t('SSH: ~/.ssh/config hosts must be removed from that file directly.'))
        return
    }
    const del = t('Delete')
    const pick = await vscode.window.showWarningMessage(
        t('Delete host \'{0}\'?', profile.name),
        { modal: true, detail: t('It is removed from the settings, together with its saved password.') },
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
    const profile = await hostArg(ctx, arg, t('SSH: Save password'), false)
    if (!profile) {
        return
    }
    let user = resolveUsername(profile.user, process.env)
    if (!user) {
        user = (await vscode.window.showInputBox({ title: `SSH: ${profile.name}`, prompt: t('User name'), ignoreFocusOut: true }))?.trim()
        if (!user) {
            return
        }
    }
    // DATA-28: hosts that take their user from an authentication profile share the profile's password
    const shared = profile.authProfilePassword ? profile.authProfileName : undefined
    const pw = await vscode.window.showInputBox({
        title: t('SSH: Save password for {0}@{1}', user, profile.host),
        prompt: shared
            ? t('Saved for the authentication profile {0}: every host that uses it logs in with this password', shared)
            : t('Stored in the OS keychain (not in settings.json)'),
        password: true,
        ignoreFocusOut: true,
    })
    if (pw === undefined) {
        return
    }
    await ctx.secrets.set(hostPasswordKey(profile, user), pw)
    await ctx.ui.clearDeclined(hostPasswordKey(profile, user))
    void vscode.window.showInformationMessage(t('SSH: Saved the password for {0}@{1}.', user, profile.host))
}

async function forgetPassword (ctx: CommandContext, arg: unknown): Promise<void> {
    // SEC-26: a host picked or clicked in the tree is the user's choice; one named in an argument is asked about first
    const named = profileFromArg(arg) === undefined && resolveHost(ctx, arg) !== undefined
    const profile = await hostArg(ctx, arg, t('SSH: Delete saved password'), false)
    if (!profile) {
        return
    }
    const user = resolveUsername(profile.user, process.env) ?? ctx.manager.get(profile.id)?.username
    if (!user && !profile.authProfilePassword) {
        void vscode.window.showInformationMessage(t('SSH: This host has no user name set.'))
        return
    }
    if (named && mustConfirm(ctx.testMode, false)) {
        const del = t('Delete')
        const question = profile.authProfilePassword && profile.authProfileName
            ? t('Delete the password saved for the authentication profile {0}?', profile.authProfileName)
            : t('Delete the saved password for {0}@{1}?', user ?? '', profile.host)
        const detail = t('It is removed from the OS keychain. The password is asked again when connecting.')
        if (await vscode.window.showWarningMessage(question, { modal: true, detail }, del) !== del) {
            return
        }
    }
    await ctx.secrets.delete(hostPasswordKey(profile, user ?? ''))
    void vscode.window.showInformationMessage(profile.authProfilePassword && profile.authProfileName
        ? t('SSH: Deleted the password saved for the authentication profile {0}.', profile.authProfileName)
        : t('SSH: Deleted the saved password for {0}@{1}.', user ?? '', profile.host))
}

// ---- terminals & files -----------------------------------------------------------------

async function openTerminal (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, t('SSH: Connect'))
    if (profile) {
        openSshTerminal(profile, ctx.manager, ctx.logger)
        void ctx.recent.add(profile.id)
    }
}

async function openRemoteFolder (ctx: CommandContext, arg: unknown): Promise<void> {
    let profile = await hostArg(ctx, arg, t('SSH: Open remote folder'))
    if (!profile) {
        return
    }
    profile = await ensurePersistent(ctx, profile)
    if (!profile) {
        return
    }
    const remote = await askRemotePath(ctx, profile, t('SSH: {0} — Open remote folder', profile.name))
    if (!remote) {
        return
    }
    await addRemoteFolder(ctx, profile, remote)
}

async function openRemoteFile (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, t('SSH: Open remote file'))
    if (!profile) {
        return
    }
    const remote = await askRemotePath(ctx, profile, t('SSH: {0} — Open remote file', profile.name), undefined, { mode: 'file' })
    if (!remote) {
        return
    }
    const uri = sftpUri(profile.id, remote)
    const stat = await ctx.fs.stat(uri)
    if (stat.type & vscode.FileType.Directory) {
        throw new Error(t('{0} is a folder. Use "Open remote folder" instead', remote))
    }
    await vscode.commands.executeCommand('vscode.open', uri)
}

/** UI-36: remote folders of these hosts are open in the explorer — ask before disconnecting */
async function confirmDisconnect (hostIds: string[]): Promise<boolean> {
    const open = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === SFTP_SCHEME && hostIds.includes(f.uri.authority))
    if (!open.length) {
        return true
    }
    const disconnect = t('Disconnect')
    const pick = await vscode.window.showWarningMessage(
        t('{0} remote folder(s) of this connection are open in the Explorer. Disconnect anyway?', open.length),
        { modal: true, detail: t('Open remote files can\'t be saved until you reconnect (opening a file reconnects automatically).') },
        disconnect,
    )
    return pick === disconnect
}

async function disconnect (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Disconnect'), { allowQuick: false, filter: p => ctx.manager.isConnected(p.id) || !!ctx.fs.ftp?.isConnected(p.id) })
    if (!profile || !await confirmDisconnect([profile.id])) {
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
        ...registerSudoCommands(ctx, reg),
        ...registerSearchCommands(ctx, reg),
        ...registerStatusCommands(ctx, reg),
        ...registerImportCommands(ctx, reg),
        ...registerInventoryImportCommands(ctx, reg),
        ...registerExportCommands(ctx, reg),
        ...registerMoveCommands(ctx, reg),
        ...registerKeySetupCommands(ctx, reg),
        ...registerKeyManagerCommands(ctx, reg),
        ...registerSnippetCommands(ctx, reg),
        ...registerPacedSendCommands(ctx, reg),
        ...registerMultiRunCommands(ctx, reg),
        ...registerLogCommands(ctx, reg),
        ...registerHighlightCommands(ctx, reg),
        ...registerSuggestCommands(ctx, reg),
        ...registerTriggerCommands(ctx, reg),
        ...registerSyncCommands(ctx, reg),
        ...registerServerStatusCommands(ctx, reg),
        ...registerFollowCommands(ctx, reg),
        ...registerDockerCommands(ctx, reg),
        ...registerComposeCommands(ctx, reg),
        ...registerServiceCommands(ctx, reg),
        ...registerPortCommands(ctx, reg),
        ...registerDiskUsageCommands(ctx, reg),
        ...registerProcessCommands(ctx, reg),
        ...registerCrontab(ctx, reg),
        ...registerTimerCommands(ctx, reg),
        ...registerPackageUpdateCommands(ctx, reg),
        ...registerLoginHistoryCommands(ctx, reg),
        ...registerRecentErrorsCommands(ctx, reg),
        ...registerTlsCertificateCommands(ctx, reg),
        ...registerFirewallCommands(ctx, reg),
        ...registerHostKeyCommands(ctx, reg),
        ...registerFtpCertificateCommands(ctx, reg),
        ...registerNetworkCommands(ctx, reg),
        ...registerUserAccountCommands(ctx, reg),
        ...registerAuthorizedKeysCommands(ctx, reg),
        ...registerWebServerCommands(ctx, reg),
        ...registerHostDiffCommands(ctx, reg),
        ...registerFleetCommands(ctx, reg),
        registerOutputDocuments(),
        ...registerTerminalCommands(ctx, reg),
        ...setupBroadcast(reg, ctx.testMode),
        ...registerTerminalNotifyCommands(reg),
        ...registerZmodemCommands(reg, ctx.testMode),
        ...registerEditHostCommands(ctx, reg),
        ...registerAuthProfileCommands(ctx, reg),
        reg('connect', t('Connect'), arg => openTerminal(ctx, arg)),
        reg('newTerminal', t('Open terminal'), arg => openTerminal(ctx, arg)),
        reg('addHost', t('Add host'), () => addHost(ctx)),
        reg('editHostJson', t('Edit settings'), arg => editHostJson(ctx, arg)),
        reg('deleteHost', t('Delete host'), arg => deleteHost(ctx, arg)),
        reg('openRemoteFolder', t('Open remote folder'), arg => openRemoteFolder(ctx, arg)),
        reg('openRemoteFile', t('Open remote file'), arg => openRemoteFile(ctx, arg)),
        reg('disconnect', t('Disconnect'), arg => disconnect(ctx, arg)),
        reg('disconnectAll', t('Disconnect all'), async () => {
            const ftpIds = ctx.fs.ftp?.connectedIds() ?? []
            if (!await confirmDisconnect([...ctx.manager.connections().map(c => c.profile.id), ...ftpIds])) {
                return
            }
            for (const id of ftpIds) {
                ctx.fs.release(id)
            }
            for (const c of ctx.manager.connections()) {
                ctx.fs.release(c.profile.id)
            }
            ctx.holds.releaseAll()
            ctx.manager.disconnectAll()
        }),
        reg('setPassword', t('Save password'), arg => setPassword(ctx, arg)),
        reg('forgetPassword', t('Delete password'), arg => forgetPassword(ctx, arg)),
        reg('showLog', t('Show log'), () => ctx.showLog()),
        reg('refresh', t('Refresh'), () => ctx.store.reload()),
        reg('openSettings', t('Open settings'), async () => {
            await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`)
        }),
    ]
}

export type Register = (id: string, what: string, fn: (...args: unknown[]) => unknown) => vscode.Disposable

/** Registers `dari.<id>`; failures show an error with "Retry" that re-runs with the same arguments (UI-32). */
export function registrar (ctx: CommandContext): Register {
    return (id, what, fn) => {
        // The result goes back to executeCommand callers (e.g. the local port of a forward)
        const run = async (...args: unknown[]): Promise<unknown> => {
            try {
                return await fn(...args)
            } catch (e) {
                reportError(ctx, what, e, () => void run(...args))
                return undefined
            }
        }
        return vscode.commands.registerCommand(`${CONFIG_SECTION}.${id}`, run)
    }
}
