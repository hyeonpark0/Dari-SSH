/**
 * systemd timers on a server through its own systemctl (nothing is installed): next / last run and
 * time left (`systemctl list-timers`, plain columns cut at the header's positions, since older
 * systemd has no `-o json`), the schedule, enabled / active state and the unit each one activates
 * (`systemctl show`), and how that unit's last run ended. Changes (start / stop / enable / disable
 * the timer, run its service now) go through systemctl like services do (see systemd.ts).
 * No `vscode` import (unit tested).
 */
import { shellQuote } from '../core/util'
import { isUnitName, SystemctlCommand } from './systemd'

/** How the activated unit's last run went */
export interface TimerService {
    /** "backup.service" */
    unit: string
    description: string
    /** active, inactive, failed, activating… */
    active: string
    sub: string
    /** success, exit-code, signal, timeout… ('' when unknown) */
    result: string
    /** Exit status of the last main process (0 when it never ran) */
    status?: number
    /** "Mon 2026-11-16 01:25:04 UTC" in the server's time zone, when it ran since boot */
    lastStart?: string
    lastExit?: string
}

export interface Timer {
    /** "apt-daily.timer" */
    unit: string
    description: string
    /** loaded, not-found, masked… */
    load: string
    /** active (waiting / running / elapsed), inactive (dead), failed */
    active: string
    sub: string
    /** enabled, disabled, static, masked, indirect… or '' when unknown */
    enabled: string
    /** The unit it starts, "apt-daily.service" ('' when unknown) */
    activates: string
    /** As in the unit file: "OnCalendar=*-*-* 06,18:00:00", "OnBootSec=15min", "OnUnitActiveSec=1d" */
    schedules: string[]
    /** Persistent=yes: a run missed while the server was off happens at the next boot */
    persistent: boolean
    /** From list-timers, in the server's own format; undefined when there is none ("-" / "n/a") */
    next?: string
    left?: string
    last?: string
    passed?: string
    service?: TimerService
}

export type TimersProblem = 'missing' | 'notrunning' | 'failed'

export interface TimerList {
    uid: number
    timers: Timer[]
    /** No list: no systemctl, systemd not running (containers, WSL1, Alpine), or systemctl failed */
    problem?: TimersProblem
    /** What systemctl said when it failed */
    error?: string
}

export const TIMERS_MARKER = '@@dari-timers 1'

const TIMER_PROPS = 'Id,Description,LoadState,ActiveState,SubState,UnitFileState,Unit,TimersCalendar,TimersMonotonic,Persistent'
const SERVICE_PROPS = 'Id,Description,ActiveState,SubState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp'

/**
 * Sent on stdin of `sh -s`, so the login shell does not matter. The timers systemd has loaded
 * (list-timers, with its header for the column positions), the timer unit files (installed but
 * never loaded ones too), the properties of every timer, then of the units they activate.
 * Unit names come from systemd itself; globbing is off, so they are passed as they are.
 */
export function timersScript (systemctl: SystemctlCommand): string {
    // Older systemd marks not-found units with ● even with --plain
    const firstUnit = `awk '{ if ($1 == "●" || $1 == "*") print $2; else print $1 }'`
    return [
        'LC_ALL=C; export LC_ALL',
        `echo '${TIMERS_MARKER}'`,
        'echo "@@uid $(id -u)"',
        "command -v systemctl >/dev/null 2>&1 || { echo '@@missing'; exit 0; }",
        "[ -d /run/systemd/system ] || { echo '@@notrunning'; exit 0; }",
        'set -f',
        "echo '@@list'",
        `${systemctl} list-timers --all --full --no-pager 2>&1`,
        'echo "@@list-exit $?"',
        "echo '@@files'",
        `F=$(${systemctl} list-unit-files --type=timer --no-legend --no-pager 2>/dev/null)`,
        'printf \'%s\\n\' "$F"',
        `U=$( { printf '%s\\n' "$F" | ${firstUnit}; ${systemctl} list-units --type=timer --all --plain --no-legend --no-pager 2>/dev/null | ${firstUnit}; } | grep '\\.timer$' | grep -v '@\\.timer$' | sort -u)`,
        "echo '@@show'",
        'T=',
        `[ -n "$U" ] && T=$(${systemctl} show -p ${TIMER_PROPS} $U 2>/dev/null)`,
        'printf \'%s\\n\' "$T"',
        "echo '@@services'",
        `S=$(printf '%s\\n' "$T" | sed -n 's/^Unit=//p' | sort -u)`,
        `[ -n "$S" ] && ${systemctl} show -p ${SERVICE_PROPS} $S 2>/dev/null`,
        "echo '@@end'",
        '',
    ].join('\n')
}

const TIMER = /^[A-Za-z0-9_][A-Za-z0-9:_.@\\-]*\.timer$/

export function isTimerName (s: string): boolean {
    return TIMER.test(s) && !s.includes('@.')
}

/** "-" (newer systemd) and "n/a" (older) mean none */
function cell (s: string | undefined): string | undefined {
    const v = s?.trim()
    return v && v !== '-' && v !== 'n/a' ? v : undefined
}

interface ListRow { next?: string, left?: string, last?: string, passed?: string, unit: string, activates?: string }

/**
 * The table of `systemctl list-timers` cut at the header's column positions: the times have
 * spaces in them ("Mon 2026-11-16 06:31:31 UTC", "5h 7min left"), but each column starts where its
 * header word does.
 */
export function parseListTimers (lines: string[]): ListRow[] {
    const header = lines.findIndex(l => /^NEXT\s+LEFT\s/.test(l))
    if (header < 0) {
        return []
    }
    const cols: { name: string, start: number }[] = []
    for (const m of lines[header].matchAll(/\S+/g)) {
        cols.push({ name: m[0], start: m.index! })
    }
    const rows: ListRow[] = []
    for (const line of lines.slice(header + 1)) {
        if (!line.trim() || /^\d+ timers? listed/.test(line)) {
            break
        }
        const get: Record<string, string | undefined> = {}
        cols.forEach((c, i) => {
            get[c.name] = cell(line.slice(c.start, i + 1 < cols.length ? cols[i + 1].start : undefined))
        })
        const unit = get.UNIT
        if (unit && isTimerName(unit)) {
            rows.push({ next: get.NEXT, left: get.LEFT, last: get.LAST, passed: get.PASSED, unit, activates: get.ACTIVATES })
        }
    }
    return rows
}

/** `systemctl show` of several units: blocks separated by blank lines, properties in any order */
export function parseShow (lines: string[]): Map<string, string>[] {
    const out: Map<string, string>[] = []
    let cur: Map<string, string> | undefined
    for (const line of lines) {
        const eq = line.indexOf('=')
        if (!line.trim() || eq < 1) {
            cur = undefined
            continue
        }
        if (!cur) {
            cur = new Map()
            out.push(cur)
        }
        const key = line.slice(0, eq)
        const value = line.slice(eq + 1)
        // TimersMonotonic / TimersCalendar repeat, one line per setting
        cur.set(key, cur.has(key) && key.startsWith('Timers') ? `${cur.get(key)}\n${value}` : value)
    }
    return out
}

/**
 * `{ OnCalendar=*-*-* 06,18:00:00 ; next_elapse=… }` → "OnCalendar=*-*-* 06,18:00:00";
 * `{ OnBootUSec=15min ; next_elapse=… }` → "OnBootSec=15min" (the name in unit files)
 */
export function parseSchedules (calendar: string | undefined, monotonic: string | undefined): string[] {
    const out: string[] = []
    for (const value of [calendar, monotonic]) {
        for (const line of (value ?? '').split('\n')) {
            const m = /^\{\s*(\w+)=(.*?)\s*;\s*next_elapse=/.exec(line.trim())
            if (m) {
                out.push(`${m[1].replace(/USec$/, 'Sec')}=${m[2]}`)
            }
        }
    }
    // Monotonic ones come newest first: show them in a stable order
    const order = ['OnCalendar', 'OnActiveSec', 'OnBootSec', 'OnStartupSec', 'OnUnitActiveSec', 'OnUnitInactiveSec']
    const rank = (s: string): number => {
        const i = order.indexOf(s.slice(0, s.indexOf('=')))
        return i < 0 ? order.length : i
    }
    return out.sort((a, b) => rank(a) - rank(b))
}

/** The activated unit's last run needs a look: it failed, or ended with something else than success */
export function serviceFailed (s: TimerService | undefined): boolean {
    return !!s && (s.active === 'failed' || (s.result !== '' && s.result !== 'success'))
}

/** A service whose last run failed first, then systemd's order (next run first), then the unloaded ones by name */
function rank (t: Timer, listed: Map<string, number>): number {
    return serviceFailed(t.service) ? -1 : listed.get(t.unit) ?? Number.MAX_SAFE_INTEGER
}

export function parseTimerList (stdout: string): TimerList {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(TIMERS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const out: TimerList = { uid: -1, timers: [] }
    let section = ''
    const sections: Record<string, string[]> = { '@@list': [], '@@files': [], '@@show': [], '@@services': [] }
    for (const line of lines.slice(start + 1)) {
        if (line.startsWith('@@')) {
            const [tag, ...rest] = line.split(' ')
            if (tag === '@@uid') {
                out.uid = Number(rest[0])
            } else if (tag === '@@missing' || tag === '@@notrunning') {
                out.problem = tag.slice(2) as TimersProblem
                return out
            } else if (tag === '@@list-exit' && rest[0] !== '0') {
                out.problem = 'failed'
                out.error = sections['@@list'].join('\n').trim()
                return out
            }
            section = tag
            continue
        }
        sections[section]?.push(line)
    }
    const rows = parseListTimers(sections['@@list'])
    const listed = new Map(rows.map((r, i) => [r.unit, i]))
    const files = new Map<string, string>()
    for (const line of sections['@@files']) {
        const [unit, state] = line.trim().split(/\s+/)
        if (unit && state && isTimerName(unit)) {
            files.set(unit, state)
        }
    }
    const services = new Map<string, TimerService>()
    for (const p of parseShow(sections['@@services'])) {
        const unit = p.get('Id')
        if (!unit) {
            continue
        }
        const status = p.has('ExecMainStatus') ? Number(p.get('ExecMainStatus')) : NaN
        services.set(unit, {
            unit,
            description: p.get('Description') ?? '',
            active: p.get('ActiveState') ?? '',
            sub: p.get('SubState') ?? '',
            result: p.get('Result') ?? '',
            status: Number.isFinite(status) ? status : undefined,
            lastStart: cell(p.get('ExecMainStartTimestamp')),
            lastExit: cell(p.get('ExecMainExitTimestamp')),
        })
    }
    const byUnit = new Map<string, Timer>()
    for (const p of parseShow(sections['@@show'])) {
        const unit = p.get('Id') ?? ''
        const load = p.get('LoadState') ?? ''
        if (!isTimerName(unit) || load === 'not-found') {
            continue
        }
        const activates = p.get('Unit') ?? ''
        byUnit.set(unit, {
            unit,
            description: p.get('Description') ?? '',
            load,
            active: p.get('ActiveState') ?? '',
            sub: p.get('SubState') ?? '',
            enabled: p.get('UnitFileState') || files.get(unit) || '',
            activates,
            schedules: parseSchedules(p.get('TimersCalendar'), p.get('TimersMonotonic')),
            persistent: p.get('Persistent') === 'yes',
            service: services.get(activates),
        })
    }
    // Listed but without properties (show failed): what list-timers knows
    for (const r of rows) {
        const t = byUnit.get(r.unit) ?? {
            unit: r.unit, description: '', load: 'loaded', active: 'active', sub: '', enabled: files.get(r.unit) ?? '',
            activates: r.activates ?? '', schedules: [], persistent: false, service: services.get(r.activates ?? ''),
        }
        byUnit.set(r.unit, { ...t, next: r.next, left: r.left, last: r.last, passed: r.passed, activates: t.activates || r.activates || '' })
    }
    out.timers = [...byUnit.values()].sort((a, b) => rank(a, listed) - rank(b, listed) || a.unit.localeCompare(b.unit, undefined, { sensitivity: 'base' }))
    return out
}

/** "apt-daily.timer" → "apt-daily" */
export function shortTimerName (unit: string): string {
    return unit.replace(/\.timer$/, '')
}

/** The activated unit, when it is a service we can start, show and follow ('' otherwise) */
export function activatedService (t: Timer): string {
    return isUnitName(t.activates) ? t.activates : ''
}

function checkTimer (unit: string): string {
    if (!isTimerName(unit)) {
        throw new Error(`not a timer name: ${unit}`)
    }
    return shellQuote(unit)
}

export type TimerAction = 'start' | 'stop' | 'enable' | 'disable'

export function timerActionCommand (systemctl: SystemctlCommand, action: TimerAction, unit: string): string {
    return `${systemctl} ${action} ${checkTimer(unit)}`
}

/** Typed into an SSH terminal when sudo needs a password: sudo asks there */
export function terminalTimerActionCommand (action: TimerAction, unit: string): string {
    return `sudo systemctl ${action} ${checkTimer(unit)}`
}

/** The timer's unit file and the activated service's, one after the other (as systemctl cat prints them) */
export function timerCatCommand (t: Timer): string {
    const service = activatedService(t)
    return `systemctl cat --no-pager ${checkTimer(t.unit)}${service ? ` ${shellQuote(service)}` : ''} 2>&1`
}
