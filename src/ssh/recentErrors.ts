/**
 * Recent errors of a server: the error-level log messages (emerg, alert, crit, err) of the last hour,
 * 24 hours or 7 days, grouped by where they come from (systemd unit, else syslog identifier, kernel).
 * Read from the systemd journal (`journalctl -p err -o json`), else /var/log/syslog,
 * /var/log/messages (BusyBox syslogd writes the severity, e.g. `user.err`; other formats are matched
 * by words like "error" or "failed") or BusyBox `logread`; kernel messages are in the journal, else
 * read with `dmesg -r`. Only reads; the system log usually needs root or the adm / systemd-journal
 * group, so passwordless `sudo -n` is used when allowed (never a password prompt). Nothing is
 * installed. No `vscode` import (unit tested).
 */
import { Clock, parseTime, tzMinutes } from './loginHistory'

export const ERRORS_MARKER = '@@dari-errors 1'

/** Newest messages read at most (from the journal or a log file, and from dmesg) */
export const ERRORS_LIMIT = 5000

/** Time ranges offered, in hours */
export const ERROR_WINDOWS = [1, 24, 168] as const
export const DEFAULT_WINDOW = 24

/** Journal fields sent back (systemd 236+; older ones send all fields) */
const JOURNAL_FIELDS = '_SYSTEMD_UNIT,UNIT,SYSLOG_IDENTIFIER,_COMM,_PID,PRIORITY,MESSAGE,_TRANSPORT'
/** BusyBox syslogd's "facility.level" after the host name */
const SEVERITY_FORMAT = '^[A-Z][a-z][a-z] [ 0-9][0-9] [0-9:]{8} [^ ]+ [a-z0-9]+[.](emerg|alert|crit|err|warn|warning|notice|info|debug) '
const SEVERITY_ERRORS = ' [a-z0-9]+[.](emerg|panic|alert|crit|err|error) '
/** Logs without a severity: lines that look like errors */
const ERROR_WORDS = 'error|fail|fatal|crit|panic|segfault|out of memory|oom-kill|emerg'

/** Sent on stdin of `sh -s` */
export function errorsScript (hours: number = DEFAULT_WINDOW): string {
    const seconds = Math.max(60, Math.round(hours * 3600))
    const limit = String(ERRORS_LIMIT)
    return [
        'export LC_ALL=C',
        `echo '${ERRORS_MARKER}'`,
        `U=$(id -u); N=$(date +%s); S=$((N - ${seconds}))`,
        'echo "@@uid $U"; echo "@@now $N"; echo "@@since $S"; echo "@@tz $(date +%z)"',
        `echo '@@hours ${hours}'; echo '@@limit ${limit}'`,
        'SUDO=; [ "$U" != 0 ] && command -v sudo >/dev/null 2>&1 && SUDO=1',
        'D=',
        'if command -v journalctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
        '  J=',
        // without access journalctl shows only the account's own messages, so look at the system journal file
        '  R=; for f in /var/log/journal/*/system.journal /run/log/journal/*/system.journal; do [ -r "$f" ] && R=1; done',
        '  if [ "$U" = 0 ] || [ -n "$R" ]; then J=journalctl',
        '  elif [ -n "$SUDO" ] && E=$(sudo -n journalctl -n 0 -q 2>&1); then J="sudo -n journalctl"',
        "  else echo '@@denied journal'; [ -n \"$SUDO\" ] && echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"",
        '  fi',
        '  if [ -n "$J" ]; then',
        "    echo '@@source journal'; [ \"$J\" = journalctl ] || echo '@@via sudo'",
        `    O=; $J -o json --output-fields=MESSAGE -n 0 -q --no-pager >/dev/null 2>&1 && O=--output-fields=${JOURNAL_FIELDS}`,
        `    echo '@@json'; $J -p err --since "@$S" -n ${limit} -o json $O -q --no-pager 2>/dev/null`,
        '    D=journal',
        '  fi',
        'fi',
        'if [ -z "$D" ]; then',
        '  for f in /var/log/syslog /var/log/messages; do',
        '    [ -e "$f" ] || continue',
        '    if [ -r "$f" ]; then C=cat',
        '    elif [ -n "$SUDO" ] && E=$(sudo -n cat /dev/null 2>&1); then C="sudo -n cat"',
        "    else echo \"@@denied $f\"; [ -n \"$SUDO\" ] && echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"; continue",
        '    fi',
        "    echo \"@@source $f\"; [ \"$C\" = cat ] || echo '@@via sudo'",
        `    if { if [ "$C" = cat ]; then tail -n 200 "$f"; else $C "$f" | tail -n 200; fi; } 2>/dev/null | grep -qE '${SEVERITY_FORMAT}'; then echo '@@format severity'; G='-E'; P='${SEVERITY_ERRORS}'`,
        `    else echo '@@format keyword'; G='-iE'; P='${ERROR_WORDS}'; fi`,
        `    echo '@@lines'; { [ -e "$f.1" ] && $C "$f.1"; $C "$f"; } 2>/dev/null | grep $G "$P" | tail -n ${limit}`,
        '    D=file; break',
        '  done',
        'fi',
        'if [ -z "$D" ] && command -v logread >/dev/null 2>&1 && logread >/dev/null 2>&1; then',
        `  echo '@@source logread'; echo '@@format severity'; echo '@@lines'; logread 2>/dev/null | grep -E '${SEVERITY_ERRORS}' | tail -n ${limit}`,
        '  D=logread',
        'fi',
        // the journal has the kernel's messages; otherwise the kernel ring buffer
        'if [ "$D" != journal ] && command -v dmesg >/dev/null 2>&1; then',
        '  if K=$(dmesg -r 2>&1); then echo \'@@kernel dmesg\'',
        '  elif KE=$K; [ -n "$SUDO" ] && K=$(sudo -n dmesg -r 2>&1); then echo \'@@kernel dmesg\'; echo \'@@kvia sudo\'',
        "  else echo '@@denied dmesg'; echo \"@@kerr $(printf '%s' \"$KE\" | head -n 1)\"; [ -n \"$SUDO\" ] && echo \"@@ksudoerr $(printf '%s' \"$K\" | head -n 1)\"; K=",
        '  fi',
        // only emerg..err: the level is the priority modulo 8
        `  [ -n "$K" ] && { echo "@@uptime $(cut -d' ' -f1 /proc/uptime 2>/dev/null)"; echo '@@dmesg'; printf '%s\\n' "$K" | awk -F'[<>]' '$2 != "" && $2 % 8 < 4' | tail -n ${limit}; }`,
        'fi',
        "echo '@@end'",
        '',
    ].join('\n')
}

/** 0 emerg, 1 alert, 2 crit, 3 err */
export type Priority = 0 | 1 | 2 | 3

export interface ErrorEntry {
    /** Epoch ms */
    time?: number
    /** systemd unit, else syslog identifier; "kernel" for the kernel */
    source: string
    /** The systemd unit, when the message is from one (follow its journal) */
    unit?: string
    kernel: boolean
    priority?: Priority
    message: string
    /** Text line for the report: time, identifier and message */
    line: string
}

export interface ErrorGroup {
    source: string
    unit?: string
    kernel: boolean
    count: number
    /** Epoch ms of the newest message */
    last?: number
    /** The newest message */
    message: string
    /** The most severe priority seen */
    priority?: Priority
    /** All its lines, oldest first */
    lines: string[]
}

export type ErrorLogSource = 'journal' | 'logread' | string

export interface RecentErrors {
    uid: number
    /** Epoch ms on the server */
    now: number
    /** Epoch ms, start of the time range */
    since: number
    hours: number
    /** Where the messages were read from; undefined: nowhere readable */
    source?: ErrorLogSource
    viaSudo: boolean
    /** severity: the log has it (journal, BusyBox); keyword: lines that look like errors */
    format?: 'severity' | 'keyword'
    kernel: {
        /** journal (in the messages), dmesg, or undefined: not readable */
        source?: 'journal' | 'dmesg'
        viaSudo: boolean
        /** dmesg's error when it is not readable */
        error?: string
        /** sudo's error, when it was tried */
        sudoError?: string
    }
    /** Messages in the range */
    total: number
    /** The limit was reached: only the newest messages were counted */
    truncated: boolean
    limit: number
    /** Most messages first */
    groups: ErrorGroup[]
    /** Logs that exist but could not be read (no root, no adm group, sudo wants a password) */
    denied: string[]
    sudoError?: string
}

const SEVERITIES: Record<string, Priority> = { emerg: 0, panic: 0, alert: 1, crit: 2, err: 3, error: 3 }

function pad (n: number, width = 2): string {
    return String(n).padStart(width, '0')
}

/** Epoch ms → "2026-11-15T16:49:47+0900" in the server's time zone */
export function isoTime (ms: number | undefined, tz: number): string {
    if (ms === undefined) {
        return '????-??-??T??:??:??'
    }
    const d = new Date(ms + tz * 60000)
    const off = Math.abs(tz)
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}` +
        `${tz < 0 ? '-' : '+'}${pad(Math.floor(off / 60))}${pad(off % 60)}`
}

/** A journal field: a string, an array of bytes (not UTF-8), or several values */
function field (v: unknown): string | undefined {
    if (typeof v === 'string') {
        return v
    }
    if (Array.isArray(v)) {
        if (v.every(x => typeof x === 'number')) {
            return Buffer.from(v as number[]).toString('utf8')
        }
        return field(v[0])
    }
    return undefined
}

/** Units that stand for a whole login session or user manager: group by program instead */
function isGroupingUnit (unit: string | undefined): unit is string {
    return !!unit && !unit.endsWith('.scope') && !/^user@\d+\.service$/.test(unit) && !/^user-\d+\.slice$/.test(unit)
}

function priority (v: string | undefined): Priority | undefined {
    const n = Number(v)
    return v !== undefined && v !== '' && Number.isInteger(n) && n >= 0 && n <= 3 ? n as Priority : undefined
}

/** `journalctl -o json` lines */
export function parseJournalJson (lines: string[], tz: number): ErrorEntry[] {
    const out: ErrorEntry[] = []
    for (const raw of lines) {
        if (!raw.startsWith('{')) {
            continue
        }
        let j: Record<string, unknown>
        try {
            j = JSON.parse(raw) as Record<string, unknown>
        } catch {
            continue
        }
        const us = Number(field(j.__REALTIME_TIMESTAMP))
        const time = Number.isFinite(us) && us > 0 ? Math.floor(us / 1000) : undefined
        const message = (field(j.MESSAGE) ?? '').replace(/\s+$/, '')
        const kernel = field(j._TRANSPORT) === 'kernel'
        const own = field(j._SYSTEMD_UNIT)
        // systemd itself (init.scope) logs about a unit with UNIT=, like journalctl -u shows it
        const about = own === 'init.scope' ? field(j.UNIT) : undefined
        const found = kernel ? undefined : about ?? own
        const unit = isGroupingUnit(found) ? found : undefined
        const ident = field(j.SYSLOG_IDENTIFIER) ?? field(j._COMM)
        // a service's stdout / stderr goes by its unit; syslog messages by the program's name (a
        // command run over SSH without logind is in ssh.service, a short-lived one may have no unit)
        const byUnit = !!unit && (about !== undefined || field(j._TRANSPORT) === 'stdout' || !ident)
        const source = kernel ? 'kernel' : byUnit ? unit! : ident ?? unit ?? 'unknown'
        const pid = field(j._PID)
        const who = kernel ? 'kernel' : `${ident ?? source}${pid ? `[${pid}]` : ''}`
        out.push({
            time, source, unit, kernel,
            priority: priority(field(j.PRIORITY)), message,
            line: `${isoTime(time, tz)} ${who}: ${message.replace(/\n/g, '\n    ')}`,
        })
    }
    return out
}

/** "host ident[pid]: message", "host user.err ident: message" after the time */
const SYSLOG_REST = /^\s*(\S+)\s+(?:([a-z0-9]+)\.([a-z]+)\s+)?([^\s:[]+)(?:\[(\d+)\])?:\s?(.*)$/

/** Lines of /var/log/syslog, /var/log/messages or logread */
export function parseSyslog (lines: string[], clock: Clock): ErrorEntry[] {
    const out: ErrorEntry[] = []
    for (const line of lines) {
        if (!line.trim()) {
            continue
        }
        const [time, rest] = parseTime(clock, line)
        const m = SYSLOG_REST.exec(rest)
        if (!m) {
            out.push({ time, source: 'unknown', kernel: false, message: rest.trim(), line })
            continue
        }
        const [, , , level, ident, , message] = m
        const kernel = ident === 'kernel'
        out.push({ time, source: ident, kernel, priority: level ? SEVERITIES[level] : undefined, message: message.trim(), line })
    }
    return out
}

/** `dmesg -r`: "<3>[   12.345678] message"; `boot` is the boot time in epoch ms */
export function parseDmesg (lines: string[], boot: number | undefined, tz: number): ErrorEntry[] {
    const out: ErrorEntry[] = []
    for (const line of lines) {
        const m = /^<(\d+)>(?:\[\s*(\d+(?:\.\d+)?)\])?\s?(.*)$/.exec(line)
        if (!m) {
            continue
        }
        const level = Number(m[1]) & 7
        if (level > 3) {
            continue
        }
        const time = boot !== undefined && m[2] !== undefined ? Math.round(boot + Number(m[2]) * 1000) : undefined
        const message = m[3].trim()
        out.push({ time, source: 'kernel', kernel: true, priority: level as Priority, message, line: `${isoTime(time, tz)} kernel: ${message}` })
    }
    return out
}

export function groupErrors (entries: ErrorEntry[]): ErrorGroup[] {
    const groups = new Map<string, ErrorGroup>()
    const units = new Map<ErrorGroup, Set<string>>()
    const sorted = entries.map((e, i) => ({ e, i })).sort((a, b) => ((a.e.time ?? 0) - (b.e.time ?? 0)) || a.i - b.i).map(x => x.e)
    for (const e of sorted) {
        const key = `${e.kernel ? 'k' : 's'}|${e.source}`
        let g = groups.get(key)
        if (!g) {
            g = { source: e.source, kernel: e.kernel, count: 0, message: e.message, lines: [] }
            groups.set(key, g)
            units.set(g, new Set())
        }
        if (e.unit) {
            units.get(g)!.add(e.unit)
        }
        g.count++
        g.lines.push(e.line)
        if (e.time === undefined || g.last === undefined || e.time >= g.last) {
            g.last = e.time ?? g.last
            g.message = e.message
        }
        if (e.priority !== undefined && (g.priority === undefined || e.priority < g.priority)) {
            g.priority = e.priority
        }
    }
    for (const [g, u] of units) {
        g.unit = u.size === 1 ? [...u][0] : undefined
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || (b.last ?? 0) - (a.last ?? 0) || a.source.localeCompare(b.source))
}

function sections (lines: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>()
    let current: string[] | undefined
    for (const line of lines) {
        if (/^@@[a-z]+$/.test(line)) {
            current = []
            out.set(line.slice(2), current)
        } else if (/^@@[a-z]+ /.test(line)) {
            current = undefined
        } else if (current) {
            current.push(line)
        }
    }
    return out
}

export function parseRecentErrors (stdout: string): RecentErrors {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(ERRORS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start + 1)
    const values = (tag: string): string[] => body.filter(l => l.startsWith(`@@${tag} `)).map(l => l.slice(tag.length + 3).trim())
    const value = (tag: string): string | undefined => values(tag)[0]
    const s = sections(body)
    const nowSec = Number(value('now'))
    const clock: Clock = { now: Number.isFinite(nowSec) ? nowSec * 1000 : Date.now(), tz: tzMinutes(value('tz')) }
    const hours = Number(value('hours')) || DEFAULT_WINDOW
    const sinceSec = Number(value('since'))
    const since = Number.isFinite(sinceSec) && value('since') !== undefined ? sinceSec * 1000 : clock.now - hours * 3600000
    const limit = Number(value('limit')) || ERRORS_LIMIT
    const source = value('source')
    const format = source === 'journal' ? 'severity' : value('format') === 'keyword' ? 'keyword' : source ? 'severity' : undefined

    const raw = source === 'journal' ? s.get('json') ?? [] : s.get('lines') ?? []
    const read = source === 'journal' ? parseJournalJson(raw, clock.tz) : source ? parseSyslog(raw, clock) : []
    // the log files go back further than the range; tail cut them at the limit
    const inRange = read.filter(e => e.time === undefined || e.time >= since)
    let truncated = read.length >= limit && read.length === inRange.length

    const kernelSource = value('kernel') as 'dmesg' | undefined
    const entries = [...inRange]
    if (kernelSource === 'dmesg') {
        const up = Number(value('uptime'))
        const dmesgLines = s.get('dmesg') ?? []
        const kernel = parseDmesg(dmesgLines, Number.isFinite(up) && value('uptime') ? clock.now - up * 1000 : undefined, clock.tz)
            .filter(e => e.time === undefined || e.time >= since)
        entries.push(...kernel)
        truncated = truncated || (dmesgLines.length >= limit && kernel.length > 0)
    }
    const groups = groupErrors(entries)
    const denied = values('denied').filter(d => d !== 'dmesg')
    return {
        uid: Number(value('uid') ?? -1),
        now: clock.now,
        since,
        hours,
        source,
        viaSudo: body.includes('@@via sudo'),
        format,
        kernel: {
            source: source === 'journal' ? 'journal' : kernelSource,
            viaSudo: body.includes('@@kvia sudo'),
            error: values('denied').includes('dmesg') ? value('kerr') || 'not readable' : undefined,
            sudoError: value('ksudoerr') || undefined,
        },
        total: entries.length,
        truncated,
        limit,
        groups,
        denied,
        sudoError: value('sudoerr') || undefined,
    }
}
