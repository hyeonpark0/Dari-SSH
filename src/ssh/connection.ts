/**
 * One SSH connection to one host. Shared by terminals and the SFTP file system (CONN-28/29).
 *
 * The authentication flow mirrors Tabby's SSHSession (tabby-ssh/src/session/ssh.ts):
 * the same method order, the same "saved password → prompt" fallbacks and passphrase caching,
 * but implemented on ssh2 and with all UI behind the `ConnectionUi` interface so this file
 * has no `vscode` dependency and can run in integration tests.
 */
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import { Duplex } from 'stream'
import { BaseAgent, Client, ClientChannel, createAgent, ParsedKey, SFTPWrapper, TcpConnectionDetails, utils as sshUtils } from 'ssh2'
import { Emitter, Event } from '../core/event'
import { Logger, stripAnsi } from '../core/log'
import { t } from '../core/l10n'
import { CancelledError, errorMessage, isCancelled, NeedsUserError, TimeoutError, withTimeout } from '../core/util'
import { redactSecrets } from '../core/redact'
import { describeProfile, expandPath, HostProfile, resolveUsername } from '../config/profile'
import { hostPasswordKey, passphraseKey, SecretStore } from '../config/secrets'
import { selectNextAuthMethod, updateAuthPlanAfterFailure } from './authSelection'
import { describeHostKey, HostKeyInfo } from './hostKey'
import { HostKeyStatus, KnownHostsStore } from './knownHosts'
import { formatArgv, proxyCommandArgv, ProxyProcess, spawnProxyCommand } from './transport'
import { connectViaProxy } from './proxy'
import { defaultServerHostKeyAlgorithms, resolveAlgorithms, supportedAlgorithms } from './algorithms'
import { preferredHostKeyAlgorithms } from './hostKeyCatalog'
import { ForwardManager } from '../forward/forwarder'
import { connect as netConnect } from 'net'
import { defaultDisplay, fakeCookie, MIT_COOKIE, parseDisplay, readXauthCookie, X11Display, X11SetupRewriter } from './x11'
import { ClientId } from './clientId'

export const WINDOWS_OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'
const DEFAULT_KEY_FILES = ['id_ed25519', 'id_ecdsa', 'id_rsa']
const MAX_PASSWORD_PROMPTS = 3

export interface SecretAnswer {
    value: string
    remember: boolean
}

export interface KeyboardInteractivePrompt {
    prompt: string
    echo: boolean
}

export type HostKeyDecision = 'trust' | 'once' | 'reject'

export interface HostKeyQuestion {
    status: Exclude<HostKeyStatus, 'known'>
    keyType: string
    fingerprint: string
    knownHostsPath: string
    /** SEC-20: status 'unknown', but keys of these other types are stored for the host */
    otherKeyTypes?: string[]
}

/** Why a password is asked again: the stored one failed, or the one just typed was wrong. */
export type PasswordRetry = 'saved-failed' | 'wrong' | undefined

/** A secret that worked but was not saved; the UI may offer to save it after login. */
export interface SaveOffer {
    kind: 'password' | 'passphrase'
    /** SecretStore key — stable per host/user (password) or per key file content (passphrase) */
    secretKey: string
    /** `user@host[:port]` or the key file path */
    label: string
}

/** Everything the connection needs to ask the user. Returning `undefined` means "cancelled". */
export interface ConnectionUi {
    askUsername(profile: HostProfile): Promise<string | undefined>
    askPassword(profile: HostProfile, user: string, retry: PasswordRetry): Promise<SecretAnswer | undefined>
    askPassphrase(profile: HostProfile, keyPath: string, retry: boolean): Promise<SecretAnswer | undefined>
    /** Called after a successful login for secrets typed without "remember"; resolve true to save. */
    offerToSave(profile: HostProfile, offer: SaveOffer): Promise<boolean>
    askKeyboardInteractive(profile: HostProfile, name: string, instructions: string, prompts: KeyboardInteractivePrompt[]): Promise<string[] | undefined>
    confirmHostKey(profile: HostProfile, question: HostKeyQuestion): Promise<HostKeyDecision>
    /** Asked before running a ProxyCommand (SEC-08); the UI may remember approved commands. */
    confirmProxyCommand(profile: HostProfile, command: string): Promise<boolean>
    /** Non-blocking error notification (e.g. a port forward failed to start) */
    showError(message: string): void
    /** FWD-09: the forward's port is taken; resolve true to listen on `port` instead */
    confirmAlternativePort?(profile: HostProfile, forward: string, port: number): Promise<boolean>
    /**
     * SEC-34: login failed after the saved password was tried; resolve true to delete it.
     * `sharedBy` is the authentication profile whose hosts all use this password. Without this
     * method the password is kept.
     */
    confirmForgetPassword?(profile: HostProfile, question: { label: string, sharedBy?: string }): Promise<boolean>
}

/** Incoming connection on a remote (server side) port forward */
export interface TcpConnectionEvent {
    info: TcpConnectionDetails
    accept: () => ClientChannel
    reject: () => void
}

export interface ConnectionDeps {
    ui: ConnectionUi
    secrets: SecretStore
    knownHosts: KnownHostsStore
    logger: Logger
    verifyHostKeys: () => boolean
    homedir: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    /** Explicit agent socket/pipe (or "pageant"); auto-detected when undefined. */
    agentPath?: () => string | undefined
    /** TERM-24: configured X display (dari.x11Display); $DISPLAY or the platform default when empty */
    x11Display?: () => string | undefined
    /** Real cookie of the local X server; defaults to running `xauth list` */
    x11Cookie?: (display: string) => Promise<Buffer | undefined>
    /**
     * DARI-03: how the client names itself (SSH version string, GMT_CLIENT on shell and exec
     * channels); undefined (or no function): ssh2's own version string and no variable
     */
    clientId?: () => ClientId | undefined
}

/** X11 forwarding state of one connection (the fake cookie the server knows) */
interface X11Session {
    display: X11Display
    fake: Buffer
    real?: Buffer
    reportedFailure: boolean
}

export interface ExecResult {
    stdout: Buffer
    stderr: string
    /** exit code; null when the channel closed without one (e.g. output cut at maxBytes) */
    code: number | null
    /** stdout was cut at maxBytes */
    truncated: boolean
}

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected'

/** How the connection logged in (the last method of a successful login) */
export interface AuthInfo {
    method: 'none' | 'publickey' | 'agent' | 'password' | 'keyboard-interactive'
    /** publickey / agent: the public key blob (SSH wire format) the server accepted, when known */
    publicKey?: Buffer
    /** publickey: the private key file */
    keyPath?: string
}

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

const WARN = '\x1b[30;43m ! \x1b[0m'
const ERR = '\x1b[30;41m X \x1b[0m'

/** Tabby's heuristic (KeyboardInteractivePrompt.isAPasswordPrompt) */
function isPasswordPrompt (p: KeyboardInteractivePrompt): boolean {
    return !p.echo && p.prompt.toLowerCase().includes('password')
}

/**
 * The login timeout (readyTimeout). Unlike ssh2's own timer it stops while the user is asked
 * something (host key, password, a browser approval: DARI-05) and starts over once they answer.
 */
class LoginTimer {
    private timer?: NodeJS.Timeout
    private waits = 0
    private stopped = false

    constructor (private readonly ms: number, private readonly onTimeout: () => void) {
        this.start()
    }

    private start (): void {
        if (this.ms > 0 && !this.stopped) {
            this.timer = setTimeout(this.onTimeout, this.ms)
        }
    }

    pause (): void {
        this.waits++
        clearTimeout(this.timer)
    }

    resume (): void {
        if (--this.waits === 0) {
            this.start()
        }
    }

    stop (): void {
        this.stopped = true
        clearTimeout(this.timer)
    }
}

/** SSH_MSG_CHANNEL_OPEN_FAILURE reason codes (RFC 4254 5.1) */
const OPEN_FAILURE = { ADMINISTRATIVELY_PROHIBITED: 1, CONNECT_FAILED: 2 } as const

/**
 * Explains why a jump host could not reach the target. Checked against real OpenSSH servers
 * (test/docker): refused port → "Connection refused" (reason 2), AllowTcpForwarding=no → "open failed"
 * (reason 1), dropped packets → no answer at all (timeout).
 */
export function jumpFailureMessage (e: unknown, hopName: string, p: Pick<HostProfile, 'host' | 'port' | 'readyTimeout'>): string {
    const target = `${p.host}:${p.port}`
    const head = t('Jump host {0} cannot connect to {1}', hopName, target)
    const check = t('Check that it is reachable from the jump host: nc -vz {0} {1}', p.host, p.port)
    if (e instanceof TimeoutError) {
        return t('{0}: no response for {1} seconds.', head, Math.round(p.readyTimeout / 1000)) + '\n' +
            t('Connections from the jump host to this address seem to be blocked (e.g. by a firewall). The address must be as seen from the jump host (usually an internal IP). {0}', check)
    }
    const reason = (e as { reason?: unknown })?.reason
    if (reason === OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED) {
        return t('{0}: the jump host refused to forward the connection.', head) + '\n' +
            t('AllowTcpForwarding is turned off in the sshd configuration of the jump host (AllowTcpForwarding no), or forwarding is restricted for this account.')
    }
    if (reason === OPEN_FAILURE.CONNECT_FAILED || /refused/i.test(errorMessage(e))) {
        return `${head}: ${errorMessage(e).replace(/^\(SSH\) Channel open failure: /, '')}.\n` +
            t('No SSH server is listening on this address and port as seen from the jump host. The address must be as seen from the jump host (usually an internal IP). {0}', check)
    }
    return `${head}: ${errorMessage(e)}.\n${check}`
}

export function isEncryptedKeyError (message: string): boolean {
    return /passphrase|encrypted/i.test(message)
}

export class SshConnection {
    private client?: Client
    private x11?: X11Session
    private sftpPromise?: Promise<SFTPWrapper>
    private connectPromise?: Promise<void>
    private refCount = 0
    private _state: ConnectionState = 'idle'
    private _username?: string

    // per-attempt auth state
    private remainingMethods: AuthMethod[] = []
    private allowedMethods: string[] = []
    private firstAuthCall = true
    /** Typed secrets waiting for the login result: saved (remember) or offered (not remembered) on success */
    private pendingSecrets: { offer: SaveOffer, value: string, remember: boolean }[] = []
    /** The typed password sent in the last attempt; dropped if that attempt failed */
    private lastTypedPassword?: { offer: SaveOffer, value: string, remember: boolean }
    private passwordPrompts = 0
    private triedSavedPassword = false
    private hostKeyRejected?: string
    /** Key types in known_hosts for this host, read before each connect (SEC-20) */
    private storedHostKeyTypes: string[] = []
    private authError?: Error
    /** What the last auth request sent; becomes authInfo on success */
    private attemptAuth?: AuthInfo
    /** The agent key the last signature was made with: only keys the server accepted get signed */
    private agentSigned?: Buffer
    private _authInfo?: AuthInfo

    private proxyProcess?: ProxyProcess
    private readonly tcpConnectionEmitter = new Emitter<TcpConnectionEvent>()
    /** Remote port forward connections from the server */
    readonly onTcpConnection: Event<TcpConnectionEvent> = this.tcpConnectionEmitter.event
    /** Port forwards running over this connection */
    readonly forwards: ForwardManager

    private readonly stateEmitter = new Emitter<ConnectionState>()
    private readonly messageEmitter = new Emitter<string>()

    readonly onDidChangeState: Event<ConnectionState> = this.stateEmitter.event
    /** Human readable progress lines (with ANSI colors) — shown in terminals like Tabby's " SSH " lines. */
    readonly onMessage: Event<string> = this.messageEmitter.event

    constructor (
        readonly profile: HostProfile,
        private readonly deps: ConnectionDeps,
        /** Jump host connection this one tunnels through (CONN-02) */
        readonly via?: SshConnection,
    ) {
        this.forwards = new ForwardManager(this, deps.logger, message => deps.ui.showError(message), (forward, port) => deps.ui.confirmAlternativePort?.(profile, forward, port) ?? Promise.resolve(false))
    }

    get state (): ConnectionState {
        return this._state
    }

    get username (): string | undefined {
        return this._username
    }

    get references (): number {
        return this.refCount
    }

    /** How this connection logged in; undefined before the first login */
    get authInfo (): AuthInfo | undefined {
        return this._authInfo
    }

    private setState (s: ConnectionState): void {
        if (this._state !== s) {
            this._state = s
            this.stateEmitter.fire(s)
        }
    }

    /** Shows a progress line in terminals; `log: false` for lines another connection already logged. */
    private message (msg: string, log = true): void {
        if (log) {
            this.deps.logger.info(stripAnsi(msg))
        }
        this.messageEmitter.fire(msg)
    }

    ref (): void {
        this.refCount++
    }

    /** Drops one user; the connection closes when nobody uses it anymore. */
    unref (): void {
        this.refCount = Math.max(0, this.refCount - 1)
        if (this.refCount === 0) {
            this.disconnect()
        }
    }

    /**
     * Connects (once) — concurrent callers share the same attempt.
     * Aborting `signal` stops waiting; the attempt itself is only cancelled when no other
     * user (terminal / file system) holds a reference to this connection.
     *
     * `quiet`: show no prompt (VS Code reopening remote files by itself, not the user asking):
     * saved passwords, keys without a passphrase and the SSH agent still work; anything that would
     * ask the user ends the attempt with NeedsUserError instead. Someone asking for real while a
     * quiet attempt runs lifts that, and tries again if it already gave up.
     */
    connect (signal?: AbortSignal, options: { quiet?: boolean } = {}): Promise<void> {
        if (this._state === 'connected' && this.client) {
            return Promise.resolve()
        }
        let shared: Promise<void>
        if (!this.connectPromise) {
            const attempt = new AbortController()
            this.attemptAbort = attempt
            this.quiet = options.quiet === true
            this.neededUser = false
            this.connectPromise = this.doConnect(attempt.signal).catch((e: unknown) => {
                throw this.neededUser || e instanceof NeedsUserError ? new NeedsUserError(this.profile.name) : e
            }).finally(() => {
                this.connectPromise = undefined
                this.attemptAbort = undefined
                this.quiet = false
            })
            shared = this.connectPromise
        } else if (!options.quiet && this.quiet) {
            this.quiet = false
            shared = this.connectPromise.catch((e: unknown) => e instanceof NeedsUserError ? this.connect() : Promise.reject(e))
        } else {
            shared = this.connectPromise
        }
        if (!signal) {
            return shared
        }
        return new Promise<void>((resolve, reject) => {
            const onAbort = () => {
                if (this.refCount <= 1) {
                    this.attemptAbort?.abort()
                }
                reject(new CancelledError(t('Connection cancelled')))
            }
            if (signal.aborted) {
                onAbort()
                return
            }
            signal.addEventListener('abort', onAbort, { once: true })
            shared.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
        })
    }

    private attemptAbort?: AbortController
    /** The running attempt shows no prompt (see connect) */
    private quiet = false
    /** A quiet attempt skipped a prompt it would have shown */
    private neededUser = false

    /** Before a prompt: true (and noted) when the attempt is quiet and must not show it */
    private holdPrompt (): boolean {
        if (!this.quiet) {
            return false
        }
        this.neededUser = true
        return true
    }
    /** SEC-11: private key file contents read for this attempt; wiped once authentication is over */
    private keyMaterial: Buffer[] = []

    /** Login timeout of the attempt in progress; paused while the user is asked */
    private loginTimer?: LoginTimer

    /** Waits for the user without the login timing out meanwhile */
    private async askUser<T> (ask: () => Promise<T>): Promise<T> {
        const timer = this.loginTimer
        timer?.pause()
        try {
            return await ask()
        } finally {
            timer?.resume()
        }
    }

    private wipeKeyMaterial (): void {
        for (const b of this.keyMaterial) {
            b.fill(0)
        }
        this.keyMaterial = []
    }

    private async doConnect (signal: AbortSignal): Promise<void> {
        const p = this.profile
        this.setState('connecting')
        try {
            if (p.authProfile && p.authProfileName === undefined) {
                // DATA-28: never fall back to other login details when the profile is gone
                throw new Error(t('Authentication profile "{0}" not found. Pick another one for this host, or add it with "Manage Authentication Profiles".', p.authProfile))
            }
            for (const u of p.unsupported) {
                this.message(`${WARN} ${t('Setting "{0}" is not supported yet and is ignored', u)}`)
            }

            let username = resolveUsername(p.user, this.deps.env)
            if (!username) {
                if (this.holdPrompt()) {
                    throw new NeedsUserError(p.name)
                }
                username = await this.deps.ui.askUsername(p)
                if (!username) {
                    throw new CancelledError(t('Username entry cancelled'))
                }
            }
            if (signal.aborted) {
                throw new CancelledError(t('Connection cancelled'))
            }
            this._username = username
            await this.prepareAuth(username)
            const sock = await this.openTransport(username, signal)
            this.storedHostKeyTypes = this.deps.verifyHostKeys() ? await this.deps.knownHosts.keyTypes(p.host, p.port).catch(() => []) : []
            await this.openClient(username, signal, sock)
            this.setState('connected')
            void this.forwards.startProfileForwards()
        } catch (e) {
            this.client?.end()
            this.client = undefined
            this.stopProxyProcess()
            this.setState('disconnected')
            throw e
        } finally {
            // ssh2 has parsed the key by now (or the attempt is over): drop our copy of the file
            this.wipeKeyMaterial()
        }
    }

    /** Jump host channel or ProxyCommand pipe; undefined for a direct TCP connection. */
    private async openTransport (username: string, signal: AbortSignal): Promise<Duplex | undefined> {
        const p = this.profile
        if (this.via) {
            const via = this.via
            // The hop logs its own lines; only show them in our terminals
            const sub = via.onMessage(m => this.message(`[${via.profile.name}] ${m}`, false))
            try {
                await via.connect(signal, { quiet: this.quiet })
            } finally {
                sub.dispose()
            }
            const target = `${p.host}:${p.port}`
            this.message(t('Connecting to {1} through jump host {0}…', via.profile.name, target))
            try {
                // The hop's sshd connects to the target itself; if packets are dropped it may never answer,
                // so bound the wait by the profile's connection timeout (and let Ctrl+C cancel it).
                return await withTimeout(via.forwardOut(p.host, p.port), p.readyTimeout, signal, ch => ch.close())
            } catch (e) {
                if (isCancelled(e)) {
                    throw e
                }
                throw new Error(jumpFailureMessage(e, via.profile.name, p), { cause: e })
            }
        }
        if (p.proxyCommand) {
            // SEC-36: split first, then replace %h %p %r inside each argument
            const argv = proxyCommandArgv(p.proxyCommand, { host: p.host, port: p.port, user: username })
            const command = formatArgv(argv)
            if (this.holdPrompt()) {
                throw new NeedsUserError(p.name)
            }
            if (!await this.deps.ui.confirmProxyCommand(p, command)) {
                throw new CancelledError(t('ProxyCommand cancelled'))
            }
            // SEC-31: the log (and Copy Diagnostics) never gets a password given on the command line
            this.message(`ProxyCommand: ${redactSecrets(command)}`)
            this.proxyProcess = await spawnProxyCommand(argv, line => this.message(`[proxy] ${line}`))
            return this.proxyProcess.stream
        }
        if (p.proxy) {
            this.message(t('Through {0} proxy {1}:{2}', p.proxy.type.toUpperCase(), p.proxy.host, p.proxy.port))
            try {
                return await withTimeout(connectViaProxy(p.proxy, p.host, p.port, signal), p.readyTimeout, signal, s => s.destroy())
            } catch (e) {
                if (e instanceof TimeoutError) {
                    throw new Error(t('Proxy {0}:{1} has not responded for {2} seconds', p.proxy.host, p.proxy.port, Math.round(p.readyTimeout / 1000)), { cause: e })
                }
                throw e
            }
        }
        return undefined
    }

    private stopProxyProcess (): void {
        const proc = this.proxyProcess
        this.proxyProcess = undefined
        if (proc) {
            proc.stream.destroy()
            proc.child.kill()
        }
    }

    private openClient (username: string, signal: AbortSignal, sock?: Duplex): Promise<void> {
        const p = this.profile
        const client = new Client()
        this.client = client
        this.hostKeyRejected = undefined
        this.authError = undefined

        return new Promise<void>((resolve, reject) => {
            let settled = false
            // Instead of ssh2's readyTimeout, which also counts the time the user takes to answer
            const timer = new LoginTimer(p.readyTimeout, () => {
                client.emit('error', Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' }))
                client.destroy()
            })
            this.loginTimer = timer
            const stopTimer = (): void => {
                timer.stop()
                if (this.loginTimer === timer) {
                    this.loginTimer = undefined
                }
            }
            const fail = (e: Error) => {
                stopTimer()
                if (!settled) {
                    settled = true
                    reject(e)
                }
            }

            if (signal) {
                if (signal.aborted) {
                    fail(new CancelledError())
                    return
                }
                signal.addEventListener('abort', () => {
                    fail(new CancelledError(t('Connection cancelled')))
                    client.end()
                }, { once: true })
            }

            client.on('banner', (banner: string) => {
                if (!p.skipBanner) {
                    this.message(banner.replace(/\r?\n$/, ''))
                }
            })

            client.on('ready', () => {
                stopTimer()
                settled = true
                const a = this.attemptAuth
                this._authInfo = a?.method === 'agent' ? { ...a, publicKey: this.agentSigned } : a
                this.message(t('Authenticated ({0})', username))
                void this.settlePendingSecrets()
                resolve()
            })

            client.on('error', (err: Error & { level?: string }) => {
                if (settled) {
                    this.deps.logger.error(`connection error: ${err.message}`)
                    return
                }
                if (this.hostKeyRejected) {
                    fail(new Error(this.hostKeyRejected))
                } else if (this.authError) {
                    fail(this.authError)
                } else if (err.level === 'client-authentication') {
                    if (this.triedSavedPassword) {
                        // DATA-20, SEC-34: a stored password that no longer works is forgotten, but only
                        // when the user agrees (the failure may be a later factor, PAM or a locked account)
                        void this.offerToForgetPassword(p, username)
                    }
                    // `level` stays on the error so callers can tell the kind apart from the translated text
                    fail(Object.assign(new Error(t('Authentication failed (all available authentication methods were tried)')), { level: err.level }))
                } else if (err.level === 'client-timeout') {
                    fail(Object.assign(new Error(t('Connection timed out ({0} seconds)', p.readyTimeout / 1000)), { level: err.level }))
                } else {
                    fail(err)
                }
            })

            client.on('x11', (_info: unknown, accept: () => ClientChannel, reject: () => void) => this.handleX11(accept, reject))
            ;(client as unknown as NodeJS.EventEmitter).on('handshake', (n: { kex: string, srvHostKey: string, cs: { cipher: string, mac: string } }) => {
                this.deps.logger.debug(`negotiated kex=${n.kex} hostKey=${n.srvHostKey} cipher=${n.cs.cipher} mac=${n.cs.mac || '(aead)'}`)
            })
            client.on('tcp connection', (info: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void) => {
                this.tcpConnectionEmitter.fire({ info, accept, reject })
            })

            client.on('close', () => {
                fail(new Error(t('The server closed the connection')))
                if (this.client === client) {
                    this.client = undefined
                    this.sftpPromise = undefined
                    this.stopProxyProcess()
                    this.forwards.stopAll()
                    if (this._state === 'connected') {
                        this.message(t('Connection closed'))
                    }
                    this.setState('disconnected')
                }
            })

            this.message(t('Connecting to {0}…', describeProfile({ ...p, user: username })))
            const algo = resolveAlgorithms(p.algorithms)
            // SEC-20: like OpenSSH, ask for the key types already stored first, so a server that has
            // one shows that key (a man in the middle can't avoid the check by offering another type)
            const prefer = algo.algorithms.serverHostKey ? undefined : preferredHostKeyAlgorithms(this.storedHostKeyTypes, defaultServerHostKeyAlgorithms(), supportedAlgorithms('serverHostKey'))
            if (prefer) {
                algo.algorithms.serverHostKey = prefer
            }
            if (algo.unsupported.length) {
                this.message(`${WARN} ${t('Algorithms not supported and ignored: {0}', algo.unsupported.join(', '))}`)
            }
            client.connect({
                ...(Object.keys(algo.algorithms).length ? { algorithms: algo.algorithms as Record<string, unknown> } : {}),
                host: p.host,
                port: p.port,
                sock,
                username,
                // LoginTimer above
                readyTimeout: 0,
                keepaliveInterval: p.keepaliveInterval,
                keepaliveCountMax: p.keepaliveCountMax,
                ...this.identConfig(),
                // CONN-34: only when the host asks for it; ssh2 rejects agent channels we did not request (SEC-10)
                ...this.agentForwardConfig(),
                hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
                    this.verifyHostKey(key).then(verify, (e: unknown) => {
                        this.hostKeyRejected = t('Host key verification failed: {0}', errorMessage(e))
                        verify(false)
                    })
                },
                authHandler: (methodsLeft: string[] | null, partialSuccess: boolean | null, next: (auth: unknown) => void) => {
                    // Must not return a Promise: ssh2 treats any non-undefined return value as the next method.
                    this.nextAuth(username, methodsLeft, !!partialSuccess).then(next, (e: unknown) => {
                        this.authError = e instanceof Error ? e : new Error(String(e))
                        next(false)
                    })
                },
            } as Parameters<Client['connect']>[0])
        })
    }

    /**
     * After login: save secrets the user chose to remember; for the rest, ask once
     * (non-blocking notification) whether to save them.
     */
    private async settlePendingSecrets (): Promise<void> {
        const pending = this.pendingSecrets
        this.pendingSecrets = []
        this.lastTypedPassword = undefined
        for (const s of pending) {
            try {
                if (s.remember) {
                    await this.deps.secrets.set(s.offer.secretKey, s.value)
                    this.message(s.offer.kind === 'password' ? t('Password saved in the OS keychain') : t('Key passphrase saved in the OS keychain'))
                } else if (await this.deps.ui.offerToSave(this.profile, s.offer)) {
                    await this.deps.secrets.set(s.offer.secretKey, s.value)
                    this.deps.logger.info(`${s.offer.kind} saved for ${s.offer.label}`)
                }
            } catch (e) {
                this.deps.logger.error(`could not save ${s.offer.kind}: ${errorMessage(e)}`)
            }
        }
    }

    /** SEC-34: asks before deleting a saved password that did not log in */
    private async offerToForgetPassword (p: HostProfile, username: string): Promise<void> {
        if (this.quiet) {
            // Nobody to ask: keep it, the user decides when they connect
            return
        }
        try {
            const sharedBy = p.authProfilePassword && p.authProfileName ? p.authProfileName : undefined
            const label = describeProfile({ ...p, user: username })
            if (await this.deps.ui.confirmForgetPassword?.(p, { label, ...(sharedBy ? { sharedBy } : {}) })) {
                await this.deps.secrets.delete(hostPasswordKey(p, username))
            }
        } catch (e) {
            this.deps.logger.warn(`could not forget the saved password: ${errorMessage(e)}`)
        }
    }

    // ---- host key ------------------------------------------------------------------------

    private async verifyHostKey (blob: Buffer): Promise<boolean> {
        const p = this.profile
        const info = describeHostKey(blob)
        this.message(t('Host key: {0} {1}', info.type, info.fingerprint))
        if (!this.deps.verifyHostKeys()) {
            this.deps.logger.warn('host key verification is disabled (dari.verifyHostKeys = false)')
            // SEC-42: also where the user is looking (the terminal), not only in the log
            this.message(`${WARN} ${t('Host key not checked (dari.verifyHostKeys is off): a man in the middle would not be noticed, and a saved password would go to it')}`, false)
            return true
        }
        const status = await this.deps.knownHosts.check(p.host, p.port, info.type, info.base64)
        if (status === 'known') {
            return true
        }
        if (this.holdPrompt()) {
            // Not trusted without the user (and never sent anything to the server)
            return false
        }
        const decision = await this.askUser(() => this.deps.ui.confirmHostKey(p, {
            status,
            keyType: info.type,
            fingerprint: info.fingerprint,
            knownHostsPath: this.deps.knownHosts.filePath,
            ...(status === 'unknown' && this.storedHostKeyTypes.length ? { otherKeyTypes: this.storedHostKeyTypes.filter(type => type !== info.type) } : {}),
        }))
        if (status !== 'unknown') {
            // A changed or revoked key is never accepted from here, whatever the UI returned (CONN-13)
            this.hostKeyRejected = status === 'changed'
                ? t('The host key does not match the key saved in known_hosts. The connection was rejected.')
                : t('The host key has been revoked. The connection was rejected.')
            return false
        }
        if (decision === 'reject') {
            this.hostKeyRejected = t('Connection cancelled because the host key was not trusted')
            return false
        }
        if (decision === 'trust') {
            const where = await this.deps.knownHosts.add(p.host, p.port, info.type, info.base64)
            this.message(where === 'file'
                ? t('Host key saved to {0}', this.deps.knownHosts.filePath)
                : `${WARN} ${t('Cannot write to the known_hosts file; the host key was saved in the extension storage instead')}`)
        }
        return true
    }

    /**
     * Host key manager "re-check": reaches the server the way connect() does (jump hosts, proxies)
     * and returns the host key it presents, without trusting it or logging in. `preferAlgorithms`
     * (server host key algorithms) lets the caller ask for the key type that is stored.
     */
    async probeHostKey (preferAlgorithms?: string[]): Promise<HostKeyInfo> {
        const p = this.profile
        const attempt = new AbortController()
        this.attemptAbort = attempt
        const username = resolveUsername(p.user, this.deps.env) || 'dari'
        let sock: Duplex | undefined
        try {
            sock = await this.openTransport(username, attempt.signal)
            const algo = resolveAlgorithms(p.algorithms).algorithms
            if (preferAlgorithms?.length && !algo.serverHostKey) {
                algo.serverHostKey = preferAlgorithms
            }
            return await new Promise<HostKeyInfo>((resolve, reject) => {
                const client = new Client()
                let key: HostKeyInfo | undefined
                let settled = false
                const finish = (e?: Error) => {
                    if (settled) {
                        return
                    }
                    settled = true
                    client.end()
                    if (key) {
                        resolve(key)
                    } else {
                        reject(e ?? new Error(t('The server closed the connection')))
                    }
                }
                attempt.signal.addEventListener('abort', () => finish(new CancelledError(t('Connection cancelled'))), { once: true })
                client.on('error', (err: Error & { level?: string }) => finish(err.level === 'client-timeout'
                    ? new Error(t('Connection timed out ({0} seconds)', p.readyTimeout / 1000))
                    : err))
                client.on('close', () => finish())
                client.on('ready', () => finish())
                client.connect({
                    ...(Object.keys(algo).length ? { algorithms: algo as Record<string, unknown> } : {}),
                    host: p.host,
                    port: p.port,
                    sock,
                    username,
                    readyTimeout: p.readyTimeout,
                    ...this.identConfig(),
                    hostVerifier: (blob: Buffer, verify: (valid: boolean) => void) => {
                        key = describeHostKey(blob)
                        // Not trusted here: the connection stops before authentication
                        verify(false)
                        finish()
                    },
                } as Parameters<Client['connect']>[0])
            })
        } finally {
            sock?.destroy()
            this.stopProxyProcess()
            if (this.attemptAbort === attempt) {
                this.attemptAbort = undefined
            }
        }
    }

    // ---- authentication -----------------------------------------------------------------

    private detectAgent (): string | undefined {
        const configured = this.deps.agentPath?.()
        if (configured) {
            return configured
        }
        if (this.deps.platform === 'win32') {
            try {
                fs.statSync(WINDOWS_OPENSSH_AGENT_PIPE)
                return WINDOWS_OPENSSH_AGENT_PIPE
            } catch (e) {
                return (e as NodeJS.ErrnoException).code === 'EBUSY' ? WINDOWS_OPENSSH_AGENT_PIPE : undefined
            }
        }
        return this.deps.env.SSH_AUTH_SOCK?.trim() || undefined
    }

    private agentForwardConfig (): { agent?: string, agentForward?: boolean } {
        if (!this.profile.agentForward) {
            return {}
        }
        const agent = this.detectAgent()
        if (!agent) {
            this.message(`${WARN} ${t('Agent forwarding is enabled, but no running SSH agent was found, so the agent is not forwarded')}`)
            return {}
        }
        this.message(t('Using SSH agent forwarding'))
        return { agent, agentForward: true }
    }

    /** Builds the ordered method list — same order as Tabby's SSHSession.init(). */
    private async prepareAuth (username: string): Promise<void> {
        const p = this.profile
        const auth = p.auth
        const methods: AuthMethod[] = [{ type: 'none' }]

        if (auth === 'auto' || auth === 'agent') {
            const agent = this.detectAgent()
            if (agent) {
                methods.push({ type: 'agent', agent })
            } else if (auth === 'agent') {
                this.message(`${WARN} ${t('Agent authentication is selected, but no running SSH agent was found')}`)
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
        this.allowedMethods = []
        this.firstAuthCall = true
        this.pendingSecrets = []
        this.lastTypedPassword = undefined
        this.passwordPrompts = 0
        this.triedSavedPassword = false
    }

    private async nextAuth (username: string, methodsLeft: string[] | null, partialSuccess: boolean): Promise<Ssh2Auth | false> {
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
            const method = selectNextAuthMethod(this.remainingMethods, this.allowedMethods, sshAuthType)
            if (!method) {
                return false
            }
            this.remainingMethods = this.remainingMethods.filter(m => m !== method)
            const auth = await this.buildAuth(username, method)
            if (auth) {
                this.attemptAuth = authInfoOf(auth, method)
                return auth
            }
        }
    }

    /** Returns null to skip the method (missing key file, prompt cancelled…). */
    private async buildAuth (username: string, method: AuthMethod): Promise<Ssh2Auth | null> {
        const p = this.profile
        switch (method.type) {
            case 'none':
                return { type: 'none', username }

            case 'agent': {
                this.message(t('Trying the SSH agent'))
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
                return this.buildPublicKeyAuth(username, method.path)

            case 'saved-password':
                this.message(t('Using the saved password'))
                this.triedSavedPassword = true
                return { type: 'password', username, password: method.password }

            case 'prompt-password': {
                const retry: PasswordRetry = method.retry ?? (this.triedSavedPassword ? 'saved-failed' : undefined)
                if (this.holdPrompt()) {
                    // No password is sent: the method is skipped, the attempt ends as NeedsUserError
                    return null
                }
                this.passwordPrompts++
                const answer = await this.askUser(() => this.deps.ui.askPassword(p, username, retry))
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
                            this.message(t('Answering keyboard-interactive with the saved password'))
                            this.triedSavedPassword = true
                            finish(prompts.map(() => method.savedPassword!))
                            return
                        }
                        if (instructions) {
                            this.message(instructions)
                        }
                        if (this.holdPrompt()) {
                            // Stop before answering: blank answers would count as a failed login on the server
                            this.attemptAbort?.abort()
                            finish(prompts.map(() => ''))
                            return
                        }
                        this.askUser(() => this.deps.ui.askKeyboardInteractive(p, name, instructions, prompts)).then(
                            answers => finish(answers ?? prompts.map(() => '')),
                            () => finish(prompts.map(() => '')),
                        )
                    },
                }
            }
        }
    }

    private async buildPublicKeyAuth (username: string, keyPath: string): Promise<Ssh2Auth | null> {
        let contents: Buffer
        try {
            contents = await fsp.readFile(keyPath)
            this.keyMaterial.push(contents)
        } catch (e) {
            this.message(`${WARN} ${t('Cannot read private key: {0} ({1})', keyPath, errorMessage(e))}`)
            return null
        }

        let parsed = sshUtils.parseKey(contents)
        if (!(parsed instanceof Error)) {
            const key = Array.isArray(parsed) ? parsed[0] : parsed
            if (!key.isPrivateKey()) {
                this.message(`${WARN} ${t('{0} is a public key. Specify a private key file', keyPath)}`)
                return null
            }
            this.message(t('Trying private key: {0}', keyPath))
            return { type: 'publickey', username, key: contents }
        }
        if (!isEncryptedKeyError(parsed.message)) {
            this.message(`${ERR} ${t('Unrecognized private key format: {0} ({1})', keyPath, parsed.message)}`)
            return null
        }

        // Encrypted key: stored passphrase first, then ask (Tabby: loadPrivateKeyWithPassphraseMaybe)
        const secretKey = passphraseKey(contents)
        const stored = await this.deps.secrets.get(secretKey)
        if (stored !== undefined) {
            parsed = sshUtils.parseKey(contents, stored)
            if (!(parsed instanceof Error)) {
                this.message(t('Trying private key: {0} (saved passphrase)', keyPath))
                return { type: 'publickey', username, key: contents, passphrase: stored }
            }
            await this.deps.secrets.delete(secretKey)
        }

        let retry = false
        while (true) {
            if (this.holdPrompt()) {
                // Skip this key; other methods (agent, keys without a passphrase) may still log in
                return null
            }
            const answer = await this.askUser(() => this.deps.ui.askPassphrase(this.profile, keyPath, retry))
            if (!answer) {
                this.message(`${WARN} ${t('Passphrase entry cancelled; skipping {0}', keyPath)}`)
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
                this.message(t('Trying private key: {0}', keyPath))
                return { type: 'publickey', username, key: contents, passphrase: answer.value }
            }
            retry = true
        }
    }

    // ---- channels ------------------------------------------------------------------------

    private requireClient (): Client {
        if (!this.client || this._state !== 'connected') {
            throw new Error(t('Not connected'))
        }
        return this.client
    }

    /** DARI-03: the SSH version string of this client (ssh2 `ident`), when it names itself */
    private identConfig (): { ident?: string } {
        const id = this.deps.clientId?.()
        return id ? { ident: id.ident } : {}
    }

    /**
     * DARI-03: variables for a shell or exec channel. ssh2 sends them without asking for a reply,
     * so a server that refuses one (OpenSSH without AcceptEnv) cannot make the channel fail.
     */
    private channelEnv (): { env?: Record<string, string> } {
        const id = this.deps.clientId?.()
        return id ? { env: { ...id.env } } : {}
    }

    async openShell (opts: { term: string, cols: number, rows: number }): Promise<ClientChannel> {
        const client = this.requireClient()
        const window = { term: opts.term, cols: opts.cols, rows: opts.rows, width: 0, height: 0 }
        const env = this.channelEnv()
        const shell = (options: Record<string, unknown>): Promise<ClientChannel> => new Promise((resolve, reject) => {
            client.shell(window, { ...env, ...options }, (err, channel) => (err ? reject(err) : resolve(channel)))
        })
        const x11 = this.profile.x11 ? await this.prepareX11() : undefined
        if (x11) {
            try {
                return await shell({ x11: { single: false, screen: x11.display.screen, protocol: MIT_COOKIE, cookie: x11.fake } })
            } catch (e) {
                if (!/x11/i.test(errorMessage(e))) {
                    throw new Error(t('Cannot open a shell channel: {0}', errorMessage(e)), { cause: e })
                }
                this.message(`${WARN} ${t('The server refused X11 forwarding (sshd X11Forwarding is off, or xauth is not installed on the server). The terminal opens without it.')}`)
            }
        }
        try {
            return await shell({})
        } catch (e) {
            throw new Error(t('Cannot open a shell channel: {0}', errorMessage(e)), { cause: e })
        }
    }

    /** TERM-24: display and cookies for X11 forwarding; one fake cookie per connection */
    private async prepareX11 (): Promise<X11Session | undefined> {
        if (this.x11) {
            return this.x11
        }
        const text = this.deps.x11Display?.() || defaultDisplay(this.deps.env, this.deps.platform)
        const display = parseDisplay(text, this.deps.platform)
        if (!display) {
            this.message(`${WARN} ${t('X11: cannot understand the display "{0}" (use e.g. localhost:0.0 in dari.x11Display)', text)}`)
            return undefined
        }
        const real = await (this.deps.x11Cookie ?? readXauthCookie)(display.text).catch(() => undefined)
        this.x11 = { display, fake: fakeCookie(), real, reportedFailure: false }
        this.message(t('X11 forwarding to {0}', display.text))
        return this.x11
    }

    /** A remote X client connects: relay it to the local X server, swapping the fake cookie */
    private handleX11 (accept: () => ClientChannel, reject: () => void): void {
        const x = this.x11
        if (!x) {
            reject()
            return
        }
        const target = x.display.target
        this.deps.logger.debug(`X11 connection from the server → ${x.display.text}`)
        const sock = target.kind === 'tcp' ? netConnect(target.port, target.host) : netConnect(target.path)
        sock.once('error', e => {
            sock.destroy()
            reject()
            if (!x.reportedFailure) {
                x.reportedFailure = true
                this.deps.ui.showError(t('X11: cannot connect to the X server at {0} ({1}). Start an X server (VcXsrv, Xming, XQuartz) or set dari.x11Display.', x.display.text, e.message))
            }
        })
        sock.once('connect', () => {
            sock.removeAllListeners('error')
            const channel = accept()
            const rewriter = new X11SetupRewriter(x.fake, x.real)
            const onSetup = (chunk: Buffer): void => {
                const r = rewriter.feed(chunk)
                this.deps.logger.debug(`X11 setup ${r.kind} (${chunk.length} bytes)`)
                if (r.kind === 'more') {
                    return
                }
                channel.off('data', onSetup)
                if (r.kind === 'reject') {
                    this.deps.logger.warn(`X11 connection refused: ${r.reason}`)
                    channel.close()
                    sock.destroy()
                    return
                }
                sock.write(r.data)
                channel.pipe(sock)
            }
            channel.on('data', onSetup)
            sock.pipe(channel)
            const end = (): void => {
                sock.destroy()
                channel.close()
            }
            sock.on('error', end)
            sock.on('close', end)
            channel.on('close', () => sock.destroy())
        })
    }

    /**
     * Runs a command on the server (exec channel, no PTY) and collects its output.
     * stdout is cut at `maxBytes` (the channel is closed then); aborting `signal` closes the channel.
     * `stdin` is sent to the command (then end of input; commands that don't read it are unaffected).
     */
    exec (command: string, opts: { signal?: AbortSignal, maxBytes?: number, stdin?: Uint8Array } = {}): Promise<ExecResult> {
        const client = this.requireClient()
        const maxBytes = opts.maxBytes ?? 16 * 1024 * 1024
        return new Promise((resolve, reject) => {
            if (opts.signal?.aborted) {
                reject(new CancelledError())
                return
            }
            client.exec(command, this.channelEnv(), (err, channel) => {
                if (err) {
                    reject(new Error(t('Cannot run the command: {0}', err.message)))
                    return
                }
                channel.end(opts.stdin ? Buffer.from(opts.stdin) : undefined)
                const out: Buffer[] = []
                const errOut: Buffer[] = []
                let size = 0
                let truncated = false
                let code: number | null = null
                let settled = false
                const onAbort = (): void => {
                    if (!settled) {
                        settled = true
                        channel.close()
                        reject(new CancelledError(t('Command cancelled')))
                    }
                }
                opts.signal?.addEventListener('abort', onAbort, { once: true })
                channel.on('data', (chunk: Buffer) => {
                    if (truncated) {
                        return
                    }
                    if (size + chunk.length > maxBytes) {
                        out.push(chunk.subarray(0, maxBytes - size))
                        size = maxBytes
                        truncated = true
                        channel.close()
                        return
                    }
                    out.push(chunk)
                    size += chunk.length
                })
                channel.stderr.on('data', (chunk: Buffer) => {
                    if (errOut.reduce((n, b) => n + b.length, 0) < 64 * 1024) {
                        errOut.push(chunk)
                    }
                })
                channel.on('exit', (exitCode: number | null) => {
                    code = exitCode
                })
                channel.on('close', () => {
                    opts.signal?.removeEventListener('abort', onAbort)
                    if (settled) {
                        return
                    }
                    settled = true
                    resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(errOut).toString('utf8'), code, truncated })
                })
            })
        })
    }

    /**
     * Runs a command and hands back its channel to stream the output (e.g. `tail -F`). With `pty`, the
     * server hangs up the command when the channel is closed, so nothing keeps running there.
     */
    openExec (command: string, opts: { pty?: { cols: number, rows: number } } = {}): Promise<ClientChannel> {
        const client = this.requireClient()
        return new Promise((resolve, reject) => {
            const done = (err: Error | undefined, channel: ClientChannel): void => {
                if (err) {
                    reject(new Error(t('Cannot run the command: {0}', err.message)))
                } else {
                    resolve(channel)
                }
            }
            const env = this.channelEnv()
            if (opts.pty) {
                client.exec(command, { ...env, pty: { term: 'dumb', cols: opts.pty.cols, rows: opts.pty.rows } }, done)
            } else {
                client.exec(command, env, done)
            }
        })
    }

    /** One SFTP session per connection, opened lazily and shared. */
    sftp (): Promise<SFTPWrapper> {
        if (!this.sftpPromise) {
            const client = this.requireClient()
            const promise = new Promise<SFTPWrapper>((resolve, reject) => {
                client.sftp((err, sftp) => {
                    if (err) {
                        reject(new Error(t('Cannot open SFTP (the server may not have the SFTP subsystem): {0}', err.message)))
                        return
                    }
                    sftp.on('close', () => {
                        if (this.sftpPromise === promise) {
                            this.sftpPromise = undefined
                        }
                    })
                    resolve(sftp)
                })
            })
            promise.catch(() => {
                if (this.sftpPromise === promise) {
                    this.sftpPromise = undefined
                }
            })
            this.sftpPromise = promise
        }
        return this.sftpPromise
    }

    /** Opens a direct-tcpip channel from the server to host:port (jump hosts, local forwards). */
    forwardOut (dstHost: string, dstPort: number, srcHost = '127.0.0.1', srcPort = 0): Promise<ClientChannel> {
        const client = this.requireClient()
        return new Promise((resolve, reject) => {
            client.forwardOut(srcHost, srcPort, dstHost, dstPort, (err, channel) => (err ? reject(err) : resolve(channel)))
        })
    }

    /** Asks the server to listen on bindHost:bindPort (remote forward); resolves with the actual port. */
    forwardIn (bindHost: string, bindPort: number): Promise<number> {
        const client = this.requireClient()
        return new Promise((resolve, reject) => {
            client.forwardIn(bindHost, bindPort, (err, port) => (err ? reject(err) : resolve(port || bindPort)))
        })
    }

    unforwardIn (bindHost: string, bindPort: number): Promise<void> {
        const client = this.client
        if (!client) {
            return Promise.resolve()
        }
        return new Promise((resolve, reject) => {
            client.unforwardIn(bindHost, bindPort, err => (err ? reject(err) : resolve()))
        })
    }

    disconnect (): void {
        const client = this.client
        this.client = undefined
        this.x11 = undefined
        this.sftpPromise = undefined
        this.forwards.stopAll()
        this.stopProxyProcess()
        client?.end()
        // Also stops an attempt still in progress (e.g. waiting at a password prompt)
        this.attemptAbort?.abort()
        // Always end in 'disconnected' (even from 'idle') so the manager releases jump-host references
        this.setState('disconnected')
    }

    dispose (): void {
        this.disconnect()
        this.stateEmitter.dispose()
        this.messageEmitter.dispose()
        this.tcpConnectionEmitter.dispose()
    }
}
