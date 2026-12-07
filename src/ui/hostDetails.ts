/**
 * UI-41: connection details of the host selected in the host list, in a webview view. From VS Code
 * 1.106 the view lives in its own container in the Secondary Side Bar (right); older versions cannot
 * contribute there, so it shows below the host list instead (`dari.hostDetailsSide`). A context key
 * picks the one that is visible. Selecting a host never connects.
 *
 * SEC-14 rules apply: the saved password is read only when the page's eye is clicked, only for the
 * host shown, and never logged; key files are only read to learn whether a passphrase is saved.
 */
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { authUses, buildHostDetails, detectAgent, DetailsMessage, HostDetails, KeyStatus, parseDetailsMessage, supportsSecondarySidebar } from '../config/hostDetails'
import { expandPath, HostProfile, resolveUsername } from '../config/profile'
import { hostPasswordTarget } from '../config/secrets'
import { CONFIG_SECTION } from '../config/profileStore'
import { DEFAULT_KEY_FILES, loadKeyFile } from '../ssh/keyManager'
import { WINDOWS_OPENSSH_AGENT_PIPE } from '../ssh/connection'
import { authLabels, CommandContext, hostArg } from './common'
import { passwordNote } from './hostEditor'
import { HostNode, Node } from './hostTree'

/** In the Secondary Side Bar (VS Code 1.106 and later) */
export const HOST_DETAILS_VIEW = 'dari.hostDetails'
/** Below the host list (older VS Code) */
export const HOST_DETAILS_SIDE_VIEW = 'dari.hostDetailsSide'
/** Context key: "secondary" shows HOST_DETAILS_VIEW, "side" HOST_DETAILS_SIDE_VIEW; unset (not activated yet) neither */
const LOCATION_CONTEXT_KEY = 'dari.hostDetailsLocation'

type Reply = (message: unknown) => void
/** What the page gets for the shown host, or for none */
type PageContent = { type: 'host', details: HostDetails, strings: Record<string, string> } | { type: 'empty', strings: Record<string, string> }

/** Strings the page needs besides the details */
function pageStrings (): Record<string, string> {
    return {
        empty: t('Select a host in the host list to see how it connects.'),
        privateKeys: t('Private keys'),
        password: t('Password'),
        showPassword: t('Show password'),
        hidePassword: t('Hide password'),
        passwordSaved: t('A password is saved. Click the eye to show it'),
        passwordNone: t('No password saved'),
        copyAddress: t('Copy address'),
        copyUser: t('Copy user'),
        copyUserAtHost: t('Copy user@host'),
        edit: t('Edit Host…'),
        copyToMyHosts: t('Copy to my hosts'),
        readOnly: t('Imported from ~/.ssh/config (read-only)'),
        more: t('Everything else (jump host, proxy, forwards, terminal) is in the host editor.'),
    }
}

function windowsAgentPipe (): string | undefined {
    try {
        fs.statSync(WINDOWS_OPENSSH_AGENT_PIPE)
        return WINDOWS_OPENSSH_AGENT_PIPE
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EBUSY' ? WINDOWS_OPENSSH_AGENT_PIPE : undefined
    }
}

export class HostDetailsView implements vscode.WebviewViewProvider, vscode.Disposable {
    private view: vscode.WebviewView | undefined
    private hostId: string | undefined
    /** Counts the builds of the page's content; a stale build answers with the newest one */
    private generation = 0
    private latest: Promise<PageContent> | undefined
    private readonly disposables: vscode.Disposable[] = []

    constructor (private readonly ctx: CommandContext, readonly viewId: string) {
        this.disposables.push(ctx.store.onDidChange(() => void this.refresh()))
    }

    /** The host shown (tests) */
    get current (): string | undefined {
        return this.hostId
    }

    resolveWebviewView (view: vscode.WebviewView): void {
        this.view = view
        const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media')
        view.webview.options = { enableScripts: true, localResourceRoots: [media] }
        const nonce = crypto.randomBytes(16).toString('base64')
        const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'hostDetails.js'))
        const style = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'hostDetails.css'))
        view.webview.html = `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`
        const send: Reply = message => void view.webview.postMessage(message)
        this.disposables.push(
            view.webview.onDidReceiveMessage(msg => this.handle(msg, send)),
            view.onDidDispose(() => {
                if (this.view === view) {
                    this.view = undefined
                }
            }),
        )
    }

    /** Shows a host (or nothing); `reveal` opens the view without taking the focus from the host list */
    async show (hostId: string | undefined, reveal: boolean): Promise<void> {
        this.hostId = hostId
        if (reveal) {
            await this.reveal()
        }
        await this.refresh()
    }

    private async reveal (): Promise<void> {
        if (this.view) {
            this.view.show(true)
            return
        }
        // Not created yet: open it, then give the focus back to the host list
        await vscode.commands.executeCommand(`${this.viewId}.focus`)
        await vscode.commands.executeCommand('dari.hosts.focus')
    }

    /** Sends the current host to the page again (store or keychain changed) */
    async refresh (): Promise<void> {
        if (this.view) {
            await this.init(message => void this.view?.webview.postMessage(message))
        }
    }

    private async init (reply: Reply): Promise<void> {
        const generation = ++this.generation
        const build = (async (): Promise<PageContent> => {
            const profile = this.hostId ? this.ctx.store.get(this.hostId) : undefined
            const details = profile ? await this.details(profile) : undefined
            return details ? { type: 'host', details, strings: pageStrings() } : { type: 'empty', strings: pageStrings() }
        })()
        this.latest = build
        let message: PageContent = await build
        // A newer build started meanwhile (another host, a changed setting or password): answer with
        // that one instead of this stale one, so every request (the page's "ready" too) gets an answer
        while (generation !== this.generation && this.latest !== undefined) {
            const newer: Promise<PageContent> = this.latest
            message = await newer
            if (newer === this.latest) {
                break
            }
        }
        reply(message)
    }

    /** Everything the page shows; no secret values */
    async details (p: HostProfile): Promise<HostDetails> {
        const user = resolveUsername(p.user, process.env)
        const uses = authUses(p.auth, p.protocol)
        const home = os.homedir()
        const keys: KeyStatus[] = []
        const defaultKeys = uses.keys && !p.privateKeys.length
        if (uses.keys) {
            const sshDir = path.join(home, '.ssh')
            const candidates = defaultKeys
                ? DEFAULT_KEY_FILES.map(f => ({ shown: `~/.ssh/${f}`, file: path.join(sshDir, f) })).filter(k => fs.existsSync(k.file))
                : p.privateKeys.map(k => ({ shown: k, file: expandPath(k, { home, host: p.host, user }) }))
            for (const k of candidates) {
                const info = loadKeyFile(k.file, sshDir, [], home)
                keys.push({
                    path: k.shown,
                    state: !info.exists ? 'missing' : info.error ? 'unreadable' : 'ok',
                    encrypted: info.encrypted,
                    passphraseSaved: !!info.secretKey && await this.ctx.secrets.get(info.secretKey) !== undefined,
                })
            }
        }
        const target = uses.password ? hostPasswordTarget(p, u => resolveUsername(u, process.env)) : undefined
        const auth = authLabels()[p.auth]
        return buildHostDetails(p, {
            user,
            authLabel: auth.label.replace(/\$\([^)]+\)\s*/, ''),
            authDetail: auth.detail,
            password: uses.password
                ? { available: !!target, saved: !!target && await this.ctx.secrets.get(target.key) !== undefined, note: passwordNote(target) }
                : undefined,
            keys,
            defaultKeys,
            agent: uses.agent
                ? detectAgent(vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<string>('agentPath')?.globalValue || undefined, process.platform, process.env, windowsAgentPipe)
                : undefined,
        })
    }

    /** A message from the page (or the E2E hook). Unknown or stale messages are ignored. */
    async handle (raw: unknown, reply: Reply): Promise<void> {
        const msg: DetailsMessage | undefined = parseDetailsMessage(raw)
        if (!msg) {
            return
        }
        if (msg.type === 'ready') {
            await this.init(reply)
            return
        }
        // The page still shows a host that is no longer selected: do nothing
        const profile = msg.hostId === this.hostId ? this.ctx.store.get(msg.hostId) : undefined
        if (!profile) {
            return
        }
        try {
            switch (msg.type) {
                case 'revealPassword': {
                    // SEC-14: only on the user's click, only the shown host's password; never logged
                    const target = authUses(profile.auth, profile.protocol).password ? hostPasswordTarget(profile, u => resolveUsername(u, process.env)) : undefined
                    const value = target ? await this.ctx.secrets.get(target.key) : undefined
                    reply({ type: 'password', hostId: profile.id, saved: value !== undefined, value: value ?? '' })
                    return
                }
                case 'copy': {
                    const user = resolveUsername(profile.user, process.env)
                    const value = msg.what === 'address' ? profile.host : msg.what === 'user' ? user : (await this.details(profile)).userAtHost
                    if (value) {
                        await vscode.env.clipboard.writeText(value)
                        reply({ type: 'copied', hostId: profile.id, what: msg.what, value, text: t('Copied {0}', value) })
                    }
                    return
                }
                case 'edit':
                    // ~/.ssh/config hosts cannot be edited: offer the copy instead
                    await vscode.commands.executeCommand(profile.source === 'settings' ? 'dari.editHost' : 'dari.copyToMyHosts', { profileId: profile.id })
                    return
            }
        } catch (e) {
            this.ctx.logger.warn(`Host details: ${errorMessage(e)}`)
        }
    }

    dispose (): void {
        for (const d of this.disposables) {
            d.dispose()
        }
    }
}

let active: HostDetailsView | undefined

/**
 * E2E hook: hands a message to the details view as if its page had sent it and returns the answers.
 * Only reachable through the test-mode API (it can read a saved password).
 */
export async function messageHostDetails (message: unknown): Promise<{ hostId: string | undefined, viewId: string | undefined, replies: unknown[] }> {
    const replies: unknown[] = []
    await active?.handle(message, m => replies.push(m))
    return { hostId: active?.current, viewId: active?.viewId, replies }
}

/**
 * Registers the view, follows the host list's selection (mouse and keyboard) and adds
 * "Show Connection Details". `secretsChanged`: a password or passphrase was saved or deleted.
 */
export function registerHostDetails (
    ctx: CommandContext,
    tree: vscode.TreeView<Node>,
    reg: (id: string, what: string, fn: (...args: unknown[]) => unknown) => vscode.Disposable,
    secretsChanged?: vscode.Event<unknown>,
): vscode.Disposable[] {
    const secondary = supportsSecondarySidebar(vscode.version)
    void vscode.commands.executeCommand('setContext', LOCATION_CONTEXT_KEY, secondary ? 'secondary' : 'side')
    const view = new HostDetailsView(ctx, secondary ? HOST_DETAILS_VIEW : HOST_DETAILS_SIDE_VIEW)
    active = view
    const disposables: vscode.Disposable[] = [
        view,
        { dispose: () => { active = active === view ? undefined : active } },
        vscode.window.registerWebviewViewProvider(view.viewId, view),
        tree.onDidChangeSelection(e => {
            // One host selected: show it. Groups, forwards and several hosts leave the view as it is.
            const [node] = e.selection
            if (e.selection.length === 1 && node instanceof HostNode) {
                const open = vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('hostDetails.openOnSelect', true)
                view.show(node.profile.id, open).catch(err => ctx.logger.warn(`Host details: ${errorMessage(err)}`))
            }
        }),
        reg('showHostDetails', t('Show connection details'), async arg => {
            const profile = await hostArg(ctx, arg, t('SSH: Show connection details'), false)
            if (profile) {
                await view.show(profile.id, true)
            }
        }),
    ]
    if (secretsChanged) {
        disposables.push(secretsChanged(() => void view.refresh()))
    }
    return disposables
}
