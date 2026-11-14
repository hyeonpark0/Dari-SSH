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
import { Client, ClientChannel, SFTPWrapper, TcpConnectionDetails, utils as sshUtils } from 'ssh2'
import { Emitter, Event } from '../core/event'
import { Logger, stripAnsi } from '../core/log'
import { CancelledError, errorMessage, isCancelled, TimeoutError, withTimeout } from '../core/util'
import { describeProfile, expandPath, HostProfile, resolveUsername } from '../config/profile'
import { passphraseKey, passwordKey, SecretStore } from '../config/secrets'
import { selectNextAuthMethod, updateAuthPlanAfterFailure } from './authSelection'
import { describeHostKey } from './hostKey'
import { HostKeyStatus, KnownHostsStore } from './knownHosts'
import { expandProxyCommandTokens, parseProxyCommand, ProxyProcess, spawnProxyCommand } from './transport'
import { connectViaProxy } from './proxy'
import { ForwardManager } from '../forward/forwarder'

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

type AuthMethod =
    | { type: 'none' }
    | { type: 'agent', agent: string }
    | { type: 'publickey', path: string }
    | { type: 'saved-password', password: string }
    | { type: 'keyboard-interactive', savedPassword?: string }
    | { type: 'prompt-password', retry?: PasswordRetry }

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
    | { type: 'agent', username: string, agent: string }
    | { type: 'keyboard-interactive', username: string, prompt: (name: string, instructions: string, lang: string, prompts: KeyboardInteractivePrompt[], finish: (answers: string[]) => void) => void }

const WARN = '\x1b[30;43m ! \x1b[0m'
const ERR = '\x1b[30;41m X \x1b[0m'

/** Tabby's heuristic (KeyboardInteractivePrompt.isAPasswordPrompt) */
function isPasswordPrompt (p: KeyboardInteractivePrompt): boolean {
    return !p.echo && p.prompt.toLowerCase().includes('password')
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
    const head = `점프 호스트 ${hopName} 에서 ${target} 로 연결할 수 없습니다`
    const check = `점프 호스트에서 접속되는지 확인하세요: nc -vz ${p.host} ${p.port}`
    if (e instanceof TimeoutError) {
        return `${head}: ${Math.round(p.readyTimeout / 1000)}초 동안 응답이 없습니다.\n` +
            `점프 호스트에서 이 주소로 가는 연결이 방화벽 등에 막힌 것 같습니다. 주소는 점프 호스트 기준(보통 내부 IP)이어야 합니다. ${check}`
    }
    const reason = (e as { reason?: unknown })?.reason
    if (reason === OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED) {
        return `${head}: 점프 호스트가 포워딩을 거부했습니다.\n` +
            `점프 호스트 sshd 설정에서 AllowTcpForwarding 이 꺼져 있거나(AllowTcpForwarding no) 이 계정의 포워딩이 제한되어 있습니다.`
    }
    if (reason === OPEN_FAILURE.CONNECT_FAILED || /refused/i.test(errorMessage(e))) {
        return `${head}: ${errorMessage(e).replace(/^\(SSH\) Channel open failure: /, '')}.\n` +
            `점프 호스트에서 이 주소·포트에 열린 SSH 서버가 없습니다. 주소는 점프 호스트 기준(보통 내부 IP)이어야 합니다. ${check}`
    }
    return `${head}: ${errorMessage(e)}.\n${check}`
}

export function isEncryptedKeyError (message: string): boolean {
    return /passphrase|encrypted/i.test(message)
}

export class SshConnection {
    private client?: Client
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
    private authError?: Error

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
        this.forwards = new ForwardManager(this, deps.logger, message => deps.ui.showError(message))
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
     */
    connect (signal?: AbortSignal): Promise<void> {
        if (this._state === 'connected' && this.client) {
            return Promise.resolve()
        }
        if (!this.connectPromise) {
            const attempt = new AbortController()
            this.attemptAbort = attempt
            this.connectPromise = this.doConnect(attempt.signal).finally(() => {
                this.connectPromise = undefined
                this.attemptAbort = undefined
            })
        }
        const shared = this.connectPromise
        if (!signal) {
            return shared
        }
        return new Promise<void>((resolve, reject) => {
            const onAbort = () => {
                if (this.refCount <= 1) {
                    this.attemptAbort?.abort()
                }
                reject(new CancelledError('연결이 취소되었습니다'))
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

    private async doConnect (signal: AbortSignal): Promise<void> {
        const p = this.profile
        this.setState('connecting')
        try {
            for (const u of p.unsupported) {
                this.message(`${WARN} '${u}' 설정은 아직 지원하지 않아 무시합니다`)
            }

            let username = resolveUsername(p.user, this.deps.env)
            if (!username) {
                username = await this.deps.ui.askUsername(p)
                if (!username) {
                    throw new CancelledError('사용자 이름 입력이 취소되었습니다')
                }
            }
            if (signal.aborted) {
                throw new CancelledError('연결이 취소되었습니다')
            }
            this._username = username
            await this.prepareAuth(username)
            const sock = await this.openTransport(username, signal)
            await this.openClient(username, signal, sock)
            this.setState('connected')
            void this.forwards.startProfileForwards()
        } catch (e) {
            this.client?.end()
            this.client = undefined
            this.stopProxyProcess()
            this.setState('disconnected')
            throw e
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
                await via.connect(signal)
            } finally {
                sub.dispose()
            }
            const target = `${p.host}:${p.port}`
            this.message(`점프 호스트 ${via.profile.name} 에서 ${target} 로 연결 중…`)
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
            const command = expandProxyCommandTokens(p.proxyCommand, { host: p.host, port: p.port, user: username })
            const argv = parseProxyCommand(command)
            if (!await this.deps.ui.confirmProxyCommand(p, command)) {
                throw new CancelledError('ProxyCommand 실행을 취소했습니다')
            }
            this.message(`ProxyCommand: ${command}`)
            this.proxyProcess = await spawnProxyCommand(argv, line => this.message(`[proxy] ${line}`))
            return this.proxyProcess.stream
        }
        if (p.proxy) {
            this.message(`${p.proxy.type.toUpperCase()} 프록시 ${p.proxy.host}:${p.proxy.port} 경유`)
            try {
                return await withTimeout(connectViaProxy(p.proxy, p.host, p.port, signal), p.readyTimeout, signal, s => s.destroy())
            } catch (e) {
                if (e instanceof TimeoutError) {
                    throw new Error(`프록시 ${p.proxy.host}:${p.proxy.port} 가 ${Math.round(p.readyTimeout / 1000)}초 동안 응답하지 않습니다`, { cause: e })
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
            const fail = (e: Error) => {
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
                    fail(new CancelledError('연결이 취소되었습니다'))
                    client.end()
                }, { once: true })
            }

            client.on('banner', (banner: string) => {
                if (!p.skipBanner) {
                    this.message(banner.replace(/\r?\n$/, ''))
                }
            })

            client.on('ready', () => {
                settled = true
                this.message(`인증 성공 (${username})`)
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
                        // Same as Tabby: a stored password that no longer works is forgotten (DATA-20)
                        void this.deps.secrets.delete(passwordKey(username, p.host, p.port))
                    }
                    fail(new Error('인증에 실패했습니다 (사용 가능한 인증 방법을 모두 시도했습니다)'))
                } else if (err.level === 'client-timeout') {
                    fail(new Error(`연결 시간이 초과되었습니다 (${p.readyTimeout / 1000}초)`))
                } else {
                    fail(err)
                }
            })

            client.on('tcp connection', (info: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void) => {
                this.tcpConnectionEmitter.fire({ info, accept, reject })
            })

            client.on('close', () => {
                fail(new Error('서버가 연결을 닫았습니다'))
                if (this.client === client) {
                    this.client = undefined
                    this.sftpPromise = undefined
                    this.stopProxyProcess()
                    this.forwards.stopAll()
                    if (this._state === 'connected') {
                        this.message('연결이 종료되었습니다')
                    }
                    this.setState('disconnected')
                }
            })

            this.message(`${describeProfile({ ...p, user: username })} 에 연결 중…`)
            client.connect({
                host: p.host,
                port: p.port,
                sock,
                username,
                readyTimeout: p.readyTimeout,
                keepaliveInterval: p.keepaliveInterval,
                keepaliveCountMax: p.keepaliveCountMax,
                // CONN-34: only when the host asks for it; ssh2 rejects agent channels we did not request (SEC-10)
                ...this.agentForwardConfig(),
                hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
                    this.verifyHostKey(key).then(verify, (e: unknown) => {
                        this.hostKeyRejected = `호스트 키 확인 실패: ${errorMessage(e)}`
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
                    this.message(s.offer.kind === 'password' ? '비밀번호를 OS 키체인에 저장했습니다' : '키 암호를 OS 키체인에 저장했습니다')
                } else if (await this.deps.ui.offerToSave(this.profile, s.offer)) {
                    await this.deps.secrets.set(s.offer.secretKey, s.value)
                    this.deps.logger.info(`${s.offer.kind} saved for ${s.offer.label}`)
                }
            } catch (e) {
                this.deps.logger.error(`could not save ${s.offer.kind}: ${errorMessage(e)}`)
            }
        }
    }

    // ---- host key ------------------------------------------------------------------------

    private async verifyHostKey (blob: Buffer): Promise<boolean> {
        const p = this.profile
        const info = describeHostKey(blob)
        this.message(`호스트 키: ${info.type} ${info.fingerprint}`)
        if (!this.deps.verifyHostKeys()) {
            this.deps.logger.warn('host key verification is disabled (dari.verifyHostKeys = false)')
            return true
        }
        const status = await this.deps.knownHosts.check(p.host, p.port, info.type, info.base64)
        if (status === 'known') {
            return true
        }
        const decision = await this.deps.ui.confirmHostKey(p, {
            status,
            keyType: info.type,
            fingerprint: info.fingerprint,
            knownHostsPath: this.deps.knownHosts.filePath,
        })
        if (status !== 'unknown') {
            // A changed or revoked key is never accepted from here, whatever the UI returned (CONN-13)
            this.hostKeyRejected = status === 'changed'
                ? '호스트 키가 known_hosts에 저장된 키와 다릅니다. 연결을 거부했습니다.'
                : '폐기(revoked)된 호스트 키입니다. 연결을 거부했습니다.'
            return false
        }
        if (decision === 'reject') {
            this.hostKeyRejected = '호스트 키를 신뢰하지 않아 연결을 취소했습니다'
            return false
        }
        if (decision === 'trust') {
            const where = await this.deps.knownHosts.add(p.host, p.port, info.type, info.base64)
            this.message(where === 'file'
                ? `호스트 키를 ${this.deps.knownHosts.filePath}에 저장했습니다`
                : `${WARN} known_hosts 파일에 쓸 수 없어 확장 저장소에 호스트 키를 저장했습니다`)
        }
        return true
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
            this.message(`${WARN} 에이전트 포워딩을 켰지만 실행 중인 SSH 에이전트를 찾지 못해 포워딩하지 않습니다`)
            return {}
        }
        this.message('SSH 에이전트 포워딩 사용')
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
                this.message(`${WARN} 에이전트 인증을 선택했지만 실행 중인 SSH 에이전트를 찾지 못했습니다`)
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

        const stored = await this.deps.secrets.get(passwordKey(username, p.host, p.port))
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
                (t): AuthMethod | null => (t === 'keyboard-interactive' ? { type: 'keyboard-interactive' } : null),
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

            case 'agent':
                this.message('SSH 에이전트로 인증 시도')
                return { type: 'agent', username, agent: method.agent }

            case 'publickey':
                return this.buildPublicKeyAuth(username, method.path)

            case 'saved-password':
                this.message('저장된 비밀번호 사용')
                this.triedSavedPassword = true
                return { type: 'password', username, password: method.password }

            case 'prompt-password': {
                const retry: PasswordRetry = method.retry ?? (this.triedSavedPassword ? 'saved-failed' : undefined)
                this.passwordPrompts++
                const answer = await this.deps.ui.askPassword(p, username, retry)
                if (!answer) {
                    return null
                }
                const typed = {
                    offer: { kind: 'password' as const, secretKey: passwordKey(username, p.host, p.port), label: describeProfile({ ...p, user: username }) },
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
                            this.message('저장된 비밀번호로 keyboard-interactive 응답')
                            this.triedSavedPassword = true
                            finish(prompts.map(() => method.savedPassword!))
                            return
                        }
                        if (instructions) {
                            this.message(instructions)
                        }
                        this.deps.ui.askKeyboardInteractive(p, name, instructions, prompts).then(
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
        } catch (e) {
            this.message(`${WARN} 개인 키를 읽을 수 없습니다: ${keyPath} (${errorMessage(e)})`)
            return null
        }

        let parsed = sshUtils.parseKey(contents)
        if (!(parsed instanceof Error)) {
            const key = Array.isArray(parsed) ? parsed[0] : parsed
            if (!key.isPrivateKey()) {
                this.message(`${WARN} ${keyPath} 는 공개 키입니다. 개인 키 파일을 지정하세요`)
                return null
            }
            this.message(`개인 키로 인증 시도: ${keyPath}`)
            return { type: 'publickey', username, key: contents }
        }
        if (!isEncryptedKeyError(parsed.message)) {
            this.message(`${ERR} 개인 키 형식을 읽을 수 없습니다: ${keyPath} (${parsed.message})`)
            return null
        }

        // Encrypted key: stored passphrase first, then ask (Tabby: loadPrivateKeyWithPassphraseMaybe)
        const secretKey = passphraseKey(contents)
        const stored = await this.deps.secrets.get(secretKey)
        if (stored !== undefined) {
            parsed = sshUtils.parseKey(contents, stored)
            if (!(parsed instanceof Error)) {
                this.message(`개인 키로 인증 시도: ${keyPath} (저장된 암호)`)
                return { type: 'publickey', username, key: contents, passphrase: stored }
            }
            await this.deps.secrets.delete(secretKey)
        }

        let retry = false
        while (true) {
            const answer = await this.deps.ui.askPassphrase(this.profile, keyPath, retry)
            if (!answer) {
                this.message(`${WARN} 키 암호 입력을 취소해 ${keyPath} 를 건너뜁니다`)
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
                this.message(`개인 키로 인증 시도: ${keyPath}`)
                return { type: 'publickey', username, key: contents, passphrase: answer.value }
            }
            retry = true
        }
    }

    // ---- channels ------------------------------------------------------------------------

    private requireClient (): Client {
        if (!this.client || this._state !== 'connected') {
            throw new Error('연결되어 있지 않습니다')
        }
        return this.client
    }

    openShell (opts: { term: string, cols: number, rows: number }): Promise<ClientChannel> {
        const client = this.requireClient()
        return new Promise((resolve, reject) => {
            client.shell({ term: opts.term, cols: opts.cols, rows: opts.rows, width: 0, height: 0 }, (err, channel) => {
                if (err) {
                    reject(new Error(`셸 채널을 열 수 없습니다: ${err.message}`))
                } else {
                    resolve(channel)
                }
            })
        })
    }

    /**
     * Runs a command on the server (exec channel, no PTY) and collects its output.
     * stdout is cut at `maxBytes` (the channel is closed then); aborting `signal` closes the channel.
     */
    exec (command: string, opts: { signal?: AbortSignal, maxBytes?: number } = {}): Promise<ExecResult> {
        const client = this.requireClient()
        const maxBytes = opts.maxBytes ?? 16 * 1024 * 1024
        return new Promise((resolve, reject) => {
            if (opts.signal?.aborted) {
                reject(new CancelledError())
                return
            }
            client.exec(command, (err, channel) => {
                if (err) {
                    reject(new Error(`명령을 실행할 수 없습니다: ${err.message}`))
                    return
                }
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
                        reject(new CancelledError('명령 실행을 취소했습니다'))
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

    /** One SFTP session per connection, opened lazily and shared. */
    sftp (): Promise<SFTPWrapper> {
        if (!this.sftpPromise) {
            const client = this.requireClient()
            const promise = new Promise<SFTPWrapper>((resolve, reject) => {
                client.sftp((err, sftp) => {
                    if (err) {
                        reject(new Error(`SFTP를 열 수 없습니다 (서버에 SFTP 서브시스템이 없을 수 있습니다): ${err.message}`))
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
