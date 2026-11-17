/**
 * Host editing without opening settings.json (UI-16, UI-19, DATA-24).
 * A field menu instead of Tabby's tabbed profile editor; "Edit in settings.json" covers the rest.
 */
import * as os from 'os'
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { AUTH_MODES, BACKSPACE_MODES, describeProfile, HostProfile, SESSION_END_MODES, SessionEndMode } from '../config/profile'
import { parseQuickConnect } from '../config/quickConnect'
import { describeForward, forwardToSetting } from '../forward/spec'
import { authLabels, CommandContext, pickHost , resolveHost } from './common'
import type { Register } from './commands'
import { openHostEditor } from './hostEditor'
import { describeAuthProfile } from './authProfiles'

type Field = vscode.QuickPickItem & { key: string }

function show (v: unknown): string {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) {
        return t('(none)')
    }
    return Array.isArray(v) ? v.join(', ') : String(v)
}

async function text (title: string, prompt: string, value: string | undefined, validate?: (v: string) => string | undefined): Promise<string | undefined> {
    return vscode.window.showInputBox({ title, prompt, value: value ?? '', ignoreFocusOut: true, validateInput: validate })
}

/** Returns the patch for one field, or undefined when cancelled. `{}` = no change. */
async function editField (ctx: CommandContext, p: HostProfile, key: string): Promise<Record<string, unknown> | undefined> {
    const title = t('SSH: Edit {0}', p.name)
    switch (key) {
        case 'name': {
            const v = await text(title, t('Display name'), p.name)
            return v === undefined ? undefined : { name: v.trim() || undefined }
        }
        case 'group': {
            const v = await text(title, t('Group (e.g. prod/web — leave empty for no group)'), p.group)
            return v === undefined ? undefined : { group: v.trim() || undefined }
        }
        case 'host': {
            const v = await text(title, t('Server address'), p.host, s => (s.trim() ? undefined : t('Enter an address')))
            return v === undefined ? undefined : { host: v.trim() }
        }
        case 'port': {
            const v = await text(title, t('Port'), String(p.port), s => (/^\d+$/.test(s) && +s >= 1 && +s <= 65535 ? undefined : '1~65535'))
            return v === undefined ? undefined : { port: parseInt(v, 10) === 22 ? undefined : parseInt(v, 10) }
        }
        case 'user': {
            const v = await text(title, t('User name (leave empty to be asked when connecting; environment variables such as $USER work)'), p.user)
            return v === undefined ? undefined : { user: v.trim() || undefined }
        }
        case 'auth': {
            const labels = authLabels()
            const pick = await vscode.window.showQuickPick(AUTH_MODES.map(m => ({ ...labels[m], mode: m, picked: m === p.auth })), { title, placeHolder: t('Authentication method') })
            return pick ? { auth: pick.mode === 'auto' ? undefined : pick.mode } : undefined
        }
        case 'authProfile': {
            // DATA-28: shared login details; fields set on the host still win
            const none = { label: t('$(close) No authentication profile'), id: '' }
            const manage = { label: t('$(gear) Manage authentication profiles…'), id: '?' }
            const profiles = ctx.store.authProfiles().map(a => ({ label: `$(account) ${a.name}`, description: describeAuthProfile(a), id: a.id, picked: a.id === p.authProfile }))
            const pick = await vscode.window.showQuickPick([none, ...profiles, manage], {
                title,
                placeHolder: t('Fields set on this host (user, method, keys) win over the profile'),
            })
            if (!pick) {
                return undefined
            }
            if (pick.id === '?') {
                await vscode.commands.executeCommand('dari.manageAuthProfiles')
                return {}
            }
            return { authProfile: pick.id || undefined }
        }
        case 'privateKeys': {
            const files = await vscode.window.showOpenDialog({
                title: t('Select private key files (cancel to be asked whether to clear the key list)'),
                defaultUri: vscode.Uri.file(posixPath.join(os.homedir().replace(/\\/g, '/'), '.ssh')),
                canSelectMany: true,
                openLabel: t('Use these keys'),
            })
            if (files?.length) {
                return { privateKeys: files.map(f => f.fsPath) }
            }
            if (p.privateKeys.length) {
                const clear = t('Clear the key list (auto-detect)')
                return (await vscode.window.showQuickPick([clear, t('Leave as is')], { title })) === clear ? { privateKeys: undefined } : {}
            }
            return {}
        }
        case 'remotePath': {
            const v = await text(title, t('Remote start path (terminal start directory, default for "Open remote folder")'), p.remotePath, s => (!s.trim() || s.trim().startsWith('/') ? undefined : t('An absolute path starting with /')))
            return v === undefined ? undefined : { remotePath: v.trim() || undefined }
        }
        case 'jumpHost': {
            const none = { label: t('$(close) No jump host (direct connection)'), ref: '' }
            const typed = { label: t('$(edit) Enter manually (user@host:port, separate multiple hops with commas)'), ref: '?' }
            const others = ctx.store.all()
                .filter(h => h.id !== p.id && h.source !== 'quick')
                .map(h => ({ label: `$(vm) ${h.name}`, description: describeProfile(h), ref: h.source === 'settings' ? h.id : h.name }))
            const pick = await vscode.window.showQuickPick([none, typed, ...others], { title, placeHolder: t('Current: {0}', show(p.jumpHosts)) })
            if (!pick) {
                return undefined
            }
            if (pick.ref === '?') {
                const v = await text(title, t('Jump host (e.g. admin@bastion.example.com:22, multiple hops: a,b)'), p.jumpHosts.join(','),
                    s => (s.split(',').every(x => parseQuickConnect(x.trim()) || ctx.store.findByRef(x.trim())) ? undefined : t('A host name or user@host:port')))
                return v === undefined ? undefined : { jumpHost: v.trim() || undefined }
            }
            return { jumpHost: pick.ref || undefined, proxyCommand: pick.ref ? undefined : p.proxyCommand }
        }
        case 'proxyCommand': {
            const v = await text(title, t('ProxyCommand (e.g. ssh -W %h:%p bastion — shell operators are not allowed; leave empty to disable)'), p.proxyCommand)
            return v === undefined ? undefined : { proxyCommand: v.trim() || undefined }
        }
        case 'proxy': {
            const pick = await vscode.window.showQuickPick([
                { label: t('$(close) No proxy'), type: '' },
                { label: '$(globe) SOCKS5', type: 'socks5' },
                { label: '$(globe) HTTP CONNECT', type: 'http' },
            ], { title, placeHolder: t('Current: {0}', p.proxy ? `${p.proxy.type} ${p.proxy.host}:${p.proxy.port}` : t('none')) })
            if (!pick) {
                return undefined
            }
            if (!pick.type) {
                return { proxy: undefined }
            }
            const v = await text(title, t('{0} proxy host:port', pick.type), p.proxy ? `${p.proxy.host}:${p.proxy.port}` : (pick.type === 'socks5' ? '127.0.0.1:1080' : ''),
                s => (/^(\[[^\]]+\]|[^:\s]+):\d{1,5}$/.test(s.trim()) ? undefined : t('Use the host:port format')))
            if (v === undefined) {
                return undefined
            }
            const i = v.trim().lastIndexOf(':')
            return { proxy: { type: pick.type, host: v.trim().slice(0, i).replace(/^\[|\]$/g, ''), port: parseInt(v.trim().slice(i + 1), 10) } }
        }
        case 'agentForward': {
            const on = t('Turn on')
            const pick = await vscode.window.showQuickPick([on, t('Turn off')], {
                title,
                placeHolder: t('Lets the server use your SSH agent (keys). Only turn this on for servers you trust'),
            })
            return pick ? { agentForward: pick === on ? true : undefined } : undefined
        }
        case 'onSessionEnd': {
            const labels: Record<SessionEndMode, string> = {
                auto: t('Default — close on exit; on disconnect, offer [Enter] to reconnect'),
                keep: t('Always keep — keep the tab open even after exit'),
                close: t('Close the tab on disconnect'),
                reconnect: t('Reconnect automatically on disconnect (up to 5 times)'),
            }
            const pick = await vscode.window.showQuickPick(SESSION_END_MODES.map(m => ({ label: m, description: labels[m], picked: m === p.onSessionEnd })), { title, placeHolder: t('When the connection ends') })
            return pick ? { onSessionEnd: pick.label === 'auto' ? undefined : pick.label } : undefined
        }
        case 'backspace': {
            const pick = await vscode.window.showQuickPick(BACKSPACE_MODES.map(m => ({ label: m, picked: m === p.backspace })), { title, placeHolder: t('What the Backspace key sends (change it if ^? or ^H shows up on the remote)') })
            return pick ? { backspace: pick.label === 'backspace' ? undefined : pick.label } : undefined
        }
        case 'dynamicTitle': {
            const on = t('Turn on')
            const pick = await vscode.window.showQuickPick([on, t('Turn off')], { title, placeHolder: t('Allow the remote shell to change the terminal tab title') })
            return pick ? { dynamicTitle: pick === on ? true : undefined } : undefined
        }
        case 'rememberCwd': {
            const on = t('Turn on')
            const pick = await vscode.window.showQuickPick([on, t('Turn off')], { title, placeHolder: t('Start new terminals in the folder the last terminal was in (needs OSC 7)') })
            return pick ? { rememberCwd: pick === on ? true : undefined } : undefined
        }
        case 'forwards': {
            const items = p.forwards.map((f, i) => ({ label: describeForward(f), description: f.description, index: i }))
            const pick = await vscode.window.showQuickPick(items, { title, placeHolder: t('Pick the forwards to delete (to add one, right-click the host → Add port forward)'), canPickMany: true })
            if (!pick?.length) {
                return pick ? {} : undefined
            }
            const remove = new Set(pick.map(x => x.index))
            return { forwards: p.forwards.filter((_f, i) => !remove.has(i)).map(forwardToSetting) }
        }
    }
    return {}
}

async function pickEditable (ctx: CommandContext, arg: unknown): Promise<HostProfile | undefined> {
    const picked = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Edit host'), { allowQuick: false, filter: h => h.source === 'settings' })
    if (picked && picked.source !== 'settings') {
        throw new Error(t('~/.ssh/config hosts cannot be edited. Use "Copy to my hosts" first, then edit the copy'))
    }
    return picked
}

/** UI-20: the tabbed editor (Webview) */
async function editHost (ctx: CommandContext, arg: unknown): Promise<void> {
    const picked = await pickEditable(ctx, arg)
    if (picked) {
        openHostEditor(ctx, ctx.extensionUri, picked)
    }
}

/** The field-by-field quick pick editor, for keyboard-only use without a Webview */
async function editHostQuick (ctx: CommandContext, arg: unknown): Promise<void> {
    const picked = await pickEditable(ctx, arg)
    if (picked) {
        await editHostProfile(ctx, picked)
    }
}

async function editHostProfile (ctx: CommandContext, start: HostProfile): Promise<void> {
    let profile: HostProfile | undefined = start
    if (profile.source !== 'settings') {
        throw new Error(t('~/.ssh/config hosts cannot be edited. Use "Copy to my hosts" first, then edit the copy'))
    }
    while (profile) {
        const p: HostProfile = profile
        const onOff = (v: boolean | undefined): string => (v ? t('On') : t('Off'))
        const fields: Field[] = [
            { key: 'name', label: t('Name'), description: p.name },
            { key: 'group', label: t('Group'), description: show(p.group) },
            { key: 'host', label: t('Address'), description: p.host },
            { key: 'port', label: t('Port'), description: String(p.port) },
            {
                key: 'authProfile', label: t('Authentication profile'),
                description: p.authProfile ? p.authProfileName ?? t('{0} (not found)', p.authProfile) : t('(none)'),
            },
            { key: 'user', label: t('User'), description: show(p.user) },
            { key: 'auth', label: t('Authentication method'), description: authLabels()[p.auth].label.replace(/\$\([^)]+\)\s*/, '') },
            { key: 'privateKeys', label: t('Private keys'), description: show(p.privateKeys) },
            { key: 'remotePath', label: t('Remote start path'), description: show(p.remotePath) },
            { key: 'jumpHost', label: t('Jump host'), description: show(p.jumpHosts) },
            { key: 'proxyCommand', label: 'ProxyCommand', description: show(p.proxyCommand) },
            { key: 'proxy', label: t('Proxy'), description: p.proxy ? `${p.proxy.type} ${p.proxy.host}:${p.proxy.port}` : t('(none)') },
            { key: 'forwards', label: t('Port forwarding'), description: p.forwards.length ? t('{0} forward(s)', p.forwards.length) : t('(none)') },
            { key: 'agentForward', label: t('Agent forwarding'), description: onOff(p.agentForward) },
            { key: 'onSessionEnd', label: t('When the connection ends'), description: p.onSessionEnd },
            { key: 'backspace', label: t('Backspace key'), description: p.backspace },
            { key: 'dynamicTitle', label: t('Automatic terminal title'), description: onOff(p.dynamicTitle) },
            { key: 'rememberCwd', label: t('Remember the last folder'), description: onOff(p.rememberCwd) },
            { key: 'json', label: t('$(json) Edit in settings.json…'), description: t('Icon, color, login scripts, etc.') },
        ]
        const pick = await vscode.window.showQuickPick(fields, { title: t('SSH: Edit {0}', p.name), placeHolder: t('Item to change (Esc: done)') })
        if (!pick) {
            return
        }
        if (pick.key === 'json') {
            await vscode.commands.executeCommand('dari.editHostJson', { profileId: p.id })
            return
        }
        const patch = await editField(ctx, p, pick.key)
        if (patch && Object.keys(patch).length) {
            await ctx.store.updateHost(p.id, patch)
            profile = ctx.store.get(p.id)
        }
    }
}

/** DATA-24: copy a ~/.ssh/config host into my hosts so it can be edited. */
async function copyToMyHosts (ctx: CommandContext, arg: unknown): Promise<void> {
    const p = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Copy to my hosts'), { allowQuick: false, filter: h => h.source === 'sshConfig' })
    if (!p) {
        return
    }
    const fields: Record<string, unknown> = { name: p.name, host: p.host }
    if (p.port !== 22) {
        fields.port = p.port
    }
    if (p.user) {
        fields.user = p.user
    }
    if (p.privateKeys.length) {
        fields.privateKeys = p.privateKeys
    }
    if (p.jumpHosts.length) {
        fields.jumpHost = p.jumpHosts.join(',')
    }
    if (p.proxyCommand) {
        fields.proxyCommand = p.proxyCommand
    }
    if (p.forwards.length) {
        fields.forwards = p.forwards.map(forwardToSetting)
    }
    if (p.algorithms) {
        fields.algorithms = p.algorithms
    }
    if (p.x11) {
        fields.x11 = true
    }
    if (p.agentForward) {
        fields.agentForward = true
    }
    const id = await ctx.store.addHost(fields)
    void vscode.window.showInformationMessage(t('SSH: Copied \'{0}\' to my hosts.', p.name))
    const added = ctx.store.get(id)
    if (added) {
        openHostEditor(ctx, ctx.extensionUri, added)
    }
}

export function registerEditHostCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('editHost', t('Edit host'), arg => editHost(ctx, arg)),
        reg('editHostQuick', t('Edit host'), arg => editHostQuick(ctx, arg)),
        reg('copyToMyHosts', t('Copy to my hosts'), arg => copyToMyHosts(ctx, arg)),
    ]
}
