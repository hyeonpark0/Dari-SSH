/**
 * DATA-25: converts Tabby's config.yaml (profiles of type "ssh" and their groups) into `dari.hosts`
 * entries. Field names follow tabby-ssh/src/api/interfaces.ts; Tabby saves only values that differ
 * from its defaults (tabby-ssh/src/profiles.ts), so missing fields mean "Tabby default".
 * Passwords stay in Tabby's keychain entries and are not imported.
 * No `vscode` import (unit tested).
 */
import * as os from 'os'
import * as path from 'path'
import { load } from 'js-yaml'
import { newHostId } from './profile'
import { ALGORITHM_KINDS, AlgorithmKind, supportedAlgorithms } from '../ssh/algorithms'

export interface TabbyImportResult {
    /** New `dari.hosts` entries */
    hosts: Record<string, unknown>[]
    /** Profiles that could not be imported */
    skipped: { name: string, reason: string }[]
    /** Tabby's vault encryption is on: profiles can't be read */
    encrypted: boolean
}

/** Where Tabby keeps config.yaml (Electron userData of "tabby") */
export function defaultTabbyConfigPath (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home = os.homedir()): string {
    if (platform === 'win32') {
        return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'tabby', 'config.yaml')
    }
    if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'tabby', 'config.yaml')
    }
    return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'tabby', 'config.yaml')
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined)

/** Tabby's own defaults (tabby-ssh/src/profiles.ts configDefaults) */
const TABBY = { port: 22, user: 'root', keepaliveInterval: 5000, keepaliveCountMax: 10 }

const SESSION_END: Record<string, string> = { keep: 'keep', close: 'close', reconnect: 'reconnect' }
const ALGORITHM_KEYS: Record<string, AlgorithmKind> = { kex: 'kex', cipher: 'cipher', serverHostKey: 'serverHostKey', hmac: 'hmac', compression: 'compress' }

function groupPaths (groups: unknown): Map<string, string> {
    const byId = new Map<string, Obj>()
    for (const g of Array.isArray(groups) ? groups : []) {
        if (isObj(g) && str(g.id)) {
            byId.set(String(g.id), g)
        }
    }
    const paths = new Map<string, string>()
    for (const id of byId.keys()) {
        const names: string[] = []
        const seen = new Set<string>()
        let current: string | undefined = id
        while (current && byId.has(current) && !seen.has(current)) {
            seen.add(current)
            const g: Obj = byId.get(current)!
            names.unshift((str(g.name) ?? current).replace(/\//g, '∕'))
            current = str(g.parentGroupId)
        }
        paths.set(id, names.join('/'))
    }
    return paths
}

function convertAlgorithms (raw: unknown): Obj | undefined {
    if (!isObj(raw)) {
        return undefined
    }
    const out: Obj = {}
    for (const [key, kind] of Object.entries(ALGORITHM_KEYS)) {
        const list = Array.isArray(raw[key]) ? (raw[key] as unknown[]).filter((x): x is string => typeof x === 'string') : []
        const known = list.filter(n => supportedAlgorithms(kind).includes(n))
        if (known.length) {
            out[kind] = known
        }
    }
    return ALGORITHM_KINDS.some(k => k in out) ? out : undefined
}

/**
 * @param taken  ids already used by `dari.hosts`
 * @param existing  host/port/user of current hosts, to skip profiles imported before
 */
/**
 * SEC-33: Tabby login scripts often type a password (su, enable). Imported, they would sit in
 * settings.json in plain text (and go up with Settings Sync), so the import asks first.
 */
export function hasLoginScripts (entry: Record<string, unknown>): boolean {
    return Array.isArray(entry.loginScripts) && entry.loginScripts.length > 0
}

/** The entry without its login scripts */
export function withoutLoginScripts (entry: Record<string, unknown>): Record<string, unknown> {
    const { loginScripts: _scripts, ...rest } = entry
    return rest
}

export function convertTabbyConfig (yamlText: string, taken: (id: string) => boolean, existing: (host: string, port: number, user: string | undefined) => boolean, random: () => string): TabbyImportResult {
    const config = load(yamlText)
    if (!isObj(config)) {
        return { hosts: [], skipped: [], encrypted: false }
    }
    if (config.encrypted === true || isObj(config.vault)) {
        return { hosts: [], skipped: [], encrypted: true }
    }
    const groups = groupPaths(config.groups)
    const profiles = (Array.isArray(config.profiles) ? config.profiles : []).filter(isObj).filter(p => p.type === 'ssh')
    const usedIds = new Set<string>()
    const newIds = new Map<string, string>()
    const result: TabbyImportResult = { hosts: [], skipped: [], encrypted: false }
    const pending: { profile: Obj, entry: Obj }[] = []

    for (const p of profiles) {
        const o = isObj(p.options) ? p.options : {}
        const name = str(p.name) ?? str(o.host) ?? 'tabby'
        const host = str(o.host)
        if (!host) {
            result.skipped.push({ name, reason: 'no host' })
            continue
        }
        const port = int(o.port) ?? TABBY.port
        const user = o.user === undefined ? TABBY.user : str(o.user)
        if (existing(host, port, user)) {
            result.skipped.push({ name, reason: 'already in the host list' })
            continue
        }
        const id = newHostId(name, x => taken(x) || usedIds.has(x), random)
        usedIds.add(id)
        if (str(p.id)) {
            newIds.set(String(p.id), id)
        }
        const entry: Obj = { id, name, host }
        const group = str(p.group) ? groups.get(String(p.group)) ?? str(p.group) : undefined
        if (group) {
            entry.group = group
        }
        if (port !== 22) {
            entry.port = port
        }
        if (user) {
            entry.user = user
        }
        if (typeof o.auth === 'string' && ['password', 'publicKey', 'agent', 'keyboardInteractive'].includes(o.auth)) {
            entry.auth = o.auth
        }
        const keys = (Array.isArray(o.privateKeys) ? o.privateKeys : []).map(k => str(k)?.replace(/^file:\/\//, '')).filter((k): k is string => !!k)
        if (keys.length) {
            entry.privateKeys = keys
        }
        if (int(o.keepaliveInterval) !== undefined && o.keepaliveInterval !== TABBY.keepaliveInterval) {
            entry.keepaliveInterval = o.keepaliveInterval
        }
        if (int(o.keepaliveCountMax) !== undefined && o.keepaliveCountMax !== TABBY.keepaliveCountMax) {
            entry.keepaliveCountMax = o.keepaliveCountMax
        }
        if (int(o.readyTimeout)) {
            entry.readyTimeout = o.readyTimeout
        }
        for (const flag of ['x11', 'skipBanner', 'agentForward', 'rememberCwd'] as const) {
            if (o[flag] === true) {
                entry[flag] = true
            }
        }
        if (o.reuseSession === false) {
            entry.reuseConnection = false
        }
        if (str(o.cwd)) {
            entry.remotePath = str(o.cwd)
        }
        if (str(o.term) && o.term !== 'xterm-256color') {
            entry.term = str(o.term)
        }
        if (str(o.proxyCommand)) {
            entry.proxyCommand = str(o.proxyCommand)
        }
        if (str(o.socksProxyHost)) {
            entry.proxy = { type: 'socks5', host: str(o.socksProxyHost), ...(int(o.socksProxyPort) ? { port: o.socksProxyPort } : {}) }
        } else if (str(o.httpProxyHost)) {
            entry.proxy = { type: 'http', host: str(o.httpProxyHost), ...(int(o.httpProxyPort) ? { port: o.httpProxyPort } : {}) }
        }
        const forwards = (Array.isArray(o.forwardedPorts) ? o.forwardedPorts : []).filter(isObj).map(f => ({
            type: f.type, ...(str(f.host) ? { host: f.host } : {}), port: f.port,
            ...(f.type !== 'Dynamic' ? { targetAddress: f.targetAddress, targetPort: f.targetPort } : {}),
            ...(str(f.description) ? { description: f.description } : {}),
        }))
        if (forwards.length) {
            entry.forwards = forwards
        }
        const scripts = (Array.isArray(o.scripts) ? o.scripts : []).filter(isObj).filter(s => typeof s.send === 'string').map(s => ({
            expect: typeof s.expect === 'string' ? s.expect : '', send: s.send,
            ...(s.isRegex === true ? { isRegex: true } : {}), ...(s.optional === true ? { optional: true } : {}),
        }))
        if (scripts.length) {
            entry.loginScripts = scripts
        }
        const backspace = isObj(o.input) ? str(o.input.backspace) : undefined
        if (backspace && backspace !== 'backspace') {
            entry.backspace = backspace
        }
        const end = typeof p.behaviorOnSessionEnd === 'string' ? SESSION_END[p.behaviorOnSessionEnd] : undefined
        if (end) {
            entry.onSessionEnd = end
        }
        const algorithms = convertAlgorithms(o.algorithms)
        if (algorithms) {
            entry.algorithms = algorithms
        }
        pending.push({ profile: o, entry })
    }

    // Jump hosts point at Tabby profile ids: use the new id when that profile came along, else its name
    const tabbyNames = new Map(profiles.filter(p => str(p.id)).map(p => [String(p.id), str(p.name)]))
    for (const { profile, entry } of pending) {
        const jump = str(profile.jumpHost)
        if (jump) {
            entry.jumpHost = newIds.get(jump) ?? tabbyNames.get(jump) ?? jump
        }
        result.hosts.push(entry)
    }
    return result
}
