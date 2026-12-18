/**
 * UI-20: the host editor (Webview) works on a flat form of strings and booleans. These functions
 * convert a `dari.hosts` settings entry to that form and back to a settings patch, with validation.
 * No `vscode` import (unit tested).
 *
 * Patch semantics follow ProfileStore.updateHost: `undefined` removes the key, so values equal to
 * the default are removed and settings.json stays short.
 */
import { t } from '../core/l10n'
import { parseForwardSetting } from '../forward/spec'
import { applyHostPatch, AUTH_MODES, BACKSPACE_MODES, defaultPort, HOST_PROTOCOLS, HostProtocol, normalizeProfile, PROFILE_DEFAULTS, SESSION_END_MODES } from './profile'
import { AlgorithmKind, supportedAlgorithms } from '../ssh/algorithms'

const ALGORITHM_FIELDS: ['algoKex' | 'algoCipher' | 'algoHostKey' | 'algoMac', AlgorithmKind][] = [
    ['algoKex', 'kex'], ['algoCipher', 'cipher'], ['algoHostKey', 'serverHostKey'], ['algoMac', 'hmac'],
]

function algorithmFields (raw: unknown): Pick<HostForm, 'algoKex' | 'algoCipher' | 'algoHostKey' | 'algoMac'> {
    const a = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
    const v = (k: string): string => (Array.isArray(a[k]) ? (a[k] as unknown[]).join(',') : typeof a[k] === 'string' ? a[k] as string : '')
    return { algoKex: v('kex'), algoCipher: v('cipher'), algoHostKey: v('serverHostKey'), algoMac: v('hmac') }
}

export interface ForwardRow {
    type: string
    host: string
    port: string
    targetAddress: string
    targetPort: string
    description: string
}

export interface LoginScriptRow {
    expect: string
    send: string
    optional: boolean
}

export interface HostForm {
    name: string
    group: string
    host: string
    /** CONN-35: ssh (default), ftps, ftps-implicit or ftp */
    protocol: string
    port: string
    user: string
    auth: string
    /** DATA-28: authentication profile id; empty = none */
    authProfile: string
    privateKeys: string
    remotePath: string
    jumpHost: string
    proxyCommand: string
    proxyType: string
    proxyHost: string
    proxyPort: string
    keepaliveInterval: string
    keepaliveCountMax: string
    readyTimeout: string
    reuseConnection: boolean
    agentForward: boolean
    x11: boolean
    algoKex: string
    algoCipher: string
    algoHostKey: string
    algoMac: string
    term: string
    onSessionEnd: string
    backspace: string
    dynamicTitle: boolean
    rememberCwd: boolean
    skipBanner: boolean
    icon: string
    color: string
    forwards: ForwardRow[]
    loginScripts: LoginScriptRow[]
}

export interface FieldError {
    /** Form field, or `forwards.<row>` / `loginScripts.<row>`; empty for errors of the whole host */
    field: string
    message: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const lines = (v: unknown): string => (Array.isArray(v) ? v.filter(x => typeof x === 'string').join('\n') : str(v))

export function hostToForm (raw: Record<string, unknown>): HostForm {
    const proxy = typeof raw.proxy === 'object' && raw.proxy !== null ? raw.proxy as Record<string, unknown> : {}
    return {
        name: str(raw.name),
        group: str(raw.group),
        host: str(raw.host),
        protocol: str(raw.protocol) || 'ssh',
        port: str(raw.port),
        user: str(raw.user),
        auth: str(raw.auth) || 'auto',
        authProfile: str(raw.authProfile),
        privateKeys: lines(raw.privateKeys),
        remotePath: str(raw.remotePath),
        jumpHost: Array.isArray(raw.jumpHost) ? raw.jumpHost.filter(x => typeof x === 'string').join(', ') : str(raw.jumpHost),
        proxyCommand: str(raw.proxyCommand),
        proxyType: str(proxy.type).toLowerCase(),
        proxyHost: str(proxy.host),
        proxyPort: str(proxy.port),
        keepaliveInterval: str(raw.keepaliveInterval),
        keepaliveCountMax: str(raw.keepaliveCountMax),
        readyTimeout: str(raw.readyTimeout),
        reuseConnection: raw.reuseConnection !== false,
        agentForward: raw.agentForward === true,
        x11: raw.x11 === true,
        ...algorithmFields(raw.algorithms),
        term: str(raw.term),
        onSessionEnd: str(raw.onSessionEnd) || 'auto',
        backspace: str(raw.backspace) || 'backspace',
        dynamicTitle: raw.dynamicTitle === true,
        rememberCwd: raw.rememberCwd === true,
        skipBanner: raw.skipBanner === true,
        icon: str(raw.icon),
        color: str(raw.color),
        forwards: (Array.isArray(raw.forwards) ? raw.forwards : []).filter(f => typeof f === 'object' && f !== null).map(f => {
            const r = f as Record<string, unknown>
            return { type: str(r.type) || 'Local', host: str(r.host), port: str(r.port), targetAddress: str(r.targetAddress), targetPort: str(r.targetPort), description: str(r.description) }
        }),
        loginScripts: (Array.isArray(raw.loginScripts) ? raw.loginScripts : []).filter(s => typeof s === 'object' && s !== null).map(s => {
            const r = s as Record<string, unknown>
            return { expect: str(r.expect), send: str(r.send), optional: r.optional === true }
        }),
    }
}

/** Settings entries of the forward rows, with an error for each row the forward parser rejects */
function forwardEntries (rows: readonly ForwardRow[]): { entries: Record<string, unknown>[], errors: FieldError[] } {
    const entries: Record<string, unknown>[] = []
    const errors: FieldError[] = []
    rows.forEach((f, i) => {
        const entry: Record<string, unknown> = {
            type: f.type,
            port: /^\d+$/.test(f.port.trim()) ? Number(f.port.trim()) : f.port.trim(),
        }
        if (f.host.trim()) {
            entry.host = f.host.trim()
        }
        if (f.type.toLowerCase() !== 'dynamic') {
            entry.targetAddress = f.targetAddress.trim()
            entry.targetPort = /^\d+$/.test(f.targetPort.trim()) ? Number(f.targetPort.trim()) : f.targetPort.trim()
        }
        if (f.description.trim()) {
            entry.description = f.description.trim()
        }
        const parsed = parseForwardSetting(entry)
        if (typeof parsed === 'string') {
            errors.push({ field: `forwards.${i}`, message: parsed })
        }
        entries.push(entry)
    })
    return { entries, errors }
}

/** Settings entries of the login script rows; rows left empty are dropped */
function loginScriptEntries (rows: readonly LoginScriptRow[]): { entries: Record<string, unknown>[], errors: FieldError[] } {
    const entries: Record<string, unknown>[] = []
    const errors: FieldError[] = []
    rows.forEach((s, i) => {
        if (!s.expect && !s.send) {
            return
        }
        if (!s.expect) {
            errors.push({ field: `loginScripts.${i}`, message: t('Enter the text to wait for') })
        }
        entries.push({ expect: s.expect, send: s.send, ...(s.optional ? { optional: true } : {}) })
    })
    return { entries, errors }
}

/**
 * Builds the settings patch for a host from the form. Returns errors instead when the form is
 * invalid; nothing should be saved then. `authProfileIds`, when given, are the authentication
 * profiles that exist (DATA-28).
 */
export function formToPatch (form: HostForm, raw: Record<string, unknown>, authProfileIds?: readonly string[]): { patch: Record<string, unknown>, errors: FieldError[] } {
    const errors: FieldError[] = []
    const patch: Record<string, unknown> = {}
    const text = (key: keyof HostForm & string): string | undefined => {
        const v = String(form[key] ?? '').trim()
        return v || undefined
    }
    /** Without a `fallback` every valid number is kept */
    const int = (key: keyof HostForm & string, min: number, max: number, fallback?: number): number | undefined => {
        const v = text(key)
        if (v === undefined) {
            return undefined
        }
        const n = Number(v)
        if (!/^\d+$/.test(v) || n < min || n > max) {
            errors.push({ field: key, message: t('Enter a number from {0} to {1}', min, max) })
            return undefined
        }
        return n === fallback ? undefined : n
    }
    const choice = (key: keyof HostForm & string, allowed: readonly string[], fallback: string): string | undefined => {
        const v = text(key) ?? fallback
        if (!allowed.includes(v)) {
            errors.push({ field: key, message: t('Pick one of: {0}', allowed.join(', ')) })
            return undefined
        }
        return v === fallback ? undefined : v
    }
    const flag = (key: keyof HostForm & string, fallback: boolean): boolean | undefined => (form[key] === fallback ? undefined : form[key] as boolean)

    patch.name = text('name')
    patch.group = text('group')
    patch.host = text('host')
    if (!patch.host) {
        errors.push({ field: 'host', message: t('Enter an address') })
    }
    patch.protocol = choice('protocol', HOST_PROTOCOLS, 'ssh')
    patch.port = int('port', 1, 65535, defaultPort((patch.protocol as HostProtocol | undefined) ?? 'ssh'))
    patch.user = text('user')
    patch.auth = choice('auth', AUTH_MODES, PROFILE_DEFAULTS.auth)
    patch.authProfile = text('authProfile')
    if (patch.authProfile && authProfileIds && !authProfileIds.includes(patch.authProfile as string)) {
        errors.push({ field: 'authProfile', message: t('Authentication profile not found: {0}', patch.authProfile as string) })
    }
    const keys = form.privateKeys.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    patch.privateKeys = keys.length ? keys : undefined
    patch.remotePath = text('remotePath')
    if (patch.remotePath && !(patch.remotePath as string).startsWith('/') && !(patch.remotePath as string).startsWith('~')) {
        errors.push({ field: 'remotePath', message: t('Enter an absolute path (/…) or a path in the home folder (~/…)') })
    }
    // Hops left empty in the editor are dropped
    patch.jumpHost = (text('jumpHost') ?? '').split(',').map(s => s.trim()).filter(Boolean).join(', ') || undefined
    patch.proxyCommand = text('proxyCommand')

    const proxyType = text('proxyType')
    if (proxyType) {
        if (proxyType !== 'socks5' && proxyType !== 'http') {
            errors.push({ field: 'proxyType', message: t('Pick one of: {0}', 'socks5, http') })
        }
        const host = text('proxyHost')
        if (!host) {
            errors.push({ field: 'proxyHost', message: t('Enter an address') })
        }
        const port = int('proxyPort', 1, 65535)
        patch.proxy = { type: proxyType, host, ...(port !== undefined ? { port } : {}) }
    } else {
        patch.proxy = undefined
    }

    patch.keepaliveInterval = int('keepaliveInterval', 0, 3600000, PROFILE_DEFAULTS.keepaliveInterval)
    patch.keepaliveCountMax = int('keepaliveCountMax', 1, 1000, PROFILE_DEFAULTS.keepaliveCountMax)
    patch.readyTimeout = int('readyTimeout', 1000, 600000, PROFILE_DEFAULTS.readyTimeout)
    patch.reuseConnection = flag('reuseConnection', PROFILE_DEFAULTS.reuseConnection)
    patch.agentForward = flag('agentForward', PROFILE_DEFAULTS.agentForward)
    patch.x11 = flag('x11', PROFILE_DEFAULTS.x11)
    const algorithms: Record<string, string> = {}
    for (const [field, kind] of ALGORITHM_FIELDS) {
        const v = text(field)
        if (v) {
            const bad = v.replace(/^[+\-^]/, '').split(',').map(s => s.trim()).filter(n => n && !supportedAlgorithms(kind).includes(n))
            if (bad.length) {
                errors.push({ field, message: t('Not supported: {0}', bad.join(', ')) })
            }
            algorithms[kind] = v
        }
    }
    // keep a compression setting that has no field in the form
    const rawAlgorithms = typeof raw.algorithms === 'object' && raw.algorithms !== null ? raw.algorithms as Record<string, unknown> : {}
    const compress = rawAlgorithms.compress ?? rawAlgorithms.compression
    if (compress !== undefined) {
        algorithms.compress = Array.isArray(compress) ? compress.join(',') : String(compress)
    }
    patch.algorithms = Object.keys(algorithms).length ? algorithms : undefined
    patch.term = text('term') === PROFILE_DEFAULTS.term ? undefined : text('term')
    patch.onSessionEnd = choice('onSessionEnd', SESSION_END_MODES, PROFILE_DEFAULTS.onSessionEnd)
    patch.backspace = choice('backspace', BACKSPACE_MODES, PROFILE_DEFAULTS.backspace)
    patch.dynamicTitle = flag('dynamicTitle', PROFILE_DEFAULTS.dynamicTitle)
    patch.rememberCwd = flag('rememberCwd', PROFILE_DEFAULTS.rememberCwd)
    patch.skipBanner = flag('skipBanner', PROFILE_DEFAULTS.skipBanner)
    patch.icon = text('icon')
    patch.color = text('color')

    const forwards = forwardEntries(form.forwards)
    errors.push(...forwards.errors)
    patch.forwards = forwards.entries.length ? forwards.entries : undefined

    const scripts = loginScriptEntries(form.loginScripts)
    errors.push(...scripts.errors)
    patch.loginScripts = scripts.entries.length ? scripts.entries : undefined

    if (!errors.length) {
        // Merged like ProfileStore.updateHosts and checked like loading the settings, so a saved host always loads
        for (const message of normalizeProfile(applyHostPatch(raw, patch), 'settings').errors) {
            errors.push({ field: '', message })
        }
    }
    return { patch, errors }
}
