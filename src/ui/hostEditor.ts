/**
 * UI-20/21: host editor in a Webview — Tabby's tabbed profile editor (General / Connection /
 * Terminal / Port forwarding / Login scripts) with VS Code theme colors and keyboard navigation.
 * The page only renders the layout it is sent; validation and saving happen here (hostForm.ts).
 */
import * as crypto from 'crypto'
import * as os from 'os'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { FieldError, formToPatch, HostForm, hostToForm } from '../config/hostForm'
import { AUTH_MODES, BACKSPACE_MODES, describeProfile, HostProfile, isFtpHost, PROFILE_DEFAULTS, resolveUsername, SESSION_END_MODES } from '../config/profile'
import { hostPasswordTarget, HostPasswordTarget, passwordChange, staleSecretAction } from '../config/secrets'
import { authLabels, CommandContext } from './common'
import { AuthProfile } from '../config/authProfiles'

type FieldKind = 'text' | 'number' | 'select' | 'checkbox' | 'lines' | 'forwards' | 'loginScripts' | 'password' | 'hops'

/** One choice of a select; for `hops`, `detail` describes the host and `aliases` also match it */
export interface FieldOption {
    value: string
    label: string
    detail?: string
    aliases?: string[]
}

interface FieldLayout {
    key: string
    kind: FieldKind
    label: string
    help?: string
    placeholder?: string
    options?: FieldOption[]
    /** Button next to the field: a message type the page sends back */
    action?: { type: string, label: string }
}

interface TabLayout {
    id: string
    label: string
    fields: FieldLayout[]
}

/**
 * The hosts a host can go through: SSH hosts other than itself. A host from settings is referred to by
 * its id (renaming it keeps the reference), one from ~/.ssh/config by its name; the name also matches
 * a settings host referred to by name.
 */
export function jumpHostOptions (hosts: readonly HostProfile[], selfId: string): FieldOption[] {
    return hosts
        .filter(h => h.id !== selfId && h.source !== 'quick' && !isFtpHost(h))
        .map(h => ({
            value: h.source === 'settings' ? h.id : h.name,
            label: h.name,
            detail: describeProfile(h),
            ...(h.source === 'settings' && h.name !== h.id ? { aliases: [h.name] } : {}),
        }))
}

export function layout (authProfiles: readonly AuthProfile[] = [], currentAuthProfile = '', jumpHosts: readonly FieldOption[] = []): TabLayout[] {
    const auth = authLabels()
    const option = (value: string, label = value) => ({ value, label })
    // DATA-28: a profile id that no longer exists stays visible, so the user sees why the host can't connect
    const authProfileOptions = [
        option('', t('(none)')),
        ...authProfiles.map(p => option(p.id, p.name)),
        ...(currentAuthProfile && !authProfiles.some(p => p.id === currentAuthProfile) ? [option(currentAuthProfile, t('{0} (not found)', currentAuthProfile))] : []),
    ]
    return [
        {
            id: 'general',
            label: t('General'),
            fields: [
                { key: 'name', kind: 'text', label: t('Name'), help: t('Shown in the sidebar and on terminal tabs. Empty: user@host') },
                { key: 'group', kind: 'text', label: t('Group'), placeholder: 'Prod/Web', help: t('Sidebar folder; use / for sub-folders') },
                { key: 'host', kind: 'text', label: t('Address'), placeholder: 'example.com' },
                {
                    key: 'protocol', kind: 'select', label: t('Protocol'),
                    options: [
                        option('ssh', 'SSH'),
                        option('ftps', t('FTPS (explicit TLS)')),
                        option('ftps-implicit', t('FTPS (implicit TLS)')),
                        option('ftp', t('FTP (unencrypted)')),
                    ],
                    help: t('FTP and FTPS hosts have files only (Open Remote Folder): no terminal, port forwarding or server tools'),
                },
                { key: 'port', kind: 'number', label: t('Port'), placeholder: String(PROFILE_DEFAULTS.port), help: t('Empty: 22 for SSH, 21 for FTP and FTPS, 990 for implicit FTPS') },
                { key: 'user', kind: 'text', label: t('User'), help: t('Empty: asked when connecting. Environment variables such as $USER work') },
                {
                    key: 'authProfile', kind: 'select', label: t('Authentication profile'), options: authProfileOptions,
                    help: t('Shared login details (user, method, keys, saved password). Fields set on this host win over the profile'),
                    action: { type: 'manageAuthProfiles', label: t('Manage…') },
                },
                {
                    key: 'auth', kind: 'select', label: t('Authentication method'),
                    options: AUTH_MODES.map(m => option(m, auth[m].label.replace(/\$\([^)]+\)\s*/, ''))),
                },
                // SEC-14: the value never comes with the form; the page asks for it when the eye is clicked
                { key: 'password', kind: 'password', label: t('Password') },
                {
                    key: 'privateKeys', kind: 'lines', label: t('Private keys'), placeholder: '~/.ssh/id_ed25519',
                    help: t('One path per line. Empty: ~/.ssh/id_ed25519, id_ecdsa and id_rsa are tried'),
                    action: { type: 'pickKeys', label: t('Add key files…') },
                },
                { key: 'remotePath', kind: 'text', label: t('Remote start path'), placeholder: '/var/www', help: t('Terminal start folder and default for "Open Remote Folder"') },
            ],
        },
        {
            id: 'connection',
            label: t('Connection'),
            fields: [
                {
                    key: 'jumpHost', kind: 'hops', label: t('Jump host'), placeholder: 'admin@edge:2222', options: [...jumpHosts],
                    help: t('The hosts to go through, first hop first: pick one of your hosts, or enter user@host:port'),
                },
                { key: 'proxyCommand', kind: 'text', label: 'ProxyCommand', placeholder: 'ssh -W %h:%p bastion', help: t('Runs a program on this PC; asked before the first run. Shell operators are not allowed') },
                { key: 'proxyType', kind: 'select', label: t('Proxy'), options: [option('', t('(none)')), option('socks5', 'SOCKS5'), option('http', 'HTTP CONNECT')] },
                { key: 'proxyHost', kind: 'text', label: t('Proxy address'), placeholder: '127.0.0.1' },
                { key: 'proxyPort', kind: 'number', label: t('Proxy port'), placeholder: '1080 / 8080' },
                { key: 'readyTimeout', kind: 'number', label: t('Connection timeout (ms)'), placeholder: String(PROFILE_DEFAULTS.readyTimeout) },
                { key: 'keepaliveInterval', kind: 'number', label: t('Keepalive interval (ms)'), placeholder: String(PROFILE_DEFAULTS.keepaliveInterval), help: t('0 turns keepalive off') },
                { key: 'keepaliveCountMax', kind: 'number', label: t('Keepalive count'), placeholder: String(PROFILE_DEFAULTS.keepaliveCountMax) },
                { key: 'reuseConnection', kind: 'checkbox', label: t('Share one connection between terminals and files') },
                { key: 'agentForward', kind: 'checkbox', label: t('Agent forwarding'), help: t('Lets the server use your SSH keys. Turn on only for servers you trust') },
                { key: 'algoKex', kind: 'text', label: t('Key exchange algorithms'), placeholder: '+diffie-hellman-group14-sha1', help: t('Usually empty. For old devices, OpenSSH syntax: +name adds, -name removes, ^name puts first, a plain list replaces the defaults') },
                { key: 'algoHostKey', kind: 'text', label: t('Host key algorithms'), placeholder: '+ssh-rsa' },
                { key: 'algoCipher', kind: 'text', label: t('Ciphers'), placeholder: '+aes128-cbc' },
                { key: 'algoMac', kind: 'text', label: t('MAC algorithms'), placeholder: '+hmac-sha1' },
                { key: 'x11', kind: 'checkbox', label: t('X11 forwarding'), help: t('Shows remote GUI programs on this PC. Needs a local X server (VcXsrv, Xming, XQuartz); remote programs can see your screen input, so turn on only for servers you trust') },
            ],
        },
        {
            id: 'terminal',
            label: t('Terminal'),
            fields: [
                {
                    key: 'onSessionEnd', kind: 'select', label: t('When the connection ends'),
                    options: SESSION_END_MODES.map(m => option(m)),
                    help: t('auto: close after exit, otherwise keep · keep: always keep · close: always close · reconnect: reconnect automatically'),
                },
                { key: 'term', kind: 'text', label: t('Terminal type ($TERM)'), placeholder: PROFILE_DEFAULTS.term },
                { key: 'backspace', kind: 'select', label: t('Backspace key'), options: BACKSPACE_MODES.map(m => option(m)) },
                { key: 'dynamicTitle', kind: 'checkbox', label: t('Automatic terminal title') },
                { key: 'rememberCwd', kind: 'checkbox', label: t('Remember the last folder'), help: t('Needs current path tracking (OSC 7)') },
                { key: 'skipBanner', kind: 'checkbox', label: t('Hide the server banner') },
                { key: 'icon', kind: 'text', label: t('Icon'), placeholder: 'server', help: t('Codicon name, e.g. server, database') },
                { key: 'color', kind: 'text', label: t('Color'), placeholder: 'terminal.ansiGreen', help: t('Theme color id') },
            ],
        },
        {
            id: 'forwards',
            label: t('Port forwarding'),
            fields: [{ key: 'forwards', kind: 'forwards', label: t('Port forwarding'), help: t('Started automatically when connecting') }],
        },
        {
            id: 'scripts',
            label: t('Login scripts'),
            fields: [{ key: 'loginScripts', kind: 'loginScripts', label: t('Login scripts'), help: t('When the output contains the text, type the input. Escape sequences such as \\n work') }],
        },
    ]
}

/** Strings the page needs besides the layout */
export function pageStrings (): Record<string, string> {
    return {
        save: t('Save'),
        saved: t('Saved'),
        unsaved: t('Unsaved changes'),
        revert: t('Revert'),
        add: t('Add'),
        remove: t('Remove'),
        fixErrors: t('Fix the marked fields'),
        type: t('Type'),
        bindHost: t('Listen address'),
        port: t('Port'),
        target: t('Target address'),
        targetPort: t('Target port'),
        description: t('Description'),
        expect: t('Wait for'),
        send: t('Then type'),
        optional: t('Optional'),
        none: t('(none)'),
        showPassword: t('Show password'),
        hidePassword: t('Hide password'),
        passwordSaved: t('A password is saved. Click the eye to show it'),
        passwordNone: t('No password saved'),
        passwordNew: t('Type a new password'),
        passwordWillSet: t('The new password is saved together with the host'),
        passwordWillDelete: t('The saved password is deleted when you save'),
        hop: t('Hop {0}'),
        addHop: t('Add a hop'),
        manualHop: t('Enter an address (user@host:port)'),
        moveUp: t('Move up'),
    }
}

/** SEC-14: what the page may know about the saved password: whether there is one, never the value */
export interface PasswordStatus {
    /** False when no key can be built yet (no user name): the field is read-only */
    available: boolean
    saved: boolean
    /** Where the password is stored, or what is needed before one can be saved */
    note: string
}

export function passwordNote (target: HostPasswordTarget | undefined): string {
    if (!target) {
        return t('Enter a user name and save the host first. Without a user name, the user name and password are asked when connecting')
    }
    return target.authProfileName
        ? t('Saved for the authentication profile {0}: every host that uses it logs in with this password', target.authProfileName)
        : t('Stored in the OS keychain (not in settings.json)')
}

interface EditorMessage {
    type: string
    form?: HostForm
    /** SEC-14: the password field, only when the user changed it */
    password?: unknown
}

/** E2E: answers a confirmation that would otherwise be a modal dialog */
export interface HostEditorTestOptions {
    confirm?: boolean
}

type Handler = (msg: EditorMessage, reply: (message: unknown) => void, options: HostEditorTestOptions) => Promise<void>

const panels = new Map<string, vscode.WebviewPanel>()
const handlers = new Map<string, Handler>()

/**
 * E2E hook: hands a message to the open host editor of `hostId` as if its page had sent it, and
 * returns what the editor answered (instead of posting it to the page).
 */
export async function messageHostEditor (hostId: string, message: EditorMessage, options: HostEditorTestOptions = {}): Promise<unknown[]> {
    const handle = handlers.get(hostId)
    if (!handle) {
        throw new Error(`no host editor open for ${hostId}`)
    }
    const replies: unknown[] = []
    await handle(message, m => replies.push(m), options)
    return replies
}

export function openHostEditor (ctx: CommandContext, extensionUri: vscode.Uri, profile: HostProfile): void {
    const existing = panels.get(profile.id)
    if (existing) {
        existing.reveal()
        return
    }
    const media = vscode.Uri.joinPath(extensionUri, 'media')
    const panel = vscode.window.createWebviewPanel('dari.hostEditor', t('Host: {0}', profile.name), vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [media],
        retainContextWhenHidden: true,
    })
    panel.iconPath = vscode.Uri.joinPath(media, 'ssh.svg')
    panels.set(profile.id, panel)
    const hostId = profile.id

    const nonce = crypto.randomBytes(16).toString('base64')
    const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'formEditor.js'))
    const style = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'formEditor.css'))
    panel.webview.html = `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>${t('Host: {0}', profile.name).replace(/[<&"]/g, '')}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`

    const send = (message: unknown): void => void panel.webview.postMessage(message)

    // SEC-14: the key follows the saved host (user, address, port, authentication profile)
    const passwordTarget = (): HostPasswordTarget | undefined => {
        const profile = ctx.store.get(hostId)
        return profile ? hostPasswordTarget(profile, u => resolveUsername(u, process.env)) : undefined
    }
    const passwordStatus = async (): Promise<PasswordStatus> => {
        const target = passwordTarget()
        return { available: !!target, saved: !!target && await ctx.secrets.get(target.key) !== undefined, note: passwordNote(target) }
    }
    const confirmDelete = async (target: HostPasswordTarget, options: HostEditorTestOptions): Promise<boolean> => {
        if (options.confirm !== undefined) {
            return options.confirm
        }
        const del = t('Delete')
        const pick = await vscode.window.showWarningMessage(
            target.authProfileName
                ? t('Delete the password saved for the authentication profile {0}?', target.authProfileName)
                : t('Delete the saved password for {0}@{1}?', target.user, ctx.store.get(hostId)?.host ?? ''),
            { modal: true, detail: t('It is removed from the OS keychain. The password is asked again when connecting.') },
            del,
        )
        return pick === del
    }

    const init = async (reply: (message: unknown) => void, fresh = false): Promise<void> => {
        const raw = ctx.store.rawHost(hostId)
        if (!raw) {
            panel.dispose()
            return
        }
        reply({
            type: 'init', fresh, form: hostToForm(raw),
            layout: layout(ctx.store.authProfiles(), hostToForm(raw).authProfile, jumpHostOptions(ctx.store.all(), hostId)),
            strings: pageStrings(), title: ctx.store.get(hostId)?.name ?? hostId,
            password: await passwordStatus(),
            actions: [
                { type: 'openJson', label: t('Edit in settings.json') },
            ],
        })
    }

    const handle: Handler = async (msg, reply, options) => {
        try {
            switch (msg.type) {
                case 'ready':
                    await init(reply)
                    return
                case 'revert':
                    await init(reply, true)
                    return
                case 'save': {
                    const raw = ctx.store.rawHost(hostId)
                    if (!raw || !msg.form) {
                        throw new Error(t('Host not found in settings (edit ~/.ssh/config hosts in that file)'))
                    }
                    const { patch, errors } = formToPatch(msg.form, raw, ctx.store.authProfiles().map(p => p.id))
                    if (errors.length) {
                        reply({ type: 'errors', errors })
                        return
                    }
                    const edited = typeof msg.password === 'string' ? msg.password : undefined
                    const before = passwordTarget()
                    const beforeValue = before ? await ctx.secrets.get(before.key) : undefined
                    const change = passwordChange(edited, beforeValue !== undefined)
                    // Cancelled: nothing is saved and the page keeps its unsaved changes
                    if (change === 'delete' && before && !await confirmDelete(before, options)) {
                        return
                    }
                    await ctx.store.updateHost(hostId, patch)
                    const passwordErrors: FieldError[] = []
                    if (change === 'delete' && before) {
                        await ctx.secrets.delete(before.key)
                    } else if (change === 'set' && edited !== undefined) {
                        // After the host is saved, so a user name typed together with the password counts
                        const target = passwordTarget()
                        if (target) {
                            await ctx.secrets.set(target.key, edited)
                            await ctx.ui.clearDeclined(target.key)
                        } else {
                            passwordErrors.push({ field: 'password', message: t('The password was not saved: enter a user name first') })
                        }
                    }
                    if (change !== 'delete' && before && beforeValue !== undefined) {
                        // SEC-38: user, address or port changed: the old password follows the host, or
                        // is deleted when nothing uses it any more (never one another host still uses)
                        const after = passwordTarget()
                        const action = staleSecretAction({
                            oldKey: before.key,
                            newKey: after?.key,
                            oldSaved: true,
                            newSaved: !!after && await ctx.secrets.get(after.key) !== undefined,
                            usedElsewhere: ctx.store.all().some(h => h.id !== hostId && ctx.store.passwordKeyOf(h) === before.key),
                        })
                        if (action === 'move' && after) {
                            await ctx.secrets.set(after.key, beforeValue)
                        }
                        if (action !== 'keep') {
                            await ctx.secrets.delete(before.key)
                        }
                    }
                    const saved = ctx.store.get(hostId)
                    panel.title = t('Host: {0}', saved?.name ?? hostId)
                    reply({ type: 'saved', title: saved?.name ?? hostId, form: hostToForm(ctx.store.rawHost(hostId) ?? raw), password: await passwordStatus() })
                    if (passwordErrors.length) {
                        reply({ type: 'errors', errors: passwordErrors })
                    }
                    return
                }
                case 'revealPassword': {
                    // SEC-14: only on the user's click, only this host's password; never logged
                    const target = passwordTarget()
                    const value = target ? await ctx.secrets.get(target.key) : undefined
                    reply({ type: 'password', saved: value !== undefined, value: value ?? '' })
                    return
                }
                case 'pickKeys': {
                    const files = await vscode.window.showOpenDialog({
                        title: t('Select private key files'),
                        defaultUri: vscode.Uri.joinPath(vscode.Uri.file(os.homedir()), '.ssh'),
                        canSelectMany: true,
                        openLabel: t('Use these keys'),
                    })
                    if (files?.length) {
                        reply({ type: 'keysPicked', paths: files.map(f => f.fsPath) })
                    }
                    return
                }
                case 'openJson':
                    await vscode.commands.executeCommand('dari.editHostJson', { profileId: hostId })
                    return
                case 'manageAuthProfiles':
                    await vscode.commands.executeCommand('dari.manageAuthProfiles')
                    return
            }
        } catch (e) {
            reply({ type: 'errors', errors: [{ field: '', message: errorMessage(e) }] })
        }
    }
    handlers.set(hostId, handle)
    panel.webview.onDidReceiveMessage((msg: EditorMessage) => handle(msg, send, {}))
    panel.onDidDispose(() => {
        panels.delete(hostId)
        handlers.delete(hostId)
    })
    // The host was deleted elsewhere: close the editor
    const sub = ctx.store.onDidChange(() => {
        if (!ctx.store.rawHost(hostId)) {
            panel.dispose()
        }
    })
    panel.onDidDispose(() => sub.dispose())
}
