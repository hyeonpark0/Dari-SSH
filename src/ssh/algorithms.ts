/**
 * CONN-09: algorithm choices per host — mostly to reach old devices that only speak
 * diffie-hellman-group1-sha1, ssh-rsa, aes128-cbc and the like.
 *
 * Each list uses OpenSSH's syntax (KexAlgorithms etc.): a plain list replaces the defaults,
 * "+a,b" appends, "-a,b" removes and "^a,b" puts them first. Names ssh2 does not support are
 * dropped with a warning instead of failing the connection.
 * No `vscode` import (unit tested).
 */
import * as constants from 'ssh2/lib/protocol/constants'

export const ALGORITHM_KINDS = ['kex', 'cipher', 'serverHostKey', 'hmac', 'compress'] as const
export type AlgorithmKind = typeof ALGORITHM_KINDS[number]

/** Setting value: per kind, a list or a single OpenSSH-style string */
export type AlgorithmSettings = Partial<Record<AlgorithmKind, string | string[]>>

const SUPPORTED: Record<AlgorithmKind, readonly string[]> = {
    kex: constants.SUPPORTED_KEX,
    cipher: constants.SUPPORTED_CIPHER,
    serverHostKey: constants.SUPPORTED_SERVER_HOST_KEY,
    hmac: constants.SUPPORTED_MAC,
    compress: constants.SUPPORTED_COMPRESSION,
}

export function supportedAlgorithms (kind: AlgorithmKind): readonly string[] {
    return SUPPORTED[kind]
}

/** ssh2's own server host key algorithm order (used when no setting overrides it) */
export function defaultServerHostKeyAlgorithms (): readonly string[] {
    return constants.DEFAULT_SERVER_HOST_KEY
}

/** ssh2's `algorithms` value for one kind */
export type Ssh2AlgorithmList = string[] | { append?: string[], prepend?: string[], remove?: string[] }

export interface ResolvedAlgorithms {
    algorithms: Partial<Record<AlgorithmKind, Ssh2AlgorithmList>>
    /** Names that were dropped because ssh2 does not implement them */
    unsupported: string[]
}

function names (value: string | string[]): string[] {
    const list = Array.isArray(value) ? value : value.split(',')
    return list.map(s => String(s).trim()).filter(Boolean)
}

/** Reads the settings of a host; empty kinds are left to ssh2's defaults. */
export function resolveAlgorithms (settings: AlgorithmSettings | undefined): ResolvedAlgorithms {
    const algorithms: ResolvedAlgorithms['algorithms'] = {}
    const unsupported: string[] = []
    for (const kind of ALGORITHM_KINDS) {
        const raw = settings?.[kind]
        if (raw === undefined) {
            continue
        }
        let list = names(raw)
        if (!list.length) {
            continue
        }
        // OpenSSH applies the prefix of the first entry to the whole list ("+a,b")
        const prefix = /^[+\-^]/.exec(list[0])?.[0]
        if (prefix) {
            list = [list[0].slice(1), ...list.slice(1)].map(s => s.trim()).filter(Boolean)
        }
        const known = list.filter(n => SUPPORTED[kind].includes(n))
        unsupported.push(...list.filter(n => !SUPPORTED[kind].includes(n)))
        if (!known.length) {
            continue
        }
        algorithms[kind] = prefix === '+' ? { append: known }
            : prefix === '-' ? { remove: known }
                : prefix === '^' ? { prepend: known }
                    : known
    }
    return { algorithms, unsupported }
}

/** Validates the `algorithms` entry of a host setting; returns the cleaned value or an error. */
export function parseAlgorithmSetting (raw: unknown): AlgorithmSettings | string | undefined {
    if (raw === undefined || raw === null) {
        return undefined
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        return 'algorithms'
    }
    const out: AlgorithmSettings = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const kind = (key === 'compression' ? 'compress' : key) as AlgorithmKind
        if (!ALGORITHM_KINDS.includes(kind)) {
            return `algorithms.${key}`
        }
        if (typeof value === 'string' || (Array.isArray(value) && value.every(v => typeof v === 'string'))) {
            out[kind] = value as string | string[]
        } else {
            return `algorithms.${key}`
        }
    }
    return Object.keys(out).length ? out : undefined
}
