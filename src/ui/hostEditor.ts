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
import { formToPatch, HostForm, hostToForm } from '../config/hostForm'
import { AUTH_MODES, BACKSPACE_MODES, HostProfile, PROFILE_DEFAULTS, SESSION_END_MODES } from '../config/profile'
import { authLabels, CommandContext } from './common'
import { AuthProfile } from '../config/authProfiles'

type FieldKind = 'text' | 'number' | 'select' | 'checkbox' | 'lines' | 'forwards' | 'loginScripts'

interface FieldLayout {
    key: string
    kind: FieldKind
    label: string
    help?: string
    placeholder?: string
    options?: { value: string, label: string }[]
    /** Button next to the field: a message type the page sends back */
    action?: { type: string, label: string }
}

interface TabLayout {
    id: string
    label: string
    fields: FieldLayout[]
}

export function layout (authProfiles: readonly AuthProfile[] = [], currentAuthProfile = ''): TabLayout[] {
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
                { key: 'jumpHost', kind: 'text', label: t('Jump host'), placeholder: 'bastion, admin@edge:2222', help: t('Name or id of another host, or user@host:port. Several hops: separate with commas, first hop first') },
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
    }
}

const panels = new Map<string, vscode.WebviewPanel>()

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

    const send = (message: unknown): Thenable<boolean> => panel.webview.postMessage(message)
    const init = (fresh = false): void => {
        const raw = ctx.store.rawHost(hostId)
        if (!raw) {
            panel.dispose()
            return
        }
        void send({
            type: 'init', fresh, form: hostToForm(raw), layout: layout(ctx.store.authProfiles(), hostToForm(raw).authProfile), strings: pageStrings(), title: ctx.store.get(hostId)?.name ?? hostId,
            actions: [
                { type: 'setPassword', label: t('Save password…') },
                { type: 'forgetPassword', label: t('Delete saved password') },
                { type: 'openJson', label: t('Edit in settings.json') },
            ],
        })
    }

    panel.webview.onDidReceiveMessage(async (msg: { type: string, form?: HostForm }) => {
        try {
            switch (msg.type) {
                case 'ready':
                    init()
                    return
                case 'revert':
                    init(true)
                    return
                case 'save': {
                    const raw = ctx.store.rawHost(hostId)
                    if (!raw || !msg.form) {
                        throw new Error(t('Host not found in settings (edit ~/.ssh/config hosts in that file)'))
                    }
                    const { patch, errors } = formToPatch(msg.form, raw, ctx.store.authProfiles().map(p => p.id))
                    if (errors.length) {
                        void send({ type: 'errors', errors })
                        return
                    }
                    await ctx.store.updateHost(hostId, patch)
                    const saved = ctx.store.get(hostId)
                    panel.title = t('Host: {0}', saved?.name ?? hostId)
                    void send({ type: 'saved', title: saved?.name ?? hostId, form: hostToForm(ctx.store.rawHost(hostId) ?? raw) })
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
                        void send({ type: 'keysPicked', paths: files.map(f => f.fsPath) })
                    }
                    return
                }
                case 'setPassword':
                    await vscode.commands.executeCommand('dari.setPassword', { profileId: hostId })
                    return
                case 'forgetPassword':
                    await vscode.commands.executeCommand('dari.forgetPassword', { profileId: hostId })
                    return
                case 'openJson':
                    await vscode.commands.executeCommand('dari.editHostJson', { profileId: hostId })
                    return
                case 'manageAuthProfiles':
                    await vscode.commands.executeCommand('dari.manageAuthProfiles')
                    return
            }
        } catch (e) {
            void send({ type: 'errors', errors: [{ field: '', message: errorMessage(e) }] })
        }
    })
    panel.onDidDispose(() => panels.delete(hostId))
    // The host was deleted elsewhere: close the editor
    const sub = ctx.store.onDidChange(() => {
        if (!ctx.store.rawHost(hostId)) {
            panel.dispose()
        }
    })
    panel.onDidDispose(() => sub.dispose())
}
