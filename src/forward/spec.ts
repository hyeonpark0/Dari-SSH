/**
 * Port forward definitions (FWD-01…04). Settings use Tabby's ForwardedPortConfig shape:
 *   { type: "Local" | "Remote" | "Dynamic", host, port, targetAddress, targetPort, description }
 */
import { t } from '../core/l10n'

export type ForwardType = 'local' | 'remote' | 'dynamic'

export interface ForwardSpec {
    type: ForwardType
    /** Listen address: on this PC for local/dynamic, on the server for remote */
    bindHost: string
    /** 0 = pick a free port */
    bindPort: number
    /** Where connections go: seen from the server for local, from this PC for remote. Unused for dynamic. */
    targetHost: string
    targetPort: number
    description?: string
}

export const DEFAULT_BIND_HOST = '127.0.0.1'

function port (v: unknown): number | undefined {
    const n = typeof v === 'string' ? parseInt(v, 10) : v
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 65535 ? n : undefined
}

/** Parses one settings entry; returns an error string for invalid entries. */
export function parseForwardSetting (raw: unknown): ForwardSpec | string {
    if (typeof raw !== 'object' || raw === null) {
        return t('Forward entry is not an object')
    }
    const r = raw as Record<string, unknown>
    const type = typeof r.type === 'string' ? r.type.toLowerCase() : ''
    if (type !== 'local' && type !== 'remote' && type !== 'dynamic') {
        return t('Invalid forward type: {0} (Local / Remote / Dynamic)', String(r.type))
    }
    const bindPort = port(r.port)
    if (bindPort === undefined) {
        return t('Invalid forward port: {0}', String(r.port))
    }
    const bindHost = typeof r.host === 'string' && r.host.trim() ? r.host.trim() : DEFAULT_BIND_HOST
    let targetHost = ''
    let targetPort = 0
    if (type !== 'dynamic') {
        targetHost = typeof r.targetAddress === 'string' ? r.targetAddress.trim() : ''
        const tp = port(r.targetPort)
        if (!targetHost || !tp) {
            return t('A forward target (targetAddress, targetPort) is required ({0} {1}:{2})', type, bindHost, bindPort)
        }
        targetPort = tp
    }
    return {
        type,
        bindHost,
        bindPort,
        targetHost,
        targetPort,
        description: typeof r.description === 'string' && r.description ? r.description : undefined,
    }
}

/** Back to the settings shape (for "save this forward to the host"). */
export function forwardToSetting (f: ForwardSpec): Record<string, unknown> {
    const out: Record<string, unknown> = {
        type: f.type[0].toUpperCase() + f.type.slice(1),
        host: f.bindHost,
        port: f.bindPort,
    }
    if (f.type !== 'dynamic') {
        out.targetAddress = f.targetHost
        out.targetPort = f.targetPort
    }
    if (f.description) {
        out.description = f.description
    }
    return out
}

function hostPort (host: string, p: number): string {
    return `${host.includes(':') ? `[${host}]` : host}:${p}`
}

export function describeForward (f: ForwardSpec, actualPort?: number): string {
    const bind = hostPort(f.bindHost, actualPort ?? f.bindPort)
    switch (f.type) {
        case 'local': return `L ${bind} → ${hostPort(f.targetHost, f.targetPort)}`
        case 'remote': return t('R (server) {0} → {1}', bind, hostPort(f.targetHost, f.targetPort))
        case 'dynamic': return `D ${bind} (SOCKS5)`
    }
}

/** Splits `[bind:]port` / `host:port` with IPv6 brackets. Returns [host|undefined, port]. */
function splitHostPort (s: string): [string | undefined, string] {
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(s)
    if (m) {
        return [m[1], m[2]]
    }
    const i = s.lastIndexOf(':')
    if (i < 0) {
        return [undefined, s]
    }
    return [s.slice(0, i) || undefined, s.slice(i + 1)]
}

/**
 * OpenSSH config syntax:
 *   LocalForward  [bind_address:]port host:hostport
 *   RemoteForward [bind_address:]port host:hostport
 *   DynamicForward [bind_address:]port
 */
export function parseOpenSshForward (type: ForwardType, value: string): ForwardSpec | undefined {
    const parts = value.trim().split(/\s+/)
    const [bindHostRaw, bindPortRaw] = splitHostPort(parts[0] ?? '')
    const bindPort = port(bindPortRaw)
    if (bindPort === undefined) {
        return undefined
    }
    const bindHost = !bindHostRaw || bindHostRaw === 'localhost' ? DEFAULT_BIND_HOST : bindHostRaw === '*' ? '0.0.0.0' : bindHostRaw
    if (type === 'dynamic') {
        return { type, bindHost, bindPort, targetHost: '', targetPort: 0 }
    }
    if (!parts[1]) {
        return undefined
    }
    const [targetHost, targetPortRaw] = splitHostPort(parts[1])
    const targetPort = port(targetPortRaw)
    if (!targetHost || !targetPort) {
        return undefined
    }
    return { type, bindHost, bindPort, targetHost, targetPort }
}
