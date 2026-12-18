/**
 * Host profile model. Field names and defaults follow Tabby's SSHProfileOptions
 * (tabby-ssh/src/api/interfaces.ts, tabby-ssh/src/profiles.ts) where they map 1:1.
 */
import { ForwardSpec, parseForwardSetting } from '../forward/spec'
import { t } from '../core/l10n'
import { isPlainHostName } from './quickConnect'
import { LoginScript, parseLoginScripts } from '../terminal/loginScripts'
import { parseProxySetting, ProxySpec } from '../ssh/proxy'
import { AlgorithmSettings, parseAlgorithmSetting } from '../ssh/algorithms'

export type AuthMode = 'auto' | 'password' | 'publicKey' | 'agent' | 'keyboardInteractive'

export const AUTH_MODES: readonly AuthMode[] = ['auto', 'password', 'publicKey', 'agent', 'keyboardInteractive']

export type ProfileSource = 'settings' | 'sshConfig' | 'quick'

/**
 * How the host is reached. `ssh` (default) is everything; the FTP kinds only have files (opened in
 * the Explorer like SFTP): `ftps` = explicit TLS (AUTH TLS, port 21), `ftps-implicit` = TLS from
 * the start (port 990), `ftp` = unencrypted.
 */
export type HostProtocol = 'ssh' | 'ftp' | 'ftps' | 'ftps-implicit'
export const HOST_PROTOCOLS: readonly HostProtocol[] = ['ssh', 'ftps', 'ftps-implicit', 'ftp']

/** Port used when a host sets none */
export function defaultPort (protocol: HostProtocol): number {
    return protocol === 'ssh' ? 22 : protocol === 'ftps-implicit' ? 990 : 21
}

/** An FTP / FTPS host: files only, no terminals, forwards or server tools */
export function isFtpHost (p: { protocol?: HostProtocol }): boolean {
    return !!p.protocol && p.protocol !== 'ssh'
}

export type BackspaceMode = 'backspace' | 'ctrl-h' | 'ctrl-?' | 'delete'
export const BACKSPACE_MODES: readonly BackspaceMode[] = ['backspace', 'ctrl-h', 'ctrl-?', 'delete']

/**
 * What a terminal does when the connection ends without the user typing exit (TERM-10, Tabby behaviorOnSessionEnd):
 *   auto      — keep the tab with "[Enter] Reconnect" (default)
 *   keep      — same as auto
 *   close     — close the tab
 *   reconnect — reconnect automatically a few times, then fall back to auto
 */
export type SessionEndMode = 'auto' | 'keep' | 'close' | 'reconnect'
export const SESSION_END_MODES: readonly SessionEndMode[] = ['auto', 'keep', 'close', 'reconnect']

export interface HostProfile {
    id: string
    name: string
    /** Undefined = ssh */
    protocol?: HostProtocol
    /** Slash separated group path, e.g. "Prod/Web" */
    group?: string
    host: string
    port: number
    /** Empty = ask every time. `$NAME` = read from the environment variable NAME. */
    user?: string
    auth: AuthMode
    privateKeys: string[]
    keepaliveInterval: number
    keepaliveCountMax: number
    readyTimeout: number
    term: string
    /** Initial directory for terminals and default for "Open Remote Folder" */
    remotePath?: string
    skipBanner: boolean
    reuseConnection: boolean
    /** codicon id */
    icon?: string
    /** ThemeColor id, e.g. terminal.ansiGreen */
    color?: string
    /**
     * Jump hosts, first hop first (OpenSSH ProxyJump order). Each entry is a host id, a host name,
     * or a `user@host:port` string.
     */
    jumpHosts: string[]
    /** Command whose stdin/stdout replaces the TCP connection; %h %p %r are replaced */
    proxyCommand?: string
    /** SOCKS5 / HTTP CONNECT proxy to reach the server through (CONN-05/06) */
    proxy?: ProxySpec
    /** CONN-09: algorithm lists in OpenSSH syntax (+append, -remove, ^first) */
    algorithms?: AlgorithmSettings
    /** Forward the local SSH agent to the server (CONN-34) */
    agentForward: boolean
    /** DATA-28: id of the authentication profile that fills in the login fields this host leaves unset */
    authProfile?: string
    /** Name of that profile; undefined when the id points to no profile (the connection refuses then) */
    authProfileName?: string
    /** The host takes its user from the profile, so the password saved for the profile is used */
    authProfilePassword?: boolean
    onSessionEnd: SessionEndMode
    forwards: ForwardSpec[]
    loginScripts: LoginScript[]
    backspace: BackspaceMode
    /** Let the remote shell set the terminal tab title (OSC 0/2). Off by default like Tabby's SSH profiles. */
    dynamicTitle: boolean
    /** TERM-15: start new terminals in the last directory the shell reported (OSC 7) */
    rememberCwd: boolean
    /** TERM-24: forward X11 to the local X server */
    x11: boolean
    source: ProfileSource
    /** Settings that were found but are not implemented yet; shown as a warning on connect. */
    unsupported: string[]
}

export const PROFILE_DEFAULTS = {
    port: 22,
    auth: 'auto' as AuthMode,
    privateKeys: [] as string[],
    keepaliveInterval: 5000,
    keepaliveCountMax: 10,
    readyTimeout: 20000,
    term: 'xterm-256color',
    skipBanner: false,
    reuseConnection: true,
    jumpHosts: [] as string[],
    forwards: [] as ForwardSpec[],
    loginScripts: [] as LoginScript[],
    backspace: 'backspace' as BackspaceMode,
    dynamicTitle: false,
    rememberCwd: false,
    x11: false,
    agentForward: false,
    onSessionEnd: 'auto' as SessionEndMode,
}

/** Fields that exist in the settings schema but are not implemented in the MVP. */
/** Setting names that are recognised but not implemented yet (warned about on connect) */
const NOT_YET_SUPPORTED: readonly string[] = []

export interface NormalizeResult {
    profile?: HostProfile
    errors: string[]
    /** Plain text password found in settings (SEC-02); the caller migrates it to SecretStorage. */
    plaintextPassword?: string
}

function str (v: unknown): string | undefined {
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function num (v: unknown, fallback: number): number {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/**
 * One of `allowed` from `r[key]`. `undefined`, `null` and `''` mean unset and give `fallback`;
 * any other value not in `allowed` adds `invalid(value)` to `errors` and gives `fallback`.
 */
function pickEnum<T extends string> (r: Record<string, unknown>, key: string, allowed: readonly T[], fallback: T, errors: string[], invalid: (value: string) => string): T {
    const v = r[key]
    if (v === undefined || v === null || v === '') {
        return fallback
    }
    if (allowed.includes(v as T)) {
        return v as T
    }
    errors.push(invalid(String(v)))
    return fallback
}

/**
 * Applies a settings patch to a raw `dari.hosts` entry and returns the new entry: `undefined`,
 * `''` and `[]` remove the key, anything else replaces it. `raw` is not changed.
 */
export function applyHostPatch (raw: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const next: Record<string, unknown> = { ...raw }
    for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) {
            delete next[k]
        } else {
            next[k] = v
        }
    }
    return next
}

/** Validates and fills defaults for one raw entry of `dari.hosts`. */
export function normalizeProfile (raw: unknown, source: ProfileSource): NormalizeResult {
    const errors: string[] = []
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return { errors: [t('Entry is not an object')] }
    }
    const r = raw as Record<string, unknown>

    const host = str(r.host)
    if (!host) {
        errors.push(t('host is empty'))
    } else if (!isPlainHostName(host)) {
        // SEC-21
        errors.push(t('host has characters a host name cannot have (spaces, control characters, , * ? ! #): {0}', JSON.stringify(host)))
    }
    const protocol = pickEnum(r, 'protocol', HOST_PROTOCOLS, 'ssh', errors, v => t('Invalid protocol value: {0}', v))
    const port = num(r.port, defaultPort(protocol))
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        errors.push(t('Invalid port value: {0}', String(r.port)))
    }
    const id = str(r.id)
    if (!id) {
        errors.push(t('id is missing'))
    }
    const auth = pickEnum(r, 'auth', AUTH_MODES, PROFILE_DEFAULTS.auth, errors, v => t('Invalid auth value: {0}', v))
    const backspace = pickEnum(r, 'backspace', BACKSPACE_MODES, PROFILE_DEFAULTS.backspace, errors, v => t('Invalid backspace value: {0}', v))
    const onSessionEnd = pickEnum(r, 'onSessionEnd', SESSION_END_MODES, PROFILE_DEFAULTS.onSessionEnd, errors, v => t('Invalid onSessionEnd value: {0}', v))
    const proxy = parseProxySetting(r.proxy)
    if (typeof proxy === 'string') {
        errors.push(proxy)
    }
    const algorithms = parseAlgorithmSetting(r.algorithms)
    if (typeof algorithms === 'string') {
        errors.push(t('Invalid {0} value (lists of algorithm names)', algorithms))
    }
    const forwards: ForwardSpec[] = []
    if (Array.isArray(r.forwards)) {
        for (const f of r.forwards) {
            const parsed = parseForwardSetting(f)
            if (typeof parsed === 'string') {
                errors.push(parsed)
            } else {
                forwards.push(parsed)
            }
        }
    }
    if (errors.length) {
        return { errors }
    }

    const jumpHosts = (Array.isArray(r.jumpHost) ? r.jumpHost : [r.jumpHost])
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .flatMap(x => x.split(','))
        .map(x => x.trim())
        .filter(Boolean)

    const privateKeys = Array.isArray(r.privateKeys)
        ? r.privateKeys.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim())
        : []

    const unsupported = NOT_YET_SUPPORTED.filter(k => {
        const v = r[k]
        return v !== undefined && v !== null && v !== false && !(Array.isArray(v) && v.length === 0)
    })

    const user = str(r.user)
    const profile: HostProfile = {
        id: id!,
        name: str(r.name) ?? `${user ? user + '@' : ''}${host}${port !== defaultPort(protocol) ? ':' + port : ''}`,
        ...(protocol !== 'ssh' ? { protocol } : {}),
        group: str(r.group)?.replace(/^\/+|\/+$/g, ''),
        host: host!,
        port,
        user,
        auth,
        privateKeys,
        keepaliveInterval: num(r.keepaliveInterval, PROFILE_DEFAULTS.keepaliveInterval),
        keepaliveCountMax: num(r.keepaliveCountMax, PROFILE_DEFAULTS.keepaliveCountMax),
        readyTimeout: num(r.readyTimeout, PROFILE_DEFAULTS.readyTimeout),
        term: str(r.term) ?? PROFILE_DEFAULTS.term,
        remotePath: str(r.remotePath),
        skipBanner: r.skipBanner === true,
        reuseConnection: r.reuseConnection !== false,
        jumpHosts,
        proxyCommand: str(r.proxyCommand),
        proxy: typeof proxy === 'object' ? proxy : undefined,
        algorithms: typeof algorithms === 'string' ? undefined : algorithms,
        agentForward: r.agentForward === true,
        authProfile: str(r.authProfile),
        onSessionEnd,
        forwards,
        loginScripts: parseLoginScripts(r.loginScripts),
        backspace,
        dynamicTitle: r.dynamicTitle === true,
        rememberCwd: r.rememberCwd === true,
        x11: r.x11 === true,
        icon: str(r.icon),
        color: str(r.color),
        source,
        unsupported: [...unsupported],
    }
    return { profile, errors: [], plaintextPassword: typeof r.password === 'string' && r.password ? r.password : undefined }
}

/** `user@host:port` with the port omitted when it is the default; FTP hosts start with `ftp://` / `ftps://` */
export function describeProfile (p: Pick<HostProfile, 'user' | 'host' | 'port'> & { protocol?: HostProtocol }): string {
    const host = p.host.includes(':') ? `[${p.host}]` : p.host
    const protocol = p.protocol ?? 'ssh'
    const scheme = protocol === 'ssh' ? '' : protocol === 'ftp' ? 'ftp://' : 'ftps://'
    return `${scheme}${p.user ? p.user + '@' : ''}${host}${p.port !== defaultPort(protocol) ? ':' + p.port : ''}`
}

/**
 * Expands `~`, `%h` (host), `%r` (remote user) and `%%` in key paths,
 * like Tabby (ssh.ts init) and OpenSSH's IdentityFile tokens.
 */
export function expandPath (p: string, ctx: { home: string, host: string, user?: string }): string {
    let out = p.replace(/%([%hr])/g, (_m, token: string) => {
        if (token === 'h') {
            return ctx.host
        }
        if (token === 'r') {
            return ctx.user ?? ''
        }
        return '%'
    })
    if (out === '~') {
        out = ctx.home
    } else if (out.startsWith('~/') || out.startsWith('~\\')) {
        out = ctx.home + out.slice(1)
    }
    return out
}

/** `$NAME` user names are read from the environment (Tabby ssh.ts start()). */
export function resolveUsername (user: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
    if (!user) {
        return undefined
    }
    if (user.startsWith('$')) {
        return env[user.slice(1)] || undefined
    }
    return user
}

/** DATA-04: fields `dari.hostDefaults` may provide for every host in `dari.hosts`. */
export const HOST_DEFAULT_KEYS = [
    'user', 'port', 'auth', 'privateKeys', 'keepaliveInterval', 'keepaliveCountMax', 'readyTimeout', 'term',
    'skipBanner', 'reuseConnection', 'agentForward', 'onSessionEnd', 'backspace', 'dynamicTitle', 'rememberCwd', 'x11', 'algorithms', 'icon', 'color',
] as const

function isRecord (v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Fills fields a host entry doesn't set from `dari.hostDefaults`; the host's own values always win. */
export function applyHostDefaults (raw: unknown, defaults: unknown): unknown {
    if (!isRecord(raw) || !isRecord(defaults)) {
        return raw
    }
    const merged: Record<string, unknown> = { ...raw }
    for (const key of HOST_DEFAULT_KEYS) {
        if (merged[key] === undefined && defaults[key] !== undefined) {
            merged[key] = defaults[key]
        }
    }
    return merged
}

/**
 * Id for a new host: a slug of its name plus a short random suffix (`web-1-3fa2`), so `sftp://` URIs
 * and tab tooltips stay readable. Ids only need to be unique and URI-safe.
 */
export function newHostId (name: string, taken: (id: string) => boolean, random: () => string): string {
    const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'host'
    for (;;) {
        const id = `${slug}-${random().replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase()}`
        if (!taken(id)) {
            return id
        }
    }
}
