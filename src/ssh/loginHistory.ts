/**
 * Login history of a server: who is logged in now (`who`), the recent logins (`last`, wtmp) and the
 * failed SSH logins of the last 7 days grouped by source address (the systemd journal, else
 * /var/log/auth.log, /var/log/secure or /var/log/messages, else `lastb`). Only reads; the failed
 * logins usually need root or the adm / systemd-journal group, so they are read with passwordless
 * `sudo -n` when the account cannot, and otherwise reported as not readable. Nothing is installed.
 * No `vscode` import (unit tested).
 */

export const LOGINS_MARKER = '@@dari-logins 1'

/** How far back failed logins are counted */
export const FAILED_DAYS = 7

/** Lines of sshd's log that are about a failed login (the rest is not sent back) */
const FAILED_PATTERN = 'Failed [a-z/-]+ for |[Ii]nvalid user |authenticating user |maximum authentication attempts|message repeated'

/** Sent on stdin of `sh -s` */
export const LOGINS_SCRIPT = [
    'export LC_ALL=C',
    `echo '${LOGINS_MARKER}'`,
    'U=$(id -u); N=$(date +%s); S=$((N - ' + String(FAILED_DAYS * 86400) + '))',
    'echo "@@uid $U"; echo "@@now $N"; echo "@@since $S"; echo "@@tz $(date +%z)"',
    'echo "@@client ${SSH_CONNECTION%% *}"',
    "echo '@@who'; who 2>&1",
    // util-linux and wtmpdb: full times, IP numbers, 50 lines; BusyBox knows no options
    "echo '@@last'; L=$(last -F -w -i -n 50 2>/dev/null) || L=$(last 2>&1 | head -n 60); printf '%s\\n' \"$L\"",
    `F='${FAILED_PATTERN}'`,
    'SUDO=; [ "$U" != 0 ] && command -v sudo >/dev/null 2>&1 && SUDO=1',
    'D=',
    'if command -v journalctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
    '  J=; JA="-t sshd -t sshd-session -t sshd-auth"',
    // without access journalctl shows only the account's own messages, so look at the system journal file
    '  R=; for f in /var/log/journal/*/system.journal /run/log/journal/*/system.journal; do [ -r "$f" ] && R=1; done',
    '  if [ "$U" = 0 ] || [ -n "$R" ]; then J=journalctl',
    '  elif [ -n "$SUDO" ] && E=$(sudo -n journalctl -n 0 -q 2>&1); then J="sudo -n journalctl"',
    "  else echo '@@denied journal'; [ -n \"$SUDO\" ] && echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"",
    '  fi',
    '  if [ -n "$J" ] && [ -n "$($J $JA -n 1 -q --no-pager 2>/dev/null)" ]; then',
    "    echo '@@source journal'; [ \"$J\" = journalctl ] || echo '@@via sudo'",
    "    echo '@@failed'; $J $JA --since \"@$S\" -o short-iso --no-pager -q 2>/dev/null | grep -E \"$F\" | tail -n 100000",
    '    D=1',
    '  fi',
    'fi',
    'if [ -z "$D" ]; then',
    '  for f in /var/log/auth.log /var/log/secure /var/log/messages; do',
    '    [ -e "$f" ] || continue',
    '    if [ -r "$f" ]; then C=cat',
    '    elif [ -n "$SUDO" ] && E=$(sudo -n true 2>&1); then C="sudo -n cat"',
    "    else echo \"@@denied $f\"; [ -n \"$SUDO\" ] && echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"; continue",
    '    fi',
    '    { [ -e "$f.1" ] && $C "$f.1"; $C "$f"; } 2>/dev/null | grep -q sshd || continue',
    "    echo \"@@source $f\"; [ \"$C\" = cat ] || echo '@@via sudo'",
    "    echo '@@failed'; { [ -e \"$f.1\" ] && $C \"$f.1\"; $C \"$f\"; } 2>/dev/null | grep sshd | grep -E \"$F\" | tail -n 100000",
    '    D=1; break',
    '  done',
    'fi',
    'if [ -z "$D" ] && [ -e /var/log/btmp ] && command -v lastb >/dev/null 2>&1; then',
    '  if [ -r /var/log/btmp ]; then B=lastb',
    '  elif [ -n "$SUDO" ] && E=$(sudo -n true 2>&1); then B="sudo -n lastb"',
    "  else echo '@@denied /var/log/btmp'; [ -n \"$SUDO\" ] && echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"; B=",
    '  fi',
    "  [ -n \"$B\" ] && { echo '@@source btmp'; [ \"$B\" = lastb ] || echo '@@via sudo'; echo '@@failed'; $B -F -w -i -n 20000 2>/dev/null; }",
    'fi',
    "echo '@@end'",
    '',
].join('\n')

export interface LoginSession {
    user: string
    tty: string
    from?: string
    /** Epoch ms */
    since?: number
    /** From the address this connection comes from */
    mine: boolean
    line: string
}

export interface LoginRecord {
    user: string
    tty: string
    from?: string
    /** Epoch ms */
    start?: number
    /** Epoch ms, when it ended normally */
    end?: number
    /** "still logged in", "crash", "down", "gone - no logout" */
    status?: string
    /** "00:05", "1+02:03" */
    duration?: string
    /** reboot / shutdown records */
    system: boolean
    line: string
}

export interface FailedSource {
    ip: string
    attempts: number
    /** Epoch ms of the newest attempt */
    last?: number
    /** Names tried, most often first */
    users: { name: string, count: number }[]
}

export type FailedLogSource = 'journal' | 'btmp' | string

export interface LoginHistory {
    uid: number
    /** Epoch ms on the server */
    now: number
    /** This connection's address as the server sees it */
    client?: string
    sessions: LoginSession[]
    recent: LoginRecord[]
    /** No login records: wtmp missing or empty, or no `last` */
    noRecords: boolean
    failed: {
        /** Where failed logins were read from; undefined: nowhere readable */
        source?: FailedLogSource
        viaSudo: boolean
        days: number
        attempts: number
        /** Most attempts first */
        sources: FailedSource[]
        /** Logs that exist but could not be read (no root, no adm group, sudo wants a password) */
        denied: string[]
        sudoError?: string
    }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export interface Clock {
    now: number
    /** Server's UTC offset in minutes */
    tz: number
}

/** "+0900" → 540 */
export function tzMinutes (s: string | undefined): number {
    const m = /^([+-])(\d\d):?(\d\d)$/.exec(s?.trim() ?? '')
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0
}

/** Server-local wall time → epoch ms; without a year, the latest one not after now */
function wallTime (clock: Clock, month: number, day: number, h: number, min: number, sec: number, year?: number): number | undefined {
    if (month < 0) {
        return undefined
    }
    const at = (y: number): number => Date.UTC(y, month, day, h, min, sec) - clock.tz * 60000
    if (year !== undefined) {
        return at(year)
    }
    const y = new Date(clock.now + clock.tz * 60000).getUTCFullYear()
    const t = at(y)
    return t > clock.now + 2 * 86400000 ? at(y - 1) : t
}

const TIME_ISO = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?([+-]\d\d:?\d\d|Z)?/
/** "Sun Nov 15 16:24:33 2026" (last -F) */
const TIME_FULL = /^(?:[A-Z][a-z]{2} )?([A-Z][a-z]{2}) +(\d{1,2}) (\d\d):(\d\d)(?::(\d\d))?(?: (\d{4}))?/

/** Parses a time at the start of `s`; `[time, rest]` */
export function parseTime (clock: Clock, s: string): [number | undefined, string] {
    let m = TIME_ISO.exec(s)
    if (m) {
        const [, y, mo, d, h, mi, se, frac, zone] = m
        const ms = frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0
        const local = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se ?? 0), ms)
        const offset = zone === undefined ? clock.tz : zone === 'Z' ? 0 : tzMinutes(zone)
        return [local - offset * 60000, s.slice(m[0].length)]
    }
    m = TIME_FULL.exec(s)
    if (m) {
        const [, mon, d, h, mi, se, y] = m
        return [wallTime(clock, MONTHS.indexOf(mon), Number(d), Number(h), Number(mi), Number(se ?? 0), y ? Number(y) : undefined), s.slice(m[0].length)]
    }
    return [undefined, s]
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

function host (s: string | undefined): string | undefined {
    const h = s?.trim()
    return h && h !== '0.0.0.0' && h !== '::' ? h : undefined
}

/** coreutils `who`: "ops  pts/0  2026-11-15 16:24 (172.17.0.1)"; BusyBox: "ops  pts/0  00:01  Nov 15 16:25:47 172.17.0.1" */
export function parseWho (lines: string[], clock: Clock, client?: string): LoginSession[] {
    const out: LoginSession[] = []
    for (const line of lines) {
        const m = /^(\S+)\s+(\S+)\s+(?:(?:\.|old|\d+:\d\d)\s+)?(\d{4}-\d\d-\d\d \d\d:\d\d|[A-Z][a-z]{2} +\d{1,2} \d\d:\d\d(?::\d\d)?)(.*)$/.exec(line)
        if (!m || m[1] === 'USER') {
            continue
        }
        const rest = m[4].trim()
        // coreutils puts the host in parentheses, after the idle time and pid with -u
        const paren = /\(([^)]*(?:\([^)]*\)[^)]*)*)\)\s*$/.exec(rest)
        const from = host(paren ? paren[1] : rest.split(/\s+/).pop())
        out.push({ user: m[1], tty: m[2], from, since: parseTime(clock, m[3])[0], mine: !!client && from === client, line })
    }
    return out
}

/** util-linux / wtmpdb `last -F -w -i`, or BusyBox `last` */
export function parseLast (lines: string[], clock: Clock): LoginRecord[] {
    const out: LoginRecord[] = []
    for (const line of lines) {
        if (!line.trim() || /^(USER\s+TTY|\S*tmp(db)? begins|last: |sh: |.*: not found|.*can't open|.*cannot open)/.test(line)) {
            continue
        }
        const m = /^(\S+)\s+(system boot|system down|\S+)\s+(?:(\S+)\s+)?((?:[A-Z][a-z]{2} )?[A-Z][a-z]{2} +\d{1,2} \d\d:\d\d(?::\d\d)?(?: \d{4})?)(.*)$/.exec(line)
        if (!m) {
            continue
        }
        const [, user, tty, from, when, tail] = m
        if (user === 'runlevel' || /^\(to lvl/.test(tty)) {
            continue
        }
        const rec: LoginRecord = { user, tty, from: host(from), start: parseTime(clock, when)[0], system: user === 'reboot' || user === 'shutdown', line }
        let rest = tail.trim()
        const dur = /\s*\(([^)]+)\)\s*$/.exec(rest)
        if (dur) {
            rec.duration = dur[1].trim()
            rest = rest.slice(0, dur.index).trim()
        }
        if (rest.startsWith('- ')) {
            const after = rest.slice(2).trim()
            const [end] = parseTime(clock, after)
            if (end !== undefined) {
                rec.end = end
            } else {
                // "crash", "down", or plain `last`'s "16:30"
                rec.status = after
            }
        } else if (rest) {
            rec.status = rest
        }
        out.push(rec)
    }
    return out
}

export interface Attempt {
    ip: string
    user: string
    time?: number
    count: number
}

const SSHD = /\bsshd(?:-session|-auth)?\[(\d+)\]:\s*(.*)$/

/** sshd's log lines (journal, auth.log, secure, BusyBox syslog): one attempt per failed method, else one per connection */
export function parseFailedLog (lines: string[], clock: Clock, since: number): Attempt[] {
    const counted: Attempt[] = []
    const failedConn = new Set<string>()
    const fallback = new Map<string, Attempt>()
    for (const line of lines) {
        const [time, rest] = parseTime(clock, line)
        if (time !== undefined && time < since) {
            continue
        }
        const m = SSHD.exec(rest)
        const pid = m?.[1] ?? ''
        const msg = m ? m[2] : rest
        let f = /^(?:message repeated (\d+) times: \[ )?Failed (\S+) for (invalid user )?(.*?) from (\S+) port \d+/.exec(msg)
        if (f && f[2] !== 'none') {
            failedConn.add(`${pid}|${f[5]}`)
            counted.push({ ip: f[5], user: f[4], time, count: f[1] ? Number(f[1]) : 1 })
            continue
        }
        f = /^Invalid user (.*?) from (\S+)(?: port \d+)?\s*$/.exec(msg) ??
            /^(?:Connection closed by|Disconnected from) (?:invalid|authenticating) user (.*) (\S+) port \d+ \[preauth\]/.exec(msg) ??
            /maximum authentication attempts exceeded for (?:invalid user )?(.*?) from (\S+) port \d+/.exec(msg)
        if (f) {
            const key = `${pid}|${f[2]}`
            const seen = fallback.get(key)
            if (!seen || !pid) {
                fallback.set(pid ? key : `${key}|${fallback.size}`, { ip: f[2], user: f[1], time, count: 1 })
            } else if (time !== undefined) {
                seen.time = Math.max(seen.time ?? 0, time)
            }
        }
    }
    for (const [key, a] of fallback) {
        if (!failedConn.has(key.split('|').slice(0, 2).join('|'))) {
            counted.push(a)
        }
    }
    return counted
}

/** `lastb -F -w -i`: one line per failed attempt */
export function parseLastb (lines: string[], clock: Clock, since: number): Attempt[] {
    return parseLast(lines, clock)
        .filter(r => r.from && !r.system && (r.start === undefined || r.start >= since))
        .map(r => ({ ip: r.from!, user: r.user, time: r.start, count: 1 }))
}

export function groupBySource (attempts: Attempt[]): FailedSource[] {
    const byIp = new Map<string, { attempts: number, last?: number, users: Map<string, number> }>()
    for (const a of attempts) {
        let g = byIp.get(a.ip)
        if (!g) {
            g = { attempts: 0, users: new Map() }
            byIp.set(a.ip, g)
        }
        g.attempts += a.count
        if (a.time !== undefined) {
            g.last = Math.max(g.last ?? 0, a.time)
        }
        g.users.set(a.user, (g.users.get(a.user) ?? 0) + a.count)
    }
    return [...byIp].map(([ip, g]) => ({
        ip, attempts: g.attempts, last: g.last,
        users: [...g.users].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    })).sort((a, b) => b.attempts - a.attempts || (b.last ?? 0) - (a.last ?? 0) || a.ip.localeCompare(b.ip))
}

export function parseLoginHistory (stdout: string): LoginHistory {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(LOGINS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start + 1)
    const values = (tag: string): string[] => body.filter(l => l.startsWith(`@@${tag} `)).map(l => l.slice(tag.length + 3).trim())
    const value = (tag: string): string | undefined => values(tag)[0]
    const s = sections(body)
    const nowSec = Number(value('now'))
    const clock: Clock = { now: Number.isFinite(nowSec) ? nowSec * 1000 : Date.now(), tz: tzMinutes(value('tz')) }
    const sinceSec = Number(value('since'))
    const since = Number.isFinite(sinceSec) ? sinceSec * 1000 : clock.now - FAILED_DAYS * 86400000
    const client = value('client') || undefined
    const recent = parseLast(s.get('last') ?? [], clock)
    const source = value('source')
    const failedLines = s.get('failed') ?? []
    const attempts = source === 'btmp' ? parseLastb(failedLines, clock, since) : source ? parseFailedLog(failedLines, clock, since) : []
    const sources = groupBySource(attempts)
    return {
        uid: Number(value('uid') ?? -1),
        now: clock.now,
        client,
        sessions: parseWho(s.get('who') ?? [], clock, client),
        recent,
        noRecords: recent.length === 0,
        failed: {
            source,
            viaSudo: body.includes('@@via sudo'),
            days: FAILED_DAYS,
            attempts: sources.reduce((n, x) => n + x.attempts, 0),
            sources,
            denied: values('denied'),
            sudoError: value('sudoerr') || undefined,
        },
    }
}
