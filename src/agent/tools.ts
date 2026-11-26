/**
 * Agent tools (AI-03, AI-04): argument checks, command building, output formatting and the
 * unified diff shown when an agent writes a file. The tools themselves are in `toolset.ts`.
 *
 * Messages here are read by the model, so they are plain English (no translation).
 * No `vscode` import (unit tested).
 */
import { posix as posixPath } from 'path'
import { StringDecoder } from 'string_decoder'
import { hasControlChars, shellQuote } from '../core/util'
import { formatBytes, ServerStatus, STATUS_SCRIPT } from '../ssh/serverStatus'
import { AgentHost } from './contract'

export const READ_DEFAULT_BYTES = 64 * 1024
export const READ_MAX_BYTES = 1024 * 1024
export const WRITE_MAX_BYTES = 1024 * 1024
export const TAIL_DEFAULT_LINES = 200
export const TAIL_MAX_LINES = 2000
export const RUN_DEFAULT_TIMEOUT = 60
export const RUN_MAX_TIMEOUT = 600
export const LIST_MAX_ENTRIES = 1000
/** Largest command an agent may run (a script belongs in a file) */
export const COMMAND_MAX_LENGTH = 16 * 1024
/** Largest diff put in an approval request */
export const DIFF_LIMIT = 32 * 1024

/** A wrong argument: the message tells the model what to send instead */
export class ArgumentError extends Error { }

type Input = Record<string, unknown>

export function stringArg (input: Input, name: string): string
export function stringArg (input: Input, name: string, optional: true): string | undefined
export function stringArg (input: Input, name: string, optional = false): string | undefined {
    const v = input[name]
    if (v === undefined || v === null) {
        if (optional) {
            return undefined
        }
        throw new ArgumentError(`"${name}" is required`)
    }
    if (typeof v !== 'string') {
        throw new ArgumentError(`"${name}" must be a string`)
    }
    return v
}

/** Whole number, `def` when missing; values above `max` are lowered to it */
export function intArg (input: Input, name: string, def: number, min: number, max: number): number {
    const v = input[name]
    if (v === undefined || v === null) {
        return def
    }
    if (typeof v !== 'number' || !Number.isInteger(v)) {
        throw new ArgumentError(`"${name}" must be a whole number`)
    }
    if (v < min) {
        throw new ArgumentError(`"${name}" must be at least ${min}`)
    }
    return Math.min(v, max)
}

export function boolArg (input: Input, name: string, def = false): boolean {
    const v = input[name]
    if (v === undefined || v === null) {
        return def
    }
    if (typeof v !== 'boolean') {
        throw new ArgumentError(`"${name}" must be true or false`)
    }
    return v
}

/** An absolute remote path, normalized ("/etc/../var/" → "/var") */
export function remotePathArg (input: Input, name = 'path'): string {
    const p = stringArg(input, name)
    if (!p.startsWith('/')) {
        throw new ArgumentError(`"${name}" must be an absolute path (starting with /)`)
    }
    if (hasControlChars(p)) {
        throw new ArgumentError(`"${name}" must not contain control characters`)
    }
    const normalized = posixPath.normalize(p)
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

const JOURNAL_UNIT = /^[A-Za-z0-9_][A-Za-z0-9:_.@\\-]*$/

/** A systemd unit name as journalctl -u takes it ("nginx", "nginx.service", "getty@tty1.service") */
export function isJournalUnit (s: string): boolean {
    return s.length <= 256 && JOURNAL_UNIT.test(s)
}

/** A host by id, or by name when no id matches (names must be unique among the allowlisted hosts) */
export function findHost (hosts: readonly AgentHost[], ref: string): AgentHost {
    const byId = hosts.find(h => h.id === ref)
    if (byId) {
        return byId
    }
    const byName = hosts.filter(h => h.name === ref)
    if (byName.length === 1) {
        return byName[0]
    }
    if (byName.length > 1) {
        throw new ArgumentError(`More than one host is named "${ref}"; use its id (${byName.map(h => h.id).join(', ')})`)
    }
    const folded = hosts.filter(h => h.name.toLowerCase() === ref.toLowerCase())
    if (folded.length === 1) {
        return folded[0]
    }
    throw new ArgumentError(`No host "${ref}" is available to agents. Call list_hosts for the hosts you may use.`)
}

export function hostArg (input: Input, hosts: readonly AgentHost[]): AgentHost {
    return findHost(hosts, stringArg(input, 'host'))
}

/** Text on one line, cut to `max` characters (summaries in the approval dialog and the audit log) */
export function oneLine (s: string, max = 120): string {
    const flat = s.replace(/\s*[\r\n]+\s*/g, ' ⏎ ').trim()
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Binary content: any NUL byte */
export function isBinary (data: Uint8Array): boolean {
    return data.includes(0)
}

/** UTF-8 text of `data`, without a character cut in half at the end */
export function decodeHead (data: Buffer): string {
    return new StringDecoder('utf8').write(data)
}

export type TailTarget = { unit: string } | { path: string }

export function tailTargetArg (input: Input): TailTarget {
    const unit = stringArg(input, 'unit', true)
    const hasPath = input.path !== undefined && input.path !== null
    if ((unit === undefined) === !hasPath) {
        throw new ArgumentError('Give either "unit" (a systemd unit) or "path" (a log file), not both')
    }
    if (unit !== undefined) {
        if (!isJournalUnit(unit)) {
            throw new ArgumentError(`"${unit}" is not a systemd unit name`)
        }
        return { unit }
    }
    return { path: remotePathArg(input) }
}

/**
 * The last `lines` lines of a unit's journal or of a file. Accounts outside adm / systemd-journal /
 * wheel only see their own journal messages, so the journal is read through passwordless sudo when
 * that works (`sudo -n` never asks for a password); otherwise journalctl says itself why it is empty.
 */
export function tailCommand (target: TailTarget, lines: number): string {
    const n = Math.max(1, Math.floor(lines))
    if ('path' in target) {
        return `tail -n ${n} -- ${shellQuote(target.path)}`
    }
    const args = `-u ${shellQuote(target.unit)} -n ${n} --no-pager`
    return [
        `if [ "$(id -u)" = 0 ] || id -nG 2>/dev/null | grep -qwE 'adm|systemd-journal|wheel'; then exec journalctl ${args}; fi`,
        `if sudo -n journalctl --version >/dev/null 2>&1; then exec sudo -n journalctl ${args}; fi`,
        `exec journalctl ${args}`,
    ].join('\n')
}

/** Said by commands that need a terminal or a password */
const NEEDS_TERMINAL = /a terminal is required|no tty present|a password is required|password for|must be run from a terminal|not a tty|stdin: is not a tty/i

export function needsTerminal (stderr: string): boolean {
    return NEEDS_TERMINAL.test(stderr)
}

export interface CommandOutput {
    code: number | null
    stdout: Buffer
    stderr: string
    /** stdout was cut */
    truncated: boolean
}

function outputText (data: Buffer): string {
    return isBinary(data) ? `(binary output, ${data.length} bytes, not shown)` : data.toString('utf8')
}

export function formatCommandOutput (r: CommandOutput): string {
    const parts = [r.code === null ? 'exit code: none (the command did not report one)' : `exit code: ${r.code}`]
    if (r.stdout.length) {
        parts.push('--- stdout ---', outputText(r.stdout) + (r.truncated ? '\n… (stdout cut)' : ''))
    }
    if (r.stderr) {
        parts.push('--- stderr ---', r.stderr)
    }
    if (!r.stdout.length && !r.stderr) {
        parts.push('(no output)')
    }
    if (r.code !== 0 && needsTerminal(r.stderr)) {
        parts.push('Note: this command wants a terminal or a password. Agents cannot type passwords: use commands that need neither (e.g. `sudo -n` where sudo needs no password), or ask the user to run it in a terminal.')
    }
    return parts.join('\n')
}

export function formatHosts (hosts: readonly AgentHost[]): string {
    return JSON.stringify(hosts.map(h => ({
        id: h.id,
        name: h.name,
        ...(h.group ? { group: h.group } : {}),
        address: h.address,
        ...(h.user ? { user: h.user } : {}),
        connected: h.connected,
        mode: h.mode,
    })), undefined, 1)
}

export interface DirEntry {
    name: string
    kind: 'file' | 'directory' | 'symlink' | 'other'
    /** For symlinks: what the link points to (null: missing) */
    targetKind?: 'file' | 'directory' | 'other' | null
    size: number
    mtimeMs: number
}

function entryType (e: DirEntry): string {
    if (e.kind === 'symlink') {
        return e.targetKind === 'directory' ? 'link→dir' : e.targetKind === null ? 'link→none' : 'link→file'
    }
    return e.kind === 'directory' ? 'dir' : e.kind
}

function isoMinute (ms: number): string {
    return ms > 0 ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '-'
}

/** One line per entry (type, size, modified UTC, name; folders end in /), folders first */
export function formatEntries (dir: string, entries: readonly DirEntry[], max = LIST_MAX_ENTRIES): string {
    const isDir = (e: DirEntry): boolean => e.kind === 'directory' || (e.kind === 'symlink' && e.targetKind === 'directory')
    const sorted = [...entries].sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const shown = sorted.slice(0, max)
    const lines = [`${dir}: ${entries.length} entries (type, size in bytes, modified UTC, name)`]
    for (const e of shown) {
        lines.push(`${entryType(e)}\t${isDir(e) ? '-' : e.size}\t${isoMinute(e.mtimeMs)}\t${e.name}${isDir(e) ? '/' : ''}`)
    }
    if (sorted.length > shown.length) {
        lines.push(`… ${sorted.length - shown.length} more entries not shown`)
    }
    return lines.join('\n')
}

const FAILED_UNITS = [
    'echo @@failed',
    'if command -v systemctl >/dev/null 2>&1; then systemctl list-units --state=failed --no-legend --plain --no-pager 2>/dev/null; else echo "-"; fi',
].join('\n')

/** The server status script, with the failed systemd units added as an `@@failed` section */
export const AGENT_STATUS_SCRIPT = STATUS_SCRIPT.replace('echo @@end', `${FAILED_UNITS}\necho @@end`)

/** Unit names from the `@@failed` lines; undefined without systemd */
export function parseFailedUnits (lines: readonly string[] | undefined): string[] | undefined {
    if (!lines || lines[0]?.trim() === '-') {
        return undefined
    }
    return lines.map(l => l.trim().replace(/^●\s*/, '').split(/\s+/)[0]).filter(Boolean)
}

function percent (part: number, whole: number): string {
    return whole > 0 ? `${Math.round(100 * part / whole)}%` : '-'
}

function duration (seconds: number): string {
    const d = Math.floor(seconds / 86400)
    const h = Math.floor((seconds % 86400) / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`
}

export function formatServerStatus (st: ServerStatus, failed: string[] | undefined): string {
    const lines: string[] = []
    lines.push(`host: ${st.host ?? '?'}${st.os ? ` (${st.os})` : ''}${st.kernel ? `, ${st.kernel}` : ''}`)
    if (st.uptimeSeconds !== undefined) {
        lines.push(`uptime: ${duration(st.uptimeSeconds)}`)
    }
    if (st.unsupported) {
        lines.push('No Linux /proc file system: only the disks are known.')
    }
    if (st.load) {
        lines.push(`load: ${st.load.join(' ')} (${st.cores} cores)${st.tasks ? `, ${st.tasks.running}/${st.tasks.total} tasks running` : ''}`)
    }
    if (st.cpuPercent !== undefined) {
        lines.push(`cpu: ${st.cpuPercent}%`)
    }
    if (st.memory) {
        const m = st.memory
        const used = m.total - m.available
        lines.push(`memory: ${formatBytes(used)} of ${formatBytes(m.total)} used (${percent(used, m.total)})`
            + (m.swapTotal > 0 ? `, swap ${formatBytes(m.swapTotal - m.swapFree)} of ${formatBytes(m.swapTotal)}` : ', no swap'))
    }
    if (st.disks.length) {
        lines.push('disks:')
        for (const d of st.disks) {
            lines.push(`  ${d.mount}: ${formatBytes(d.used)} of ${formatBytes(d.used + d.available)} used (${percent(d.used, d.used + d.available)}), ${d.filesystem}`)
        }
    }
    if (st.top.length) {
        lines.push('top processes (pid, name, cpu, memory):')
        for (const p of st.top) {
            lines.push(`  ${p.pid} ${p.name} ${p.cpu === undefined ? '-' : `${p.cpu}%`} ${formatBytes(p.memoryBytes)}`)
        }
    }
    lines.push(failed === undefined ? 'failed units: unknown (no systemd)' : `failed units: ${failed.length ? failed.join(', ') : 'none'}`)
    return lines.join('\n')
}

// ---------------------------------------------------------------- diff

type Op = { kind: ' ' | '-' | '+', line: string }

/** Lines with their line breaks, so a missing final newline shows as a change */
function splitLines (text: string): string[] {
    if (text === '') {
        return []
    }
    return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/**
 * Myers' shortest edit script between `a` and `b`, or undefined when it needs more than `maxD`
 * edits (the caller then shows the whole range as replaced).
 */
function myers (a: readonly string[], b: readonly string[], maxD: number): Op[] | undefined {
    const n = a.length
    const m = b.length
    const max = n + m
    const offset = max + 1
    const v = new Int32Array(2 * max + 3)
    const trace: Int32Array[] = []
    for (let d = 0; d <= Math.min(max, maxD); d++) {
        for (let k = -d; k <= d; k += 2) {
            let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1
            let y = x - k
            while (x < n && y < m && a[x] === b[y]) {
                x++
                y++
            }
            v[offset + k] = x
            if (x >= n && y >= m) {
                trace.push(v.slice(offset - d, offset + d + 1))
                return backtrack(a, b, trace)
            }
        }
        trace.push(v.slice(offset - d, offset + d + 1))
    }
    return undefined
}

function backtrack (a: readonly string[], b: readonly string[], trace: Int32Array[]): Op[] {
    const ops: Op[] = []
    let x = a.length
    let y = b.length
    for (let d = trace.length - 1; d > 0; d--) {
        const prev = trace[d - 1]
        const at = (k: number): number => prev[k + d - 1]
        const k = x - y
        const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
        const prevX = at(prevK)
        const prevY = prevX - prevK
        while (x > prevX && y > prevY) {
            ops.push({ kind: ' ', line: a[--x] })
            y--
        }
        if (prevK === k + 1) {
            ops.push({ kind: '+', line: b[--y] })
        } else {
            ops.push({ kind: '-', line: a[--x] })
        }
    }
    while (x > 0 && y > 0) {
        ops.push({ kind: ' ', line: a[--x] })
        y--
    }
    return ops.reverse()
}

function editScript (a: readonly string[], b: readonly string[]): Op[] {
    let start = 0
    while (start < a.length && start < b.length && a[start] === b[start]) {
        start++
    }
    let endA = a.length
    let endB = b.length
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--
        endB--
    }
    const midA = a.slice(start, endA)
    const midB = b.slice(start, endB)
    const middle = myers(midA, midB, 2000) ?? [
        ...midA.map(line => ({ kind: '-' as const, line })),
        ...midB.map(line => ({ kind: '+' as const, line })),
    ]
    return [
        ...a.slice(0, start).map(line => ({ kind: ' ' as const, line })),
        ...middle,
        ...a.slice(endA).map(line => ({ kind: ' ' as const, line })),
    ]
}

function hunkRange (start: number, count: number): string {
    // An empty range names the line before it (GNU diff)
    return count === 0 ? `${start},0` : count === 1 ? `${start + 1}` : `${start + 1},${count}`
}

export interface DiffStats {
    added: number
    removed: number
}

/**
 * Unified diff of a file write (`before` undefined: a new file), with `context` lines around each
 * change, cut at `limit` characters. Empty when nothing changes.
 */
export function unifiedDiff (path: string, before: string | undefined, after: string, opts: { context?: number, limit?: number } = {}): { text: string } & DiffStats {
    const context = opts.context ?? 3
    const a = splitLines(before ?? '')
    const b = splitLines(after)
    const ops = editScript(a, b)
    const added = ops.filter(o => o.kind === '+').length
    const removed = ops.filter(o => o.kind === '-').length
    if (added === 0 && removed === 0 && before !== undefined) {
        return { text: '', added, removed }
    }
    const out = [before === undefined ? '--- /dev/null' : `--- a${path}`, `+++ b${path}`]
    // Old / new line index of each op
    const oldAt: number[] = []
    const newAt: number[] = []
    let oi = 0
    let ni = 0
    for (const op of ops) {
        oldAt.push(oi)
        newAt.push(ni)
        if (op.kind !== '+') {
            oi++
        }
        if (op.kind !== '-') {
            ni++
        }
    }
    let i = 0
    while (i < ops.length) {
        if (ops[i].kind === ' ') {
            i++
            continue
        }
        const from = Math.max(0, i - context)
        // Extend over changes closer than 2 × context lines apart
        let end = i
        let last = i
        while (end < ops.length) {
            if (ops[end].kind !== ' ') {
                last = end
            } else if (end - last > 2 * context) {
                break
            }
            end++
        }
        const to = Math.min(ops.length, last + context + 1)
        const hunk = ops.slice(from, to)
        const oldCount = hunk.filter(o => o.kind !== '+').length
        const newCount = hunk.filter(o => o.kind !== '-').length
        out.push(`@@ -${hunkRange(oldAt[from], oldCount)} +${hunkRange(newAt[from], newCount)} @@`)
        for (const op of hunk) {
            if (op.line.endsWith('\n')) {
                out.push(op.kind + op.line.slice(0, -1))
            } else {
                out.push(op.kind + op.line, '\\ No newline at end of file')
            }
        }
        i = to
    }
    let text = out.join('\n')
    const limit = opts.limit ?? DIFF_LIMIT
    if (text.length > limit) {
        const cut = text.lastIndexOf('\n', limit)
        const kept = text.slice(0, cut > 0 ? cut : limit)
        const more = text.slice(kept.length).split('\n').length - 1
        text = `${kept}\n… (diff cut: ${more} more lines)`
    }
    return { text, added, removed }
}
