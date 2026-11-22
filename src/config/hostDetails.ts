/**
 * UI-41: the connection details shown next to the host list when a host is selected. Pure data
 * for the page: what is needed to log in (address, protocol, user, authentication) and nothing
 * secret. A saved password only goes to the page when its eye is clicked (SEC-14).
 */
import { t } from '../core/l10n'
import { AuthMode, defaultPort, HostProfile, HostProtocol, isFtpHost } from './profile'

/** What a host's authentication method tries (same order and rules as the connection) */
export interface AuthUses {
    agent: boolean
    keys: boolean
    password: boolean
}

export function authUses (auth: AuthMode, protocol?: HostProtocol): AuthUses {
    if (isFtpHost({ protocol })) {
        // FTP and FTPS log in with a user name and password only
        return { agent: false, keys: false, password: true }
    }
    return {
        agent: auth === 'auto' || auth === 'agent',
        keys: auth === 'auto' || auth === 'publicKey',
        // keyboard-interactive answers the server's password question with the saved password too
        password: auth === 'auto' || auth === 'password' || auth === 'keyboardInteractive',
    }
}

export function protocolLabel (protocol?: HostProtocol): string {
    switch (protocol) {
        case 'ftp': return t('FTP (unencrypted)')
        case 'ftps': return t('FTPS (explicit TLS)')
        case 'ftps-implicit': return t('FTPS (implicit TLS)')
        default: return 'SSH'
    }
}

/** `user@host` as typed in a terminal (IPv6 addresses in brackets) */
export function userAtHost (user: string | undefined, host: string): string {
    const h = host.includes(':') ? `[${host}]` : host
    return user ? `${user}@${h}` : h
}

/** A private key the host logs in with, as far as the page may know it */
export interface KeyStatus {
    path: string
    /** missing: no such file · unreadable: not a key or cannot be read */
    state: 'ok' | 'missing' | 'unreadable'
    encrypted: boolean
    /** A passphrase for this key is saved in the OS keychain (the value is never sent) */
    passphraseSaved: boolean
}

/** SEC-14: whether a password is saved and where, never the value */
export interface PasswordInfo {
    available: boolean
    saved: boolean
    note: string
}

/** A key line on the page: the path and what is known about it, never the contents */
export interface KeyRow {
    path: string
    note: string
    /** Missing or unreadable: the connection skips it */
    warn: boolean
}

export function keyNote (k: KeyStatus): KeyRow {
    switch (k.state) {
        case 'missing': return { path: k.path, note: t('The file does not exist'), warn: true }
        case 'unreadable': return { path: k.path, note: t('Not a private key file'), warn: true }
    }
    if (!k.encrypted) {
        return { path: k.path, note: t('No passphrase'), warn: false }
    }
    return { path: k.path, note: k.passphraseSaved ? t('Passphrase saved in the OS keychain') : t('Passphrase asked when connecting'), warn: false }
}

export interface HostDetailsRow {
    /** Stable id for tests and the page (copy buttons) */
    id: 'name' | 'address' | 'port' | 'protocol' | 'user' | 'group' | 'authProfile' | 'auth' | 'agent'
    label: string
    value: string
    /** Shown dimmed: a default or "asked when connecting" */
    muted?: boolean
    /** The page shows a copy button; the extension copies the value it knows */
    copy?: 'address' | 'user' | 'userAtHost'
}

export interface HostDetails {
    hostId: string
    name: string
    /** ~/.ssh/config hosts are read-only here and in the editor */
    source: 'settings' | 'sshConfig' | 'quick'
    rows: HostDetailsRow[]
    /** Undefined: the method does not use private keys */
    keys?: { list: KeyRow[], note: string }
    /** Undefined: the method does not use a password */
    password?: PasswordInfo
    /** The text copied for "user@host" */
    userAtHost: string
}

export interface HostDetailsInput {
    /** User name with environment variables expanded; undefined: asked when connecting */
    user?: string
    /** Authentication method label (without the codicon) and what it means */
    authLabel: string
    authDetail: string
    password?: PasswordInfo
    keys: KeyStatus[]
    /** No key paths are set, so the default key files are tried (those that exist) */
    defaultKeys: boolean
    /** The agent the connection would use (setting, Windows pipe or SSH_AUTH_SOCK), if any */
    agent?: string
}

export function buildHostDetails (p: HostProfile, input: HostDetailsInput): HostDetails {
    const uses = authUses(p.auth, p.protocol)
    const ftp = isFtpHost(p)
    const rows: HostDetailsRow[] = [
        { id: 'name', label: t('Name'), value: p.name },
        { id: 'address', label: t('Address'), value: p.host, copy: 'address' },
        { id: 'port', label: t('Port'), value: String(p.port), muted: p.port === defaultPort(p.protocol ?? 'ssh') },
        { id: 'protocol', label: t('Protocol'), value: protocolLabel(p.protocol) },
        input.user
            ? { id: 'user', label: t('User'), value: input.user, copy: 'user' }
            : { id: 'user', label: t('User'), value: t('(asked when connecting)'), muted: true },
        { id: 'group', label: t('Group'), value: p.group || t('(none)'), muted: !p.group },
    ]
    if (p.authProfile) {
        rows.push({ id: 'authProfile', label: t('Authentication profile'), value: p.authProfileName ?? t('{0} (not found)', p.authProfile) })
    }
    if (!ftp) {
        rows.push({ id: 'auth', label: t('Authentication method'), value: input.authLabel })
    }
    if (uses.agent) {
        rows.push(input.agent
            ? { id: 'agent', label: t('SSH agent'), value: input.agent }
            : { id: 'agent', label: t('SSH agent'), value: t('No running SSH agent found'), muted: true })
    }
    return {
        hostId: p.id,
        name: p.name,
        source: p.source,
        rows,
        keys: uses.keys
            ? {
                list: input.keys.map(keyNote),
                note: input.defaultKeys
                    ? input.keys.length ? t('No key files are set: these default keys are tried') : t('No key files are set and none of the default keys (~/.ssh/id_ed25519, id_ecdsa, id_rsa) exists')
                    : '',
            }
            : undefined,
        password: uses.password ? input.password : undefined,
        userAtHost: userAtHost(input.user, p.host),
    }
}

/**
 * The SSH agent a connection would use: the dari.agentPath setting, else the Windows OpenSSH agent
 * pipe when it exists, else SSH_AUTH_SOCK (same order as the connection's agent detection).
 */
export function detectAgent (configured: string | undefined, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, windowsPipe: () => string | undefined): string | undefined {
    if (configured) {
        return configured
    }
    if (platform === 'win32') {
        return windowsPipe()
    }
    return env.SSH_AUTH_SOCK?.trim() || undefined
}

/** What the page may ask. Anything else is ignored. */
export type DetailsMessage =
    | { type: 'ready' }
    | { type: 'revealPassword', hostId: string }
    | { type: 'copy', hostId: string, what: 'address' | 'user' | 'userAtHost' }
    | { type: 'edit', hostId: string }

/** Checks a message from the page: known type, a host id where one is needed, a known copy target */
export function parseDetailsMessage (msg: unknown): DetailsMessage | undefined {
    if (!msg || typeof msg !== 'object') {
        return undefined
    }
    const m = msg as Record<string, unknown>
    if (m.type === 'ready') {
        return { type: 'ready' }
    }
    if (typeof m.hostId !== 'string' || !m.hostId || m.hostId.length > 1000) {
        return undefined
    }
    switch (m.type) {
        case 'revealPassword':
        case 'edit':
            return { type: m.type, hostId: m.hostId }
        case 'copy':
            return m.what === 'address' || m.what === 'user' || m.what === 'userAtHost' ? { type: 'copy', hostId: m.hostId, what: m.what } : undefined
    }
    return undefined
}

/** Extensions can put views in the Secondary Side Bar from VS Code 1.106 (contribution point `secondarySidebar`) */
export const SECONDARY_SIDEBAR_VERSION = [1, 106] as const

export function supportsSecondarySidebar (version: string): boolean {
    const m = /^(\d+)\.(\d+)/.exec(version)
    if (!m) {
        return false
    }
    const [major, minor] = [Number(m[1]), Number(m[2])]
    return major > SECONDARY_SIDEBAR_VERSION[0] || (major === SECONDARY_SIDEBAR_VERSION[0] && minor >= SECONDARY_SIDEBAR_VERSION[1])
}
