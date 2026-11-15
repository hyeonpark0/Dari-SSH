/**
 * Cron lines: parsing, checking and the next run times, for the crontab editor (CodeLens, hover,
 * problems). Follows Vixie cron / cronie / BusyBox: five time fields (lists, ranges, steps, month
 * and weekday names, 7 = Sunday), @reboot / @daily-style shortcuts, NAME=value lines. A day of
 * month and a day of week that are both restricted mean "either" (cron's rule). System crontabs
 * (/etc/crontab, /etc/cron.d) have a user column before the command.
 * No `vscode` import (unit tested).
 */

export interface FieldSpec {
    name: 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek'
    min: number
    max: number
    names?: string[]
}

export const FIELDS: FieldSpec[] = [
    { name: 'minute', min: 0, max: 59 },
    { name: 'hour', min: 0, max: 23 },
    { name: 'dayOfMonth', min: 1, max: 31 },
    { name: 'month', min: 1, max: 12, names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] },
    { name: 'dayOfWeek', min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
]

const SHORTCUTS: Record<string, string> = {
    '@yearly': '0 0 1 1 *',
    '@annually': '0 0 1 1 *',
    '@monthly': '0 0 1 * *',
    '@weekly': '0 0 * * 0',
    '@daily': '0 0 * * *',
    '@midnight': '0 0 * * *',
    '@hourly': '0 * * * *',
}

export interface Schedule {
    /** Allowed values of each field (day of week 0-6, Sunday 0) */
    sets: number[][]
    /** The raw text of each field */
    raw: string[]
    /** Day of month / day of week restricted (not starting with "*") */
    domRestricted: boolean
    dowRestricted: boolean
}

export type CronLine =
    | { kind: 'blank' | 'comment' }
    | { kind: 'env', name: string }
    | { kind: 'reboot', command: string, user?: string }
    | { kind: 'job', schedule: Schedule, command: string, user?: string, shortcut?: string }
    | { kind: 'invalid', error: CronError }

/** Why a line is wrong: a message id and its values (the UI translates) */
export interface CronError {
    code: 'fields' | 'range' | 'syntax' | 'step' | 'shortcut' | 'nouser' | 'nocommand'
    field?: FieldSpec['name']
    value?: string
    min?: number
    max?: number
    /** Character offsets of the wrong part in the line */
    start: number
    end: number
}

function parseValue (s: string, spec: FieldSpec): number | undefined {
    if (/^\d+$/.test(s)) {
        return Number(s)
    }
    const i = spec.names?.indexOf(s.toLowerCase()) ?? -1
    return i >= 0 ? i + spec.min : undefined
}

/** One field into its allowed values, or why it is wrong */
export function parseField (text: string, spec: FieldSpec): number[] | Omit<CronError, 'start' | 'end'> {
    const out = new Set<number>()
    for (const part of text.split(',')) {
        const m = /^([^/]+)(?:\/(\d+))?$/.exec(part)
        if (!m) {
            return { code: 'syntax', field: spec.name, value: part }
        }
        const step = m[2] === undefined ? 1 : Number(m[2])
        if (step < 1) {
            return { code: 'step', field: spec.name, value: part }
        }
        let from: number | undefined
        let to: number | undefined
        if (m[1] === '*') {
            from = spec.min
            to = spec.name === 'dayOfWeek' ? 6 : spec.max
        } else {
            const range = m[1].split('-')
            if (range.length > 2) {
                return { code: 'syntax', field: spec.name, value: part }
            }
            from = parseValue(range[0], spec)
            // "5/10" means 5 to the end, every 10 (cronie, BusyBox)
            to = range.length === 2 ? parseValue(range[1], spec) : m[2] !== undefined ? spec.max : from
            if (from === undefined || to === undefined) {
                return { code: 'syntax', field: spec.name, value: part }
            }
            if (from < spec.min || to > spec.max || from > spec.max || to < spec.min) {
                return { code: 'range', field: spec.name, value: part, min: spec.min, max: spec.max }
            }
            if (from > to) {
                return { code: 'syntax', field: spec.name, value: part }
            }
        }
        for (let v = from; v <= to; v += step) {
            out.add(spec.name === 'dayOfWeek' && v === 7 ? 0 : v)
        }
    }
    return [...out].sort((a, b) => a - b)
}

/** Splits off whitespace-separated words, keeping where each starts */
function words (line: string, count: number): { text: string, start: number }[] {
    const out: { text: string, start: number }[] = []
    const re = /\S+/g
    let m: RegExpExecArray | null
    while (out.length < count && (m = re.exec(line))) {
        out.push({ text: m[0], start: m.index })
    }
    return out
}

export function parseCronLine (line: string, system = false): CronLine {
    const trimmed = line.trim()
    if (!trimmed) {
        return { kind: 'blank' }
    }
    if (trimmed.startsWith('#')) {
        return { kind: 'comment' }
    }
    const env = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed)
    if (env) {
        return { kind: 'env', name: env[1] }
    }
    const head = words(line, 1)[0]
    if (head.text.startsWith('@')) {
        const shortcut = head.text.toLowerCase()
        const rest = words(line, system ? 3 : 2)
        const user = system ? rest[1]?.text : undefined
        const cmdStart = rest[system ? 2 : 1]?.start
        if (system && !user) {
            return { kind: 'invalid', error: { code: 'nouser', start: head.start, end: line.length } }
        }
        if (cmdStart === undefined) {
            return { kind: 'invalid', error: { code: 'nocommand', start: head.start, end: line.length } }
        }
        const command = line.slice(cmdStart).trim()
        if (shortcut === '@reboot') {
            return { kind: 'reboot', command, user }
        }
        const fields = SHORTCUTS[shortcut]
        if (!fields) {
            return { kind: 'invalid', error: { code: 'shortcut', value: head.text, start: head.start, end: head.start + head.text.length } }
        }
        const parsed = parseCronLine(`${fields} ${system ? `${user} ` : ''}${command}`, system)
        return parsed.kind === 'job' ? { ...parsed, shortcut } : parsed
    }
    const w = words(line, system ? 7 : 6)
    if (w.length < 5) {
        return { kind: 'invalid', error: { code: 'fields', start: head.start, end: line.length } }
    }
    const sets: number[][] = []
    for (let i = 0; i < 5; i++) {
        const r = parseField(w[i].text, FIELDS[i])
        if (!Array.isArray(r)) {
            return { kind: 'invalid', error: { ...r, start: w[i].start, end: w[i].start + w[i].text.length } }
        }
        sets.push(r)
    }
    const user = system ? w[5]?.text : undefined
    const cmd = w[system ? 6 : 5]
    if (system && !user) {
        return { kind: 'invalid', error: { code: 'nouser', start: w[4].start, end: line.length } }
    }
    if (!cmd) {
        return { kind: 'invalid', error: { code: 'nocommand', start: w[4].start, end: line.length } }
    }
    return {
        kind: 'job',
        schedule: { sets, raw: w.slice(0, 5).map(x => x.text), domRestricted: !w[2].text.startsWith('*'), dowRestricted: !w[4].text.startsWith('*') },
        command: line.slice(cmd.start).trim(),
        user,
    }
}

/** /etc/crontab and /etc/cron.d/* have a user column */
export function isSystemCrontab (path: string): boolean {
    return /(^|\/)etc\/crontab$|(^|\/)cron\.d\/[^/]+$/.test(path)
}

/**
 * The next `count` run times after `from` (ms), in the server's time: `offsetMinutes` is its UTC
 * offset (date +%z). Daylight saving changes are not followed. Empty when it never runs (31 Feb).
 */
export function nextRuns (s: Schedule, from: number, count: number, offsetMinutes = 0): number[] {
    const out: number[] = []
    const shift = offsetMinutes * 60000
    // "Server local" time expressed in UTC fields
    const start = new Date(Math.floor((from + shift) / 60000) * 60000 + 60000)
    const [minutes, hours, doms, months, dows] = s.sets
    const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()))
    for (let d = 0; d < 366 * 5 && out.length < count; d++, day.setUTCDate(day.getUTCDate() + 1)) {
        if (!months.includes(day.getUTCMonth() + 1)) {
            continue
        }
        const domOk = doms.includes(day.getUTCDate())
        const dowOk = dows.includes(day.getUTCDay())
        const dayOk = s.domRestricted && s.dowRestricted ? domOk || dowOk : domOk && dowOk
        if (!dayOk) {
            continue
        }
        for (const h of hours) {
            for (const m of minutes) {
                const local = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m)
                if (local >= start.getTime()) {
                    out.push(local - shift)
                    if (out.length === count) {
                        return out
                    }
                }
            }
        }
    }
    return out
}

/** "+0900" → 540 */
export function parseOffset (text: string): number | undefined {
    const m = /^([+-])(\d{2}):?(\d{2})$/.exec(text.trim())
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : undefined
}

/** "UTC+09:00" */
export function formatOffset (minutes: number): string {
    const a = Math.abs(minutes)
    return `UTC${minutes < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`
}

/** A run time as the server shows it: "2026-11-17 03:00" */
export function formatServerTime (ms: number, offsetMinutes: number): string {
    return new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 16).replace('T', ' ')
}

/** Day of week (0 Sunday) of a run time in the server's time */
export function serverWeekday (ms: number, offsetMinutes: number): number {
    return new Date(ms + offsetMinutes * 60000).getUTCDay()
}

/** Content to install: crontab refuses a last line without a newline (Vixie / cronie) */
export function withFinalNewline (text: string): string {
    const t = text.replace(/\r\n/g, '\n')
    return t.endsWith('\n') || t === '' ? t : `${t}\n`
}
