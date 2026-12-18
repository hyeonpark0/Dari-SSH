/**
 * VS Code implementation of ConnectionUi (UI-22…30).
 * Replaces Tabby's PromptModal, HostKeyPromptModal and KeyboardInteractiveAuthPanel.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { SerialQueue } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { ConnectionUi, HostKeyDecision, HostKeyQuestion, KeyboardInteractivePrompt, PasswordRetry, SaveOffer, SecretAnswer } from '../ssh/connection'
import { findWebLinks, linkHost } from '../ssh/webLinks'

const DECLINED_PREFIX = 'dari.declinedSave:'
const APPROVED_PROXY_KEY = 'dari.approvedProxyCommands'

function hostLabel (p: HostProfile): string {
    return `${p.name} (${describeProfile(p)})`
}

/**
 * Password input with a "save" toggle. QuickInput buttons can only show an icon (no text label),
 * so the line under the input reads like a checkbox — "☐ Save password" / "☑ Save password" —
 * and the ○/✔ button in the title bar flips it.
 */
function askSecret (opts: { title: string, placeholder: string, saveLabel: string, rememberDefault: boolean, password: boolean }): Promise<SecretAnswer | undefined> {
    return new Promise(resolve => {
        const box = vscode.window.createInputBox()
        let remember = opts.rememberDefault
        let done = false
        const render = () => {
            box.buttons = [{
                iconPath: new vscode.ThemeIcon(remember ? 'pass-filled' : 'circle-large-outline'),
                tooltip: remember ? t('Turn off: {0}', opts.saveLabel) : t('Turn on: {0}', opts.saveLabel),
            }]
            box.prompt = remember
                ? t('☑ {0} — saved to the OS keychain after a successful login (turn off with the ✔ button at the top right)', opts.saveLabel)
                : t('☐ {0} — turn on with the ○ button at the top right', opts.saveLabel)
        }
        box.title = opts.title
        box.placeholder = opts.placeholder
        box.password = opts.password
        box.ignoreFocusOut = true
        render()
        box.onDidTriggerButton(() => {
            remember = !remember
            render()
        })
        box.onDidAccept(() => {
            done = true
            resolve({ value: box.value, remember })
            box.hide()
        })
        box.onDidHide(() => {
            if (!done) {
                resolve(undefined)
            }
            box.dispose()
        })
        box.show()
    })
}

/**
 * DARI-05: a link the server sent during login (e.g. "approve this sign-in in your browser").
 * The full address and its host are shown first; nothing opens without the user's click.
 */
async function openServerLink (url: string): Promise<void> {
    const open = t('Open in Browser')
    const copy = t('Copy Link')
    const pick = await vscode.window.showInformationMessage(
        t('Open this link from the server in your browser?'),
        { modal: true, detail: t('{0}\n\nHost: {1}\nOpen it only if you expect this sign-in. After approving there, come back and press Enter.', url, linkHost(url)) },
        open,
        copy,
    )
    if (pick === open) {
        await vscode.env.openExternal(vscode.Uri.parse(url, true))
    } else if (pick === copy) {
        await vscode.env.clipboard.writeText(url)
    }
}

/**
 * One keyboard-interactive answer. Links in the server's text become buttons at the top right
 * (DARI-05); the input stays open so the user presses Enter after approving in the browser.
 */
function askKeyboardInteractiveAnswer (opts: { title: string, prompt: string, password: boolean, links: string[] }): Promise<string | undefined> {
    return new Promise(resolve => {
        const box = vscode.window.createInputBox()
        const buttons = new Map<vscode.QuickInputButton, string>(opts.links.map(url => [
            { iconPath: new vscode.ThemeIcon('link-external'), tooltip: t('Open in Browser: {0}', url) },
            url,
        ]))
        let done = false
        box.title = opts.title
        box.prompt = opts.prompt
        box.password = opts.password
        box.ignoreFocusOut = true
        box.buttons = [...buttons.keys()]
        if (opts.links.length) {
            box.placeholder = t('Open the link with the button at the top right, or type the answer')
        }
        box.onDidTriggerButton(button => {
            const url = buttons.get(button)
            if (url) {
                openServerLink(url).catch(() => undefined)
            }
        })
        box.onDidAccept(() => {
            done = true
            resolve(box.value)
            box.hide()
        })
        box.onDidHide(() => {
            if (!done) {
                resolve(undefined)
            }
            box.dispose()
        })
        box.show()
    })
}

export class VscodeConnectionUi implements ConnectionUi {
    // One prompt at a time across all connections (UI-28)
    private readonly queue = new SerialQueue()

    constructor (
        private readonly openKnownHosts: (path: string) => void,
        /** Remembers "Don't save" answers (globalState) */
        private readonly state: vscode.Memento,
        /** Opens the host key manager for a host (offered when its key changed) */
        private readonly openHostKeyManager?: (profile: HostProfile) => void,
    ) { }

    askUsername (profile: HostProfile): Promise<string | undefined> {
        return this.queue.run(async () => {
            const v = await vscode.window.showInputBox({
                title: `SSH: ${hostLabel(profile)}`,
                prompt: t('Username'),
                ignoreFocusOut: true,
                validateInput: s => (s.trim() ? undefined : t('Enter a username')),
            })
            return v?.trim() || undefined
        })
    }

    askPassword (profile: HostProfile, user: string, retry: PasswordRetry): Promise<SecretAnswer | undefined> {
        const target = describeProfile({ ...profile, user })
        const title = retry === 'wrong'
            ? t('SSH: {0} — wrong password, try again', target)
            : retry === 'saved-failed'
                ? t('SSH: {0} — the saved password did not work', target)
                : t('SSH: {0} password', target)
        return this.queue.run(() => askSecret({
            title,
            placeholder: t('Type the password and press Enter'),
            saveLabel: t('Save password'),
            rememberDefault: false,
            password: true,
        }))
    }

    askPassphrase (profile: HostProfile, keyPath: string, retry: boolean): Promise<SecretAnswer | undefined> {
        return this.queue.run(() => askSecret({
            title: retry ? t('SSH: {0} — wrong key passphrase, try again', profile.name) : t('SSH: {0} — private key passphrase', profile.name),
            placeholder: t('Type the passphrase for {0} and press Enter', keyPath),
            saveLabel: t('Save passphrase'),
            rememberDefault: false,
            password: true,
        }))
    }

    /** Asked after login for secrets typed without the save toggle. "Don't save" is remembered per host/key. */
    async offerToSave (_profile: HostProfile, offer: SaveOffer): Promise<boolean> {
        const declinedKey = DECLINED_PREFIX + offer.secretKey
        if (this.state.get<boolean>(declinedKey)) {
            return false
        }
        const save = t('Save')
        const no = t('Don\'t save')
        const message = offer.kind === 'password'
            ? t('SSH: save the password for {0}? Next time you will connect without being asked.', offer.label)
            : t('SSH: save the private key passphrase? ({0})', offer.label)
        const pick = await vscode.window.showInformationMessage(message, save, no)
        if (pick === no) {
            await this.state.update(declinedKey, true)
        }
        if (pick === save) {
            await this.state.update(declinedKey, undefined)
        }
        return pick === save
    }

    /** SEC-34: the saved password did not log in; deleting it is the user's call (it may be shared) */
    async confirmForgetPassword (_profile: HostProfile, q: { label: string, sharedBy?: string }): Promise<boolean> {
        const remove = t('Delete Saved Password')
        const keep = t('Keep')
        const message = q.sharedBy
            ? t('SSH: login to {0} failed with the saved password of the authentication profile {1}. Delete it? Every host that uses the profile loses it.', q.label, q.sharedBy)
            : t('SSH: login to {0} failed with the saved password. Delete it?', q.label)
        return await vscode.window.showWarningMessage(message, remove, keep) === remove
    }

    /** SEC-08: a command allowed once is not asked about again (a quiet reconnect may run it) */
    isProxyCommandApproved (command: string): boolean {
        return this.state.get<string[]>(APPROVED_PROXY_KEY, []).includes(command)
    }

    /** SEC-08: a ProxyCommand runs a program on this PC — confirm each distinct command once. */
    confirmProxyCommand (profile: HostProfile, command: string): Promise<boolean> {
        const approved = this.state.get<string[]>(APPROVED_PROXY_KEY, [])
        if (approved.includes(command)) {
            return Promise.resolve(true)
        }
        return this.queue.run(async () => {
            const run = t('Run')
            const pick = await vscode.window.showWarningMessage(
                t('SSH: connecting to {0} runs the following command on this PC (ProxyCommand)', profile.name),
                { modal: true, detail: t('{0}\n\nMake sure this is a command you configured. Once allowed, the same command is not asked about again.', command) },
                run,
            )
            if (pick !== run) {
                return false
            }
            await this.state.update(APPROVED_PROXY_KEY, [...approved, command])
            return true
        })
    }

    showError (message: string): void {
        void vscode.window.showErrorMessage(message)
    }

    async confirmAlternativePort (profile: HostProfile, forward: string, port: number): Promise<boolean> {
        const use = t('Use port {0}', port)
        const pick = await vscode.window.showWarningMessage(
            t('SSH {0}: the port of {1} is already in use by another program. Use port {2} this time?', profile.name, forward, port),
            use,
        )
        return pick === use
    }

    /** Lets "SSH: Save password" undo an earlier "Don't save". */
    async clearDeclined (secretKey: string): Promise<void> {
        await this.state.update(DECLINED_PREFIX + secretKey, undefined)
    }

    askKeyboardInteractive (profile: HostProfile, name: string, instructions: string, prompts: KeyboardInteractivePrompt[]): Promise<string[] | undefined> {
        return this.queue.run(async () => {
            const answers: string[] = []
            const links = findWebLinks([name, instructions, ...prompts.map(p => p.prompt)].join('\n'))
            for (let i = 0; i < prompts.length; i++) {
                const p = prompts[i]
                const v = await askKeyboardInteractiveAnswer({
                    title: `SSH: ${hostLabel(profile)}${name ? ' — ' + name : ''}${prompts.length > 1 ? ` (${i + 1}/${prompts.length})` : ''}`,
                    prompt: [instructions, p.prompt].filter(Boolean).join(' — '),
                    password: !p.echo,
                    links,
                })
                if (v === undefined) {
                    return undefined
                }
                answers.push(v)
            }
            return answers
        })
    }

    confirmHostKey (profile: HostProfile, q: HostKeyQuestion): Promise<HostKeyDecision> {
        return this.queue.run(async () => {
            const where = `${profile.host}${profile.port !== 22 ? ':' + profile.port : ''}`
            if (q.status === 'unknown' && q.otherKeyTypes?.length) {
                // SEC-20: OpenSSH warns here too; the server used to show a key of another type
                const trust = t('Trust and save')
                const once = t('Connect once')
                const pick = await vscode.window.showErrorMessage(
                    t('Warning: {0} ({1}) presents a key of a type that is not stored for it', profile.name, where),
                    {
                        modal: true,
                        detail: t('known_hosts has a {0} key for this server, but the server now presents a {1} key:\n{2}\n\nThis can happen after a server update, or when someone intercepts the connection (man-in-the-middle attack). Connect only if your server administrator confirms this fingerprint.\n"Trust and save" stores it in {3}.', q.otherKeyTypes.join(', '), q.keyType, q.fingerprint, q.knownHostsPath),
                    },
                    trust,
                    once,
                )
                return pick === trust ? 'trust' : pick === once ? 'once' : 'reject'
            }
            if (q.status === 'unknown') {
                const trust = t('Trust and save')
                const once = t('Connect once')
                const pick = await vscode.window.showWarningMessage(
                    t('First connection to this server: {0} ({1})', profile.name, where),
                    {
                        modal: true,
                        detail: t('{0}\n{1}\n\nCheck that this fingerprint matches the one your server administrator gave you before connecting.\n"Trust and save" stores it in {2}.', q.keyType, q.fingerprint, q.knownHostsPath),
                    },
                    trust,
                    once,
                )
                return pick === trust ? 'trust' : pick === once ? 'once' : 'reject'
            }
            const open = t('Open known_hosts')
            const title = q.status === 'changed'
                ? t('Warning: the host key of {0} ({1}) has changed', profile.name, where)
                : t('Warning: the host key of {0} ({1}) has been revoked', profile.name, where)
            const removeArg = q.status === 'changed' && profile.port !== 22 ? `"[${profile.host}]:${profile.port}"` : profile.host
            const detail = q.status === 'changed'
                ? t('Someone may be intercepting the connection (man-in-the-middle attack). The connection was refused.\n\nNew key: {0} {1}\n\nIf you are sure the key changed (for example, the server was reinstalled), remove the old key with the command below in a terminal, then connect again:\nssh-keygen -R {2}', q.keyType, q.fingerprint, removeArg)
                : t('This key is marked as revoked in known_hosts. The connection was refused.\n\n{0} {1}', q.keyType, q.fingerprint)
            // Changed key: the manager re-checks the server and replaces the key only after another confirmation
            const manage = t('Manage host keys…')
            const buttons = q.status === 'changed' && this.openHostKeyManager ? [manage, open] : [open]
            const pick = await vscode.window.showErrorMessage(title, { modal: true, detail }, ...buttons)
            if (pick === open) {
                this.openKnownHosts(q.knownHostsPath)
            }
            if (pick === manage) {
                // After this prompt is closed: the manager may connect again (re-check)
                const openManager = this.openHostKeyManager
                setTimeout(() => openManager?.(profile), 0)
            }
            return 'reject'
        })
    }
}
