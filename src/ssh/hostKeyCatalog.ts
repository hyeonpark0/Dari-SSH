/**
 * Host key manager (local side only): lists the trusted host keys kept in ~/.ssh/known_hosts and in
 * the extension storage (used when the file cannot be written), and removes or replaces them.
 *
 * Removing works like `ssh-keygen -R`: the host's name is taken out of every entry that names it
 * exactly (hashed `|1|salt|hash` entries included), `@revoked` / `@cert-authority` lines are never
 * touched, and the previous file is kept as `known_hosts.old`.
 * No `vscode` import (unit tested).
 */
import { describeHostKey } from './hostKey'
import { checkHostKey, hostFieldMatches, HostKeyStatus, KnownHostsStore, knownHostName, parseKnownHosts } from './knownHosts'

/** `file`: the known_hosts file shared with OpenSSH; `extension`: the extension's own storage */
export type HostKeySource = 'file' | 'extension'

export interface HostKeyRecord {
    source: HostKeySource
    /** 1-based line in its source */
    line: number
    /** The line as stored (trimmed) — used to find it again when removing */
    text: string
    marker?: 'cert-authority' | 'revoked'
    /** Host field: a comma list of names/patterns, or a hashed `|1|salt|hash` */
    hosts: string
    hashed: boolean
    keyType: string
    keyBase64: string
    /** OpenSSH style `SHA256:...` */
    fingerprint: string
}

/** The parts of a host profile the manager needs */
export interface HostRef {
    id: string
    name: string
    host: string
    port: number
}

export function keyFingerprint (keyBase64: string): string {
    return describeHostKey(Buffer.from(keyBase64, 'base64')).fingerprint
}

export function parseHostKeyRecords (text: string, source: HostKeySource): HostKeyRecord[] {
    const lines = text.split(/\r?\n/)
    return parseKnownHosts(text).map(e => ({
        source,
        line: e.line,
        text: lines[e.line - 1].trim(),
        ...(e.marker ? { marker: e.marker } : {}),
        hosts: e.hosts,
        hashed: e.hosts.startsWith('|1|'),
        keyType: e.keyType,
        keyBase64: e.keyBase64,
        fingerprint: keyFingerprint(e.keyBase64),
    }))
}

/**
 * How a host field names `name` (`host` or `[host]:port`): `exact` — a hashed entry for it, or the
 * name itself in the list; `pattern` — only a wildcard matches; undefined — no match (or negated).
 */
export function hostMatchKind (hosts: string, name: string): 'exact' | 'pattern' | undefined {
    if (!hostFieldMatches(hosts, name)) {
        return undefined
    }
    if (hosts.startsWith('|1|')) {
        return 'exact'
    }
    return hosts.split(',').some(p => p.toLowerCase() === name.toLowerCase()) ? 'exact' : 'pattern'
}

/** Entries that apply to host:port (cert-authority lines vouch for other keys and are left out). */
export function recordsForHost (records: HostKeyRecord[], host: string, port: number): HostKeyRecord[] {
    const name = knownHostName(host, port)
    return records.filter(r => r.marker !== 'cert-authority' && hostFieldMatches(r.hosts, name))
}

/** Host profiles whose address the entry applies to. */
export function profilesForRecord<T extends HostRef> (record: HostKeyRecord, profiles: T[]): T[] {
    return profiles.filter(p => hostFieldMatches(record.hosts, knownHostName(p.host, p.port)))
}

/** The first concrete host of a plain entry (`host` or `[host]:port`); undefined for hashed or wildcard-only entries. */
export function recordTarget (record: Pick<HostKeyRecord, 'hosts'>): { host: string, port: number } | undefined {
    if (record.hosts.startsWith('|1|')) {
        return undefined
    }
    for (const pattern of record.hosts.split(',')) {
        if (!pattern || pattern.startsWith('!') || /[*?]/.test(pattern)) {
            continue
        }
        const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(pattern)
        if (bracket) {
            return { host: bracket[1], port: parseInt(bracket[2], 10) }
        }
        return { host: pattern, port: 22 }
    }
    return undefined
}

function eolOf (text: string): string {
    return text.includes('\r\n') ? '\r\n' : '\n'
}

/**
 * Takes `name` out of every entry that names it exactly (hashed entries are dropped whole, plain
 * lists keep their other names). Comments, marker lines and wildcard-only matches stay as they are.
 */
export function forgetHostInText (text: string, name: string): { text: string, removed: number, patternOnly: number } {
    const out: string[] = []
    let removed = 0
    let patternOnly = 0
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim()
        const parts = line.split(/\s+/)
        if (!line || line.startsWith('#') || parts[0].startsWith('@') || parts.length < 3) {
            out.push(raw)
            continue
        }
        const kind = hostMatchKind(parts[0], name)
        if (kind !== 'exact') {
            if (kind === 'pattern') {
                patternOnly++
            }
            out.push(raw)
            continue
        }
        removed++
        if (parts[0].startsWith('|1|')) {
            continue
        }
        const rest = parts[0].split(',').filter(p => p.toLowerCase() !== name.toLowerCase())
        if (rest.some(p => p && !p.startsWith('!'))) {
            out.push(raw.replace(parts[0], rest.join(',')))
        }
    }
    return { text: out.join(eolOf(text)), removed, patternOnly }
}

/** Removes one entry (found by its line number, else by its text). */
export function removeRecordFromText (text: string, record: Pick<HostKeyRecord, 'line' | 'text'>): { text: string, removed: boolean } {
    const lines = text.split(/\r?\n/)
    let index = record.line - 1
    if (lines[index]?.trim() !== record.text) {
        index = lines.findIndex(l => l.trim() === record.text)
    }
    if (index < 0) {
        return { text, removed: false }
    }
    lines.splice(index, 1)
    return { text: lines.join(eolOf(text)), removed: true }
}

function splitLines (text: string): string[] {
    return text.split(/\r?\n/).filter(l => l.trim())
}

/**
 * The server host key algorithms to ask for when re-checking: the types already stored first, so the
 * server shows the key that can be compared. Undefined when nothing stored is supported.
 */
export function preferredHostKeyAlgorithms (storedTypes: string[], defaults: readonly string[], supported: readonly string[]): string[] | undefined {
    const wanted: string[] = []
    for (const type of storedTypes) {
        for (const algo of type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [type]) {
            if (supported.includes(algo) && !wanted.includes(algo)) {
                wanted.push(algo)
            }
        }
    }
    return wanted.length ? [...wanted, ...defaults.filter(a => !wanted.includes(a))] : undefined
}

export interface PresentedKey {
    type: string
    base64: string
    fingerprint: string
}

export interface HostKeyCheck {
    /** known: matches a stored key; changed: another key of the same type is stored; unknown: none of this type */
    status: HostKeyStatus
    current: PresentedKey
    /** Stored entries for this host */
    stored: HostKeyRecord[]
}

export function compareHostKey (records: HostKeyRecord[], host: string, port: number, current: PresentedKey): HostKeyCheck {
    return {
        status: checkHostKey(records, host, port, current.type, current.base64),
        current,
        stored: recordsForHost(records, host, port),
    }
}

export interface ForgetResult {
    /** Entries that no longer name the host */
    removed: number
    /** Wildcard entries that still match the host (left alone) */
    patternOnly: number
    /** Copy of the previous known_hosts, when the file was changed */
    backup?: string
}

/** Reads and edits both stores of a KnownHostsStore. */
export class HostKeyCatalog {
    constructor (readonly store: KnownHostsStore) { }

    async list (): Promise<HostKeyRecord[]> {
        const { fileText, extensionLines } = await this.store.readSources()
        return [...parseHostKeyRecords(fileText, 'file'), ...parseHostKeyRecords(extensionLines.join('\n'), 'extension')]
    }

    async forHost (host: string, port: number): Promise<HostKeyRecord[]> {
        return recordsForHost(await this.list(), host, port)
    }

    async compare (host: string, port: number, current: PresentedKey): Promise<HostKeyCheck> {
        return compareHostKey(await this.list(), host, port, current)
    }

    /** Like `ssh-keygen -R`: every stored key of host:port, in both stores. */
    async forget (host: string, port: number): Promise<ForgetResult> {
        const name = knownHostName(host, port)
        const { fileText, extensionLines } = await this.store.readSources()
        const file = forgetHostInText(fileText, name)
        const extension = forgetHostInText(extensionLines.join('\n'), name)
        let backup: string | undefined
        if (file.removed) {
            backup = await this.store.rewriteFile(file.text)
        }
        if (extension.removed) {
            await this.store.setExtensionLines(splitLines(extension.text))
        }
        return { removed: file.removed + extension.removed, patternOnly: file.patternOnly + extension.patternOnly, ...(backup ? { backup } : {}) }
    }

    /** Removes one entry from the store it came from. */
    async remove (record: Pick<HostKeyRecord, 'source' | 'line' | 'text'>): Promise<{ removed: boolean, backup?: string }> {
        const { fileText, extensionLines } = await this.store.readSources()
        if (record.source === 'file') {
            const r = removeRecordFromText(fileText, record)
            return r.removed ? { removed: true, backup: await this.store.rewriteFile(r.text) } : { removed: false }
        }
        const r = removeRecordFromText(extensionLines.join('\n'), record)
        if (r.removed) {
            await this.store.setExtensionLines(splitLines(r.text))
        }
        return { removed: r.removed }
    }

    /** Forgets every stored key of host:port, then trusts the given one. */
    async replace (host: string, port: number, keyType: string, keyBase64: string): Promise<ForgetResult & { savedTo: 'file' | 'fallback' }> {
        const forgot = await this.forget(host, port)
        const savedTo = await this.store.add(host, port, keyType, keyBase64)
        return { ...forgot, savedTo }
    }
}
