/**
 * One login attempt's authentication: which methods to try and in what order (the same order and
 * "saved password, then prompt" fallbacks as Tabby's SSHSession), the ssh2 auth requests for them,
 * and the secrets typed meanwhile. A new AuthSession is made for every connection attempt.
 *
 * It reaches the connection only through `AuthHooks`, so this file has no `vscode` dependency.
 * The pure choice of the next method is in authSelection.ts.
 */
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import { BaseAgent, createAgent, ParsedKey, utils as sshUtils } from 'ssh2'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { describeProfile, expandPath, HostProfile } from '../config/profile'
import { hostPasswordKey, passphraseKey } from '../config/secrets'
import { detectAgent } from '../config/hostDetails'
import type { AuthInfo, ConnectionDeps, KeyboardInteractivePrompt, PasswordRetry, SaveOffer } from './connection'
import { selectNextAuthMethod, updateAuthPlanAfterFailure } from './authSelection'
import { windowsAgentPipe } from './agentPipe'
import { ERR, WARN } from './marks'

const DEFAULT_KEY_FILES = ['id_ed25519', 'id_ecdsa', 'id_rsa']
const MAX_PASSWORD_PROMPTS = 3

type AuthMethod =
    | { type: 'none' }
    | { type: 'agent', agent: string }
    | { type: 'publickey', path: string }
    | { type: 'saved-password', password: string }
    | { type: 'keyboard-interactive', savedPassword?: string }
    | { type: 'prompt-password', retry?: PasswordRetry }

/** What an auth request tells about the login if it succeeds */
function authInfoOf (auth: Ssh2Auth, method: AuthMethod): AuthInfo {
    switch (auth.type) {
        case 'publickey': {
            const parsed = sshUtils.parseKey(auth.key, auth.passphrase)
            const key = Array.isArray(parsed) ? parsed[0] : parsed
            return {
                method: 'publickey',
                publicKey: key && !(key instanceof Error) ? key.getPublicSSH() : undefined,
                keyPath: method.type === 'publickey' ? method.path : undefined,
            }
        }
        case 'agent': return { method: 'agent' }
        default: return { method: auth.type }
    }
}

function sshAuthType (m: AuthMethod): string {
    switch (m.type) {
        case 'none': return 'none'
        case 'agent': return 'publickey'
        case 'publickey': return 'publickey'
        case 'saved-password': return 'password'
        case 'prompt-password': return 'password'
        case 'keyboard-interactive': return 'keyboard-interactive'
    }
}

// ssh2's auth object union isn't exported in a convenient form; this is the subset we produce.
type Ssh2Auth =
    | { type: 'none', username: string }
    | { type: 'password', username: string, password: string }
    | { type: 'publickey', username: string, key: Buffer, passphrase?: string }
    | { type: 'agent', username: string, agent: string | BaseAgent }
    | { type: 'keyboard-interactive', username: string, prompt: (name: string, instructions: string, lang: string, prompts: KeyboardInteractivePrompt[], finish: (answers: string[]) => void) => void }

/** Tabby's heuristic (KeyboardInteractivePrompt.isAPasswordPrompt) */
function isPasswordPrompt (p: KeyboardInteractivePrompt): boolean {
    return !p.echo && p.prompt.toLowerCase().includes('password')
}

export function isEncryptedKeyError (message: string): boolean {
    return /passphrase|encrypted/i.test(message)
}

/** What the authentication needs from the connection attempt it belongs to */
export interface AuthHooks {
    /** Shows a progress line in terminals (and logs it) */
    message: (line: string) => void
    /** Before a prompt: true (and noted) when the attempt is quiet and must not show it */
    holdPrompt: () => boolean
    /** Waits for the user without the login timing out meanwhile */
    askUser: <T>(ask: () => Promise<T>) => Promise<T>
    /** Ends the attempt */
    abort: () => void
}

type TypedSecret = { offer: SaveOffer, value: string, remember: boolean }

export class AuthSession {
    private remainingMethods: AuthMethod[] = []
    private allowedMethods: string[] = []
    private firstAuthCall = true
    /** Typed secrets waiting for the login result: saved (remember) or offered (not remembered) on success */
    private pendingSecrets: TypedSecret[] = []
    /** The typed password sent in the last attempt; dropped if that attempt failed */
    private lastTypedPassword?: TypedSecret
    private passwordPrompts = 0
    private _triedSavedPassword = false
    private _authError?: Error
    /** What the last auth request sent; becomes authInfo on success */
    private attemptAuth?: AuthInfo
    /** The agent key the last signature was made with: only keys the server accepted get signed */
    private agentSigned?: Buffer
    /** SEC-11: private key file contents read for this attempt; wiped once authentication is over */
    private keyMaterial: Buffer[] = []
    /** The attempt is over (wipeKeyMaterial ran); a login loop still waiting on a prompt stops here */
    private over = false

    private constructor (
        private readonly profile: HostProfile,
        private readonly deps: ConnectionDeps,
        private readonly username: string,
        private readonly hooks: AuthHooks,
    ) { }

    /** The methods to try for `username`, in order */
    static async create (profile: HostProfile, deps: ConnectionDeps, username: string, hooks: AuthHooks): Promise<AuthSession> {
        const session = new AuthSession(profile, deps, username, hooks)
        await session.prepare()
        return session
    }

    /** A saved password was sent (it may be the reason the login failed) */
    get triedSavedPassword (): boolean {
        return this._triedSavedPassword
    }

    /** Why the next method could not be chosen or built; ends the login with this error */
    get authError (): Error | undefined {
        return this._authError
    }

    /** How the login went, once it succeeded: the last method sent */
    get authInfo (): AuthInfo | undefined {
        const a = this.attemptAuth
        return a?.method === 'agent' ? { ...a, publicKey: this.agentSigned } : a
    }

    /** ssh2's authHandler */
    authHandler (methodsLeft: string[] | null, partialSuccess: boolean | null, next: (auth: unknown) => void): void {
        // Must not return a Promise: ssh2 treats any non-undefined return value as the next method.
        this.next(methodsLeft, !!partialSuccess).then(next, (e: unknown) => {
            this._authError = e instanceof Error ? e : new Error(String(e))
            next(false)
        })
    }

    /** Drops the private key file contents read for this attempt */
    wipeKeyMaterial (): void {
        this.over = true
        for (const b of this.keyMaterial) {
            b.fill(0)
        }
        this.keyMaterial = []
    }

    /** Builds the ordered method list — same order as Tabby's SSHSession.init(). */
    private async prepare (): Promise<void> {
        const p = this.profile
        const username = this.username
        const auth = p.auth
        const methods: AuthMethod[] = [{ type: 'none' }]

        if (auth === 'auto' || auth === 'agent') {
            const agent = detectAgent(this.deps.agentPath?.(), this.deps.platform, this.deps.env, windowsAgentPipe)
            if (agent) {
                methods.push({ type: 'agent', agent })
            } else if (auth === 'agent') {
                this.hooks.message(`${WARN} ${t('Agent authentication is selected, but no running SSH agent was found')}`)
            }
        }

        if (auth === 'auto' || auth === 'publicKey') {
            const ctx = { home: this.deps.homedir, host: p.host, user: username }
            let keys = p.privateKeys.map(k => expandPath(k, ctx))
            if (!keys.length) {
                keys = DEFAULT_KEY_FILES.map(f => path.join(this.deps.homedir, '.ssh', f)).filter(f => fs.existsSync(f))
            }
            for (const k of keys) {
                methods.push({ type: 'publickey', path: k })
            }
        }

        const stored = await this.deps.secrets.get(hostPasswordKey(p, username))
        if ((auth === 'auto' || auth === 'password') && stored !== undefined) {
            methods.push({ type: 'saved-password', password: stored })
        }
        if (auth === 'auto' || auth === 'keyboardInteractive') {
            if (stored !== undefined) {
                methods.push({ type: 'keyboard-interactive', savedPassword: stored })
            }
            methods.push({ type: 'keyboard-interactive' })
        }
        if (auth === 'auto' || auth === 'password') {
            methods.push({ type: 'prompt-password' })
        }

        this.remainingMethods = methods
    }

    private async next (methodsLeft: string[] | null, partialSuccess: boolean): Promise<Ssh2Auth | false> {
        if (this.lastTypedPassword) {
            // We are called again, so the typed password was either a first factor (partial success) or wrong
            const typed = this.lastTypedPassword
            this.lastTypedPassword = undefined
            if (!partialSuccess) {
                this.pendingSecrets = this.pendingSecrets.filter(s => s !== typed)
                if (this.passwordPrompts < MAX_PASSWORD_PROMPTS) {
                    // Like OpenSSH: let the user retype a mistyped password (up to 3 tries)
                    this.remainingMethods.unshift({ type: 'prompt-password', retry: 'wrong' })
                }
            }
        }
        if (!this.firstAuthCall && methodsLeft) {
            const plan = updateAuthPlanAfterFailure(
                this.remainingMethods,
                { partialSuccess, remainingMethods: methodsLeft },
                sshAuthType,
                (type): AuthMethod | null => (type === 'keyboard-interactive' ? { type: 'keyboard-interactive' } : null),
            )
            this.remainingMethods = plan.remainingMethods
            if (plan.allowedMethods.length) {
                this.allowedMethods = plan.allowedMethods
            }
        }
        this.firstAuthCall = false

        while (true) {
            if (this.over) {
                return false
            }
            const method = selectNextAuthMethod(this.remainingMethods, this.allowedMethods, sshAuthType)
            if (!method) {
                return false
            }
            this.remainingMethods = this.remainingMethods.filter(m => m !== method)
            const auth = await this.buildAuth(method)
            if (auth) {
                this.attemptAuth = authInfoOf(auth, method)
                return auth
            }
        }
    }

    /** Returns null to skip the method (missing key file, prompt cancelled…). */
    private async buildAuth (method: AuthMethod): Promise<Ssh2Auth | null> {
        const p = this.profile
        const username = this.username
        switch (method.type) {
            case 'none':
                return { type: 'none', username }

            case 'agent': {
                this.hooks.message(t('Trying the SSH agent'))
                this.agentSigned = undefined
                // ssh2 only asks the agent to sign once the server accepted that key: remember which one it was
                const agent = createAgent(method.agent)
                const sign = agent.sign.bind(agent) as (...args: unknown[]) => void
                ;(agent as unknown as { sign: (...args: unknown[]) => void }).sign = (pubKey: unknown, ...rest: unknown[]) => {
                    const key = pubKey as ParsedKey | Buffer
                    this.agentSigned = Buffer.isBuffer(key) ? key : typeof key?.getPublicSSH === 'function' ? key.getPublicSSH() : undefined
                    sign(pubKey, ...rest)
                }
                return { type: 'agent', username, agent }
            }

            case 'publickey':
                return this.buildPublicKeyAuth(method.path)

            case 'saved-password':
                this.hooks.message(t('Using the saved password'))
                this._triedSavedPassword = true
                return { type: 'password', username, password: method.password }

            case 'prompt-password': {
                const retry: PasswordRetry = method.retry ?? (this._triedSavedPassword ? 'saved-failed' : undefined)
                if (this.hooks.holdPrompt()) {
                    // No password is sent: the method is skipped, the attempt ends as NeedsUserError
                    return null
                }
                this.passwordPrompts++
                const answer = await this.hooks.askUser(() => this.deps.ui.askPassword(p, username, retry))
                if (!answer) {
                    return null
                }
                const typed = {
                    offer: { kind: 'password' as const, secretKey: hostPasswordKey(p, username), label: p.authProfilePassword && p.authProfileName
                        ? t('{0} (authentication profile {1})', describeProfile({ ...p, user: username }), p.authProfileName)
                        : describeProfile({ ...p, user: username }) },
                    value: answer.value,
                    remember: answer.remember,
                }
                // Only one typed password can be the right one: replace any earlier entry
                this.pendingSecrets = [...this.pendingSecrets.filter(s => s.offer.kind !== 'password'), typed]
                this.lastTypedPassword = typed
                return { type: 'password', username, password: answer.value }
            }

            case 'keyboard-interactive': {
                let round = 0
                return {
                    type: 'keyboard-interactive',
                    username,
                    prompt: (name, instructions, _lang, prompts, finish) => {
                        round++
                        // First round: answer password prompts with the stored password, like Tabby
                        if (round === 1 && method.savedPassword !== undefined && prompts.length > 0 && prompts.every(isPasswordPrompt)) {
                            this.hooks.message(t('Answering keyboard-interactive with the saved password'))
                            this._triedSavedPassword = true
                            finish(prompts.map(() => method.savedPassword!))
                            return
                        }
                        if (instructions) {
                            this.hooks.message(instructions)
                        }
                        if (this.hooks.holdPrompt()) {
                            // Stop before answering: blank answers would count as a failed login on the server
                            this.hooks.abort()
                            finish(prompts.map(() => ''))
                            return
                        }
                        this.hooks.askUser(() => this.deps.ui.askKeyboardInteractive(p, name, instructions, prompts)).then(
                            answers => finish(answers ?? prompts.map(() => '')),
                            () => finish(prompts.map(() => '')),
                        )
                    },
                }
            }
        }
    }

    private async buildPublicKeyAuth (keyPath: string): Promise<Ssh2Auth | null> {
        const username = this.username
        let contents: Buffer
        try {
            contents = await fsp.readFile(keyPath)
            if (this.over) {
                // SEC-11: read after the attempt ended, so nothing would wipe it later
                contents.fill(0)
                return null
            }
            this.keyMaterial.push(contents)
        } catch (e) {
            this.hooks.message(`${WARN} ${t('Cannot read private key: {0} ({1})', keyPath, errorMessage(e))}`)
            return null
        }

        let parsed = sshUtils.parseKey(contents)
        if (!(parsed instanceof Error)) {
            const key = Array.isArray(parsed) ? parsed[0] : parsed
            if (!key.isPrivateKey()) {
                this.hooks.message(`${WARN} ${t('{0} is a public key. Specify a private key file', keyPath)}`)
                return null
            }
            this.hooks.message(t('Trying private key: {0}', keyPath))
            return { type: 'publickey', username, key: contents }
        }
        if (!isEncryptedKeyError(parsed.message)) {
            this.hooks.message(`${ERR} ${t('Unrecognized private key format: {0} ({1})', keyPath, parsed.message)}`)
            return null
        }

        // Encrypted key: stored passphrase first, then ask (Tabby: loadPrivateKeyWithPassphraseMaybe)
        const secretKey = passphraseKey(contents)
        const stored = await this.deps.secrets.get(secretKey)
        if (stored !== undefined) {
            parsed = sshUtils.parseKey(contents, stored)
            if (!(parsed instanceof Error)) {
                this.hooks.message(t('Trying private key: {0} (saved passphrase)', keyPath))
                return { type: 'publickey', username, key: contents, passphrase: stored }
            }
            await this.deps.secrets.delete(secretKey)
        }

        let retry = false
        while (true) {
            if (this.hooks.holdPrompt()) {
                // Skip this key; other methods (agent, keys without a passphrase) may still log in
                return null
            }
            const answer = await this.hooks.askUser(() => this.deps.ui.askPassphrase(this.profile, keyPath, retry))
            if (!answer) {
                this.hooks.message(`${WARN} ${t('Passphrase entry cancelled; skipping {0}', keyPath)}`)
                return null
            }
            parsed = sshUtils.parseKey(contents, answer.value)
            if (!(parsed instanceof Error)) {
                if (answer.remember) {
                    // The passphrase is proven correct (the key decrypted), so save right away like Tabby
                    await this.deps.secrets.set(secretKey, answer.value)
                } else if (!this.pendingSecrets.some(s => s.offer.secretKey === secretKey)) {
                    this.pendingSecrets.push({ offer: { kind: 'passphrase', secretKey, label: keyPath }, value: answer.value, remember: false })
                }
                this.hooks.message(t('Trying private key: {0}', keyPath))
                return { type: 'publickey', username, key: contents, passphrase: answer.value }
            }
            retry = true
        }
    }

    /**
     * After login: save secrets the user chose to remember; for the rest, ask once
     * (non-blocking notification) whether to save them.
     */
    async settlePendingSecrets (): Promise<void> {
        const pending = this.pendingSecrets
        this.pendingSecrets = []
        this.lastTypedPassword = undefined
        for (const s of pending) {
            try {
                if (s.remember) {
                    await this.deps.secrets.set(s.offer.secretKey, s.value)
                    this.hooks.message(s.offer.kind === 'password' ? t('Password saved in the OS keychain') : t('Key passphrase saved in the OS keychain'))
                } else if (await this.deps.ui.offerToSave(this.profile, s.offer)) {
                    await this.deps.secrets.set(s.offer.secretKey, s.value)
                    this.deps.logger.info(`${s.offer.kind} saved for ${s.offer.label}`)
                }
            } catch (e) {
                this.deps.logger.error(`could not save ${s.offer.kind}: ${errorMessage(e)}`)
            }
        }
    }
}
