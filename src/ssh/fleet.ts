/**
 * "Fleet Overview": the health of many hosts in one table. One read-only `sh -s` script per host
 * (the brief Server Status script plus the clock, the init system, failed systemd units and a
 * pending reboot); nothing is installed, and it works on BusyBox servers and without systemd.
 * Parsing reuses the Server Status parser; this module adds the per-host summary (levels with
 * thresholds), the error kinds, the ranking (worst first) and the aligned text table.
 * No `vscode` import (unit tested).
 */
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { normalizeGroup } from '../config/groupMove'
import { formatBytes, isUnsupported, parseStatus, sections, STATUS_MARKER, STATUS_SCRIPT_BRIEF, StatusSample } from './serverStatus'

export const FLEET_MARKER = '@@dari-fleet 1'

/** True when systemd runs the machine (PID 1) and systemctl is there */
const HAS_SYSTEMD = '[ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1'

/** The status lines between the status marker and `@@end` */
const STATUS_BODY = STATUS_SCRIPT_BRIEF.split('\n').filter(l => l !== 'export LC_ALL=C' && !l.includes(STATUS_MARKER) && l !== 'echo @@end')

/** Sent on stdin of `sh -s`. Only reads; the clock comes first so a slow `df` does not skew it */
export const FLEET_SCRIPT = [
    'export LC_ALL=C',
    `echo '${FLEET_MARKER}'`,
    `echo '${STATUS_MARKER}'`,
    // GNU date has nanoseconds; BusyBox prints nothing for %N ("1794801231."): then only whole seconds
    'echo @@now; date +%s.%N 2>/dev/null || date +%s',
    ...STATUS_BODY,
    `echo @@init; if ${HAS_SYSTEMD}; then echo systemd; else cat /proc/1/comm 2>/dev/null || echo unknown; fi`,
    `echo @@failed; if ${HAS_SYSTEMD}; then systemctl list-units --state=failed --no-legend --plain --no-pager 2>&1; echo "#rc $?"; fi`,
    // Same signals as Package Updates: Debian/Ubuntu's flag file (and the packages that set it),
    // openSUSE's, a newer installed RPM kernel, or Arch's running kernel modules gone after an upgrade
    'echo @@reboot',
    "[ -e /var/run/reboot-required ] && { echo 'file /var/run/reboot-required'; sed 's/^/pkg /' /var/run/reboot-required.pkgs 2>/dev/null; }",
    "[ -e /run/reboot-needed ] && echo 'file /run/reboot-needed'",
    "if command -v rpm >/dev/null 2>&1; then K=$(rpm -q --qf '%{VERSION}-%{RELEASE}.%{ARCH}\\n' kernel kernel-core 2>/dev/null | grep -v 'not installed' | sort -V | tail -n 1); [ -n \"$K\" ] && [ \"$K\" != \"$(uname -r)\" ] && echo \"kernel $K\"; fi",
    'if command -v pacman >/dev/null 2>&1 && pacman -Qq linux linux-lts >/dev/null 2>&1 && [ ! -d "/usr/lib/modules/$(uname -r)" ]; then echo \'kernel installed\'; fi',
    'echo @@end',
    '',
].join('\n')

export interface FleetSample {
    status: StatusSample
    /** Server clock (seconds since the epoch) and whether it had a fraction (GNU date) */
    clock?: { seconds: number, precise: boolean }
    /** "systemd", or the name of PID 1 (init, openrc-init, sshd in a container…) */
    init?: string
    /** Failed units; undefined without systemd */
    failedUnits?: string[]
    /** systemctl could not list them */
    failedError?: string
    reboot: { required: boolean, reasons: string[] }
}

/** Throws when the output is not from the script (a login banner alone, an unknown shell…) */
export function parseFleet (text: string): FleetSample {
    if (!text.replace(/\r\n/g, '\n').split('\n').includes(FLEET_MARKER)) {
        throw new Error('unexpected output (no fleet marker)')
    }
    const status = parseStatus(text)
    const s = sections(text)
    const now = /^(\d+)(?:\.(\d+))?/.exec(s.get('now')?.[0]?.trim() ?? '')
    const init = s.get('init')?.[0]?.trim() || undefined
    let failedUnits: string[] | undefined
    let failedError: string | undefined
    if (init === 'systemd') {
        const lines = s.get('failed') ?? []
        const rc = Number(/^#rc (\d+)$/.exec(lines.find(l => l.startsWith('#rc ')) ?? '')?.[1] ?? 0)
        const body = lines.filter(l => !l.startsWith('#rc '))
        // "● name.service loaded failed failed Description" (the bullet only without --plain)
        const units = body.map(l => l.trim().split(/\s+/).filter(w => w !== '●' && w !== '*')).filter(w => w.length >= 3 && w[2] === 'failed').map(w => w[0])
        if (rc !== 0 && !units.length) {
            failedError = body.map(l => l.trim()).filter(Boolean).slice(0, 2).join(' / ') || `exit ${rc}`
        } else {
            failedUnits = units
        }
    }
    const reasons: string[] = []
    let required = false
    for (const line of s.get('reboot') ?? []) {
        const m = /^(file|pkg|kernel) (.+)$/.exec(line.trim())
        if (!m) {
            continue
        }
        required = true
        if (m[1] === 'pkg') {
            reasons.push(m[2])
        } else if (m[1] === 'kernel') {
            reasons.push(m[2] === 'installed' ? 'linux' : `kernel ${m[2]}`)
        }
    }
    return {
        status,
        clock: now ? { seconds: Number(`${now[1]}.${now[2] ?? '0'}`), precise: now[2] !== undefined } : undefined,
        init,
        failedUnits,
        failedError,
        reboot: { required, reasons: [...new Set(reasons)] },
    }
}

/**
 * How far the server clock is off, at least (seconds, + = server ahead). The server read its clock
 * somewhere between `sentMs` and `receivedMs` (this PC's clock); without a fraction the reading
 * can be up to a second later than printed. Inside that window the skew counts as 0.
 */
export function clockSkew (clock: { seconds: number, precise: boolean }, sentMs: number, receivedMs: number): number {
    const lo = clock.seconds
    const hi = clock.seconds + (clock.precise ? 0 : 1)
    const from = sentMs / 1000
    const to = receivedMs / 1000
    const skew = hi < from ? hi - from : lo > to ? lo - to : 0
    // Whole seconds: the network makes anything finer meaningless
    return Math.round(skew) || 0
}

export type FleetErrorKind = 'auth' | 'timeout' | 'unreachable' | 'cancelled' | 'error'

/**
 * The kind of a connection or command failure, from what ssh2 and Node attach to errors (`level`,
 * `code`, the error class) and, as a fallback, the English text.
 */
export function classifyError (e: unknown, opts: { timedOut?: boolean, cancelled?: boolean } = {}): FleetErrorKind {
    if (opts.cancelled) {
        return 'cancelled'
    }
    if (opts.timedOut) {
        return 'timeout'
    }
    const err = (e ?? {}) as { name?: string, code?: unknown, level?: unknown, message?: unknown }
    const message = typeof err.message === 'string' ? err.message : String(e)
    if (err.name === 'CancelledError') {
        return 'cancelled'
    }
    if (err.level === 'client-authentication' || /authentication|permission denied \(/i.test(message)) {
        return 'auth'
    }
    if (err.level === 'client-timeout' || err.name === 'TimeoutError' || err.code === 'ETIMEDOUT' || /timed out|no response/i.test(message)) {
        return 'timeout'
    }
    if (typeof err.code === 'string' && /^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EADDRNOTAVAIL)$/.test(err.code)) {
        return 'unreachable'
    }
    if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(message)) {
        return 'unreachable'
    }
    return 'error'
}

export type FleetLevel = 'warning' | 'critical'
export type FleetField = 'load' | 'memory' | 'swap' | 'disk' | 'failed' | 'reboot' | 'clock'

/** Warning and critical thresholds (inclusive) */
export const FLEET_LIMITS = {
    /** % used of the fullest file system */
    disk: [80, 90],
    /** % of memory used (total − available) */
    memory: [80, 90],
    /** % of swap used */
    swap: [50, 80],
    /** 1-minute load divided by the CPU count */
    loadPerCpu: [1, 2],
    /** Seconds the server clock is off (either way) */
    clockSeconds: [5, 60],
} as const

export interface FleetProblem {
    field: FleetField
    level: FleetLevel
    /** "disk /var 93% full (1.2 GB free)" */
    text: string
}

export type FleetState = FleetErrorKind | 'critical' | 'warning' | 'ok'

export interface FleetRow {
    host: string
    /** user@host:port */
    target: string
    profileId?: string
    state: FleetState
    /** Why it could not be read (state auth / timeout / unreachable / cancelled / error) */
    error?: string
    hostname?: string
    os?: string
    uptimeSeconds?: number
    load?: number
    cpus?: number
    loadPerCpu?: number
    memoryPercent?: number
    /** undefined = no swap */
    swapPercent?: number
    disk?: { mount: string, percent: number, available: number }
    systemd: boolean
    /** Failed units; undefined without systemd or when they could not be listed */
    failedUnits?: string[]
    rebootRequired?: boolean
    rebootReasons: string[]
    clockSkewSeconds?: number
    /** No Linux /proc: only disks, the clock and the reboot check */
    unsupported?: boolean
    problems: FleetProblem[]
    /** Time to connect and run the script */
    ms: number
}

function level (value: number | undefined, limits: readonly [number, number]): FleetLevel | undefined {
    return value === undefined ? undefined : value >= limits[1] ? 'critical' : value >= limits[0] ? 'warning' : undefined
}

const percent = (used: number, total: number): number => Math.round(100 * used / total)

/** "+75s", "−12m", "+3h", "+2d" */
export function formatSkew (seconds: number): string {
    const a = Math.abs(seconds)
    const sign = seconds > 0 ? '+' : seconds < 0 ? '-' : '±'
    const n = a < 120 ? `${Math.round(a)}s` : a < 7200 ? `${Math.round(a / 60)}m` : a < 172800 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`
    return `${sign}${n}`
}

/** "12d 4h", "5h 12m", "42m" */
export function formatUptime (seconds: number): string {
    const d = Math.floor(seconds / 86400)
    const h = Math.floor((seconds % 86400) / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    return d > 0 ? t('{0}d {1}h', d, h) : h > 0 ? t('{0}h {1}m', h, m) : t('{0}m', m)
}

/** The table row of a host that answered */
export function summarizeHost (base: { host: string, target: string, profileId?: string, ms: number }, sample: FleetSample, sentMs: number, receivedMs: number): FleetRow {
    const st = sample.status
    const unsupported = isUnsupported(st)
    const load = st.load?.[0]
    const cpus = st.cores > 0 ? st.cores : undefined
    const loadPerCpu = load !== undefined && cpus ? Math.round(100 * load / cpus) / 100 : undefined
    const mem = st.memory
    const memoryPercent = mem && mem.total > 0 ? percent(mem.total - mem.available, mem.total) : undefined
    const swapPercent = mem && mem.swapTotal > 0 ? percent(mem.swapTotal - mem.swapFree, mem.swapTotal) : undefined
    let disk: FleetRow['disk']
    for (const d of st.disks) {
        const total = d.used + d.available
        if (total > 0) {
            const p = percent(d.used, total)
            if (!disk || p > disk.percent) {
                disk = { mount: d.mount, percent: p, available: d.available }
            }
        }
    }
    const skew = sample.clock ? clockSkew(sample.clock, sentMs, receivedMs) : undefined
    const problems: FleetProblem[] = []
    const add = (field: FleetField, lv: FleetLevel | undefined, text: () => string): void => {
        if (lv) {
            problems.push({ field, level: lv, text: text() })
        }
    }
    add('disk', level(disk?.percent, FLEET_LIMITS.disk), () => t('disk {0} {1}% full ({2} free)', disk!.mount, disk!.percent, formatBytes(disk!.available)))
    add('memory', level(memoryPercent, FLEET_LIMITS.memory), () => t('memory {0}% used', memoryPercent!))
    add('swap', level(swapPercent, FLEET_LIMITS.swap), () => t('swap {0}% used', swapPercent!))
    add('load', level(loadPerCpu, FLEET_LIMITS.loadPerCpu), () => t('load {0} on {1} CPUs', load!.toFixed(2), cpus!))
    if (sample.failedUnits?.length) {
        const names = sample.failedUnits.slice(0, 5).join(', ') + (sample.failedUnits.length > 5 ? ', …' : '')
        problems.push({ field: 'failed', level: 'warning', text: t('{0} failed units: {1}', sample.failedUnits.length, names) })
    }
    if (sample.reboot.required) {
        problems.push({ field: 'reboot', level: 'warning', text: sample.reboot.reasons.length ? t('reboot pending ({0})', sample.reboot.reasons.join(', ')) : t('reboot pending') })
    }
    add('clock', level(skew === undefined ? undefined : Math.abs(skew), FLEET_LIMITS.clockSeconds), () => skew! > 0 ? t('clock {0} ahead of this PC', formatSkew(skew!)) : t('clock {0} behind this PC', formatSkew(skew!)))
    const state: FleetState = problems.some(p => p.level === 'critical') ? 'critical' : problems.length ? 'warning' : 'ok'
    return {
        ...base,
        state,
        hostname: st.host,
        os: st.os ?? st.kernel,
        uptimeSeconds: st.uptimeSeconds,
        load,
        cpus,
        loadPerCpu,
        memoryPercent,
        swapPercent,
        disk,
        systemd: sample.init === 'systemd',
        failedUnits: sample.failedUnits,
        rebootRequired: sample.reboot.required,
        rebootReasons: sample.reboot.reasons,
        clockSkewSeconds: skew,
        unsupported: unsupported || undefined,
        problems,
    }
}

/** The row of a host that could not be read */
export function errorRow (base: { host: string, target: string, profileId?: string, ms: number }, kind: FleetErrorKind, message: string): FleetRow {
    return { ...base, state: kind, error: message, systemd: false, rebootReasons: [], problems: [] }
}

export function isFailure (r: FleetRow): boolean {
    return r.state !== 'ok' && r.state !== 'warning' && r.state !== 'critical'
}

const STATE_ORDER: Record<FleetState, number> = { unreachable: 0, auth: 0, timeout: 0, error: 0, critical: 1, warning: 2, ok: 3, cancelled: 4 }

/** How bad the worst number is (0–1+), to order hosts of the same state */
function badness (r: FleetRow): number {
    return Math.max(
        (r.disk?.percent ?? 0) / 100,
        (r.memoryPercent ?? 0) / 100,
        (r.swapPercent ?? 0) / 100,
        (r.loadPerCpu ?? 0) / FLEET_LIMITS.loadPerCpu[1],
        Math.abs(r.clockSkewSeconds ?? 0) / FLEET_LIMITS.clockSeconds[1],
    )
}

/**
 * Worst first: hosts that could not be read, then critical, warning, ok (cancelled last); within a
 * state, more critical problems, more problems, then the highest number; then by name.
 */
export function rankRows (rows: readonly FleetRow[]): FleetRow[] {
    const count = (r: FleetRow, lv: FleetLevel): number => r.problems.filter(p => p.level === lv).length
    return [...rows].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]
        || count(b, 'critical') - count(a, 'critical')
        || b.problems.length - a.problems.length
        || badness(b) - badness(a)
        || a.host.localeCompare(b.host))
}

/** Columns a character takes in a monospace font (CJK and Hangul are two wide) */
export function displayWidth (s: string): number {
    let w = 0
    for (const ch of s) {
        const c = ch.codePointAt(0)!
        w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
            || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
            || (c >= 0x1f300 && c <= 0x1faff)
            ? 2 : 1
    }
    return w
}

function pad (s: string, width: number, right = false): string {
    const fill = ' '.repeat(Math.max(0, width - displayWidth(s)))
    return right ? fill + s : s + fill
}

function cut (s: string, max: number): string {
    if (displayWidth(s) <= max) {
        return s
    }
    let out = ''
    for (const ch of s) {
        if (displayWidth(out + ch) > max - 3) {
            break
        }
        out += ch
    }
    return `${out}...`
}

/** " !" for a warning, " !!" for critical */
function mark (r: FleetRow, field: FleetField): string {
    const p = r.problems.find(x => x.field === field)
    return p ? (p.level === 'critical' ? ' !!' : ' !') : ''
}

export function stateLabel (s: FleetState): string {
    switch (s) {
        case 'unreachable': return t('unreachable')
        case 'auth': return t('auth failed')
        case 'timeout': return t('timed out')
        case 'error': return t('error')
        case 'cancelled': return t('cancelled')
        case 'critical': return t('critical')
        case 'warning': return t('warning')
        default: return t('ok')
    }
}

/** One line per host for a picker: "load 0.52/4 · mem 54% · / 71% · 2 failed" */
export function rowSummary (r: FleetRow): string {
    if (r.error) {
        return r.error
    }
    return [
        r.loadPerCpu !== undefined ? t('load {0}/{1}', r.load!.toFixed(2), r.cpus!) : undefined,
        r.memoryPercent !== undefined ? t('mem {0}%', r.memoryPercent) : undefined,
        r.disk ? `${r.disk.mount} ${r.disk.percent}%` : undefined,
        r.failedUnits?.length ? t('{0} failed', r.failedUnits.length) : undefined,
        r.rebootRequired ? t('reboot') : undefined,
        r.clockSkewSeconds ? t('clock {0}', formatSkew(r.clockSkewSeconds)) : undefined,
    ].filter(Boolean).join(' · ')
}

/** The read-only report: summary, aligned table (worst first, marks on bad values), then details */
export function formatFleetTable (rows: readonly FleetRow[], when = new Date(), locale?: string): string {
    const ranked = rankRows(rows)
    const count = (f: (r: FleetRow) => boolean): number => rows.filter(f).length
    const failed = count(isFailure)
    const summary = [
        rows.length === 1 ? t('1 host') : t('{0} hosts', rows.length),
        failed ? t('{0} not reached', failed) : undefined,
        count(r => r.state === 'critical') ? t('{0} critical', count(r => r.state === 'critical')) : undefined,
        count(r => r.state === 'warning') ? t('{0} warning', count(r => r.state === 'warning')) : undefined,
        t('{0} ok', count(r => r.state === 'ok')),
    ].filter(Boolean).join(' · ')
    const lines = [`${t('Fleet overview')} — ${when.toLocaleString(locale)}`, summary, '']

    const header = [t('Host'), t('State'), t('OS'), t('Uptime'), t('Load/CPUs'), t('Memory'), t('Swap'), t('Fullest disk'), t('Failed units'), t('Reboot'), t('Clock')]
    const right = [false, false, false, true, true, true, true, false, true, false, true]
    const table: string[][] = ranked.map(r => {
        const name = cut(r.host, 28)
        if (r.error !== undefined) {
            return [name, stateLabel(r.state), `— ${r.error.split('\n')[0]}`]
        }
        return [
            name,
            stateLabel(r.state),
            cut(r.os ?? '?', 26),
            r.uptimeSeconds !== undefined ? formatUptime(r.uptimeSeconds) : '?',
            r.loadPerCpu !== undefined ? `${r.load!.toFixed(2)}/${r.cpus}${mark(r, 'load')}` : '?',
            r.memoryPercent !== undefined ? `${r.memoryPercent}%${mark(r, 'memory')}` : '?',
            r.swapPercent !== undefined ? `${r.swapPercent}%${mark(r, 'swap')}` : r.memoryPercent !== undefined ? t('none') : '?',
            r.disk ? `${cut(r.disk.mount, 16)} ${r.disk.percent}%${mark(r, 'disk')}` : '?',
            r.failedUnits ? `${r.failedUnits.length}${r.failedUnits.length ? ' !' : ''}` : r.systemd ? '?' : '-',
            r.rebootRequired ? `${t('yes')} !` : t('no'),
            r.clockSkewSeconds !== undefined ? `${r.clockSkewSeconds === 0 ? '0s' : formatSkew(r.clockSkewSeconds)}${mark(r, 'clock')}` : '?',
        ]
    })
    // Error rows span the columns after State, so they don't widen the others
    const widths = header.map((h, i) => Math.max(displayWidth(h), ...table.filter(c => c.length === header.length || i < 2).map(c => displayWidth(c[i] ?? ''))))
    const render = (cells: string[]): string => cells.map((c, i) => (i === cells.length - 1 && !right[i] ? c : pad(c, widths[i], right[i] && cells.length === header.length))).join('  ').trimEnd()
    lines.push(render(header), widths.map(w => '-'.repeat(w)).join('  '), ...table.map(render))
    lines.push('', t('!! critical, ! warning. Limits: disk {0}/{1}%, memory {2}/{3}%, swap {4}/{5}%, load per CPU {6}/{7}, clock {8}/{9}s; a failed unit or a pending reboot is a warning. - = no systemd.',
        FLEET_LIMITS.disk[0], FLEET_LIMITS.disk[1], FLEET_LIMITS.memory[0], FLEET_LIMITS.memory[1], FLEET_LIMITS.swap[0], FLEET_LIMITS.swap[1],
        FLEET_LIMITS.loadPerCpu[0], FLEET_LIMITS.loadPerCpu[1], FLEET_LIMITS.clockSeconds[0], FLEET_LIMITS.clockSeconds[1]))

    const details = ranked.filter(r => r.problems.length || r.error !== undefined || r.unsupported)
    if (details.length) {
        lines.push('', `## ${t('Details')}`)
        for (const r of details) {
            lines.push('', `${r.host} (${r.target}) — ${stateLabel(r.state)}`)
            if (r.error !== undefined) {
                lines.push(...r.error.split('\n').map(l => `  ${l}`))
            }
            lines.push(...r.problems.map(p => `  ${p.level === 'critical' ? '!!' : '! '} ${p.text}`))
            if (r.unsupported) {
                lines.push(`  ${t('No Linux /proc on this server: load, memory and uptime are unknown.')}`)
            }
        }
    }
    return `${lines.join('\n')}\n`
}

/** What `readHost` needs of an SshConnection (a fake in the unit tests) */
export interface FleetConnection {
    readonly state: string
    connect (signal?: AbortSignal): Promise<void>
    exec (command: string, opts: { signal?: AbortSignal, maxBytes?: number, stdin?: Uint8Array }): Promise<{ code: number | null, stdout: Buffer, stderr: string }>
    unref (): void
}

const MAX_OUTPUT = 4 * 1024 * 1024
/** For the script once connected (a hung NFS mount can stall `df`); connecting has its own timeout */
export const FLEET_SCRIPT_TIMEOUT_MS = 20000

/**
 * One host: takes a connection reference, connects if needed, runs the script and summarizes it.
 * Never throws: a failure (auth, timeout, unreachable, cancelled…) becomes the row's state.
 */
export async function readHost (
    profile: Pick<HostProfile, 'id' | 'name' | 'user' | 'host' | 'port'>, acquire: () => FleetConnection, signal: AbortSignal,
    opts: { scriptTimeoutMs?: number, onError?: (e: unknown) => void } = {},
): Promise<FleetRow> {
    const started = Date.now()
    const base = { host: profile.name, target: describeProfile(profile), profileId: profile.id }
    const timeoutMs = opts.scriptTimeoutMs ?? FLEET_SCRIPT_TIMEOUT_MS
    const local = new AbortController()
    const onAbort = (): void => local.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    let timedOut = false
    let timer: NodeJS.Timeout | undefined
    let conn: FleetConnection | undefined
    try {
        conn = acquire()
        if (conn.state !== 'connected') {
            await conn.connect(local.signal)
        }
        timer = setTimeout(() => {
            timedOut = true
            local.abort()
        }, timeoutMs)
        const sent = Date.now()
        const r = await conn.exec('sh -s', { signal: local.signal, maxBytes: MAX_OUTPUT, stdin: Buffer.from(FLEET_SCRIPT) })
        const received = Date.now()
        let sample: FleetSample
        try {
            sample = parseFleet(r.stdout.toString('utf8'))
        } catch {
            throw new Error(r.stderr.trim() || t('The server did not run the status script (exit code {0})', String(r.code)))
        }
        return summarizeHost({ ...base, ms: received - started }, sample, sent, received)
    } catch (e) {
        const kind = classifyError(e, { timedOut, cancelled: signal.aborted })
        const message = kind === 'cancelled' ? t('cancelled') : timedOut ? t('No answer from the script within {0} seconds', timeoutMs / 1000) : errorMessage(e)
        if (kind !== 'cancelled') {
            opts.onError?.(e)
        }
        return errorRow({ ...base, ms: Date.now() - started }, kind, message)
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        conn?.unref()
    }
}

export interface HostSelection {
    all?: boolean
    /** Group paths ("Prod/Web" includes "Prod/Web/EU") */
    groups?: string[]
    /** Profile ids */
    ids?: string[]
}

/** The hosts of a picker selection, in the order of `hosts`, each once */
export function selectHosts (hosts: readonly HostProfile[], sel: HostSelection): HostProfile[] {
    const groups = (sel.groups ?? []).map(g => normalizeGroup(g)).filter((g): g is string => !!g)
    const ids = new Set(sel.ids ?? [])
    return hosts.filter(h => {
        if (sel.all || ids.has(h.id)) {
            return true
        }
        const g = normalizeGroup(h.group)
        return !!g && groups.some(x => g === x || g.startsWith(`${x}/`))
    })
}

/** Group paths with their host counts (sub-groups included), for the picker */
export function groupCounts (hosts: readonly HostProfile[]): { group: string, count: number }[] {
    const counts = new Map<string, number>()
    for (const h of hosts) {
        const parts = normalizeGroup(h.group)?.split('/') ?? []
        for (let i = 1; i <= parts.length; i++) {
            const key = parts.slice(0, i).join('/')
            counts.set(key, (counts.get(key) ?? 0) + 1)
        }
    }
    return [...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([group, count]) => ({ group, count }))
}
