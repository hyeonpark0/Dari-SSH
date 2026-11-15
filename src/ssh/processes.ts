/**
 * All processes of a server with CPU (two samples a second apart), memory, owner and command line,
 * read from /proc (GNU and BusyBox alike, no ps options needed); and ending one safely: the kill
 * script first checks that the pid still belongs to the same process (pids are reused), then waits
 * up to 3 seconds to see it end. Nothing is installed. No `vscode` import (unit tested).
 */
import { parseStatus, STATUS_MARKER, summarize } from './serverStatus'

export const PROCS_MARKER = '@@dari-procs 1'

/** One sample in the format of the status script, so parseStatus/summarize do the CPU maths */
const SAMPLE = [
    `echo '${STATUS_MARKER}'`,
    "echo @@cpu; grep '^cpu' /proc/stat 2>/dev/null",
    "echo @@mem; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null",
    'echo @@page; getconf PAGESIZE 2>/dev/null || echo 4096',
    'echo @@proc; cat /proc/[0-9]*/stat 2>/dev/null',
    'echo @@end',
].join('\n')

/** Sent on stdin of `sh -s`. `$$` is this script: its own sh, cat, sleep and tr are left out */
export const PROCS_SCRIPT = [
    'export LC_ALL=C',
    `echo '${PROCS_MARKER}'`,
    'echo "@@self $$"',
    'echo "@@uid $(id -u)"',
    "echo '@@a'", SAMPLE,
    'sleep 1',
    "echo '@@b'", SAMPLE,
    "echo '@@owners'; awk '/^Uid:/ { n = split(FILENAME, p, \"/\"); print p[3], $2 }' /proc/[0-9]*/status 2>/dev/null",
    "echo '@@users'; awk -F: '{ print $3, $1 }' /etc/passwd 2>/dev/null",
    // one line per process: pid, then the command line with its NUL separators made spaces
    "echo '@@cmdlines'; for p in /proc/[0-9]*; do printf '%s ' \"${p#/proc/}\"; tr '\\0' ' ' < \"$p/cmdline\" 2>/dev/null | head -c 400; echo; done",
    "echo '@@done'",
    '',
].join('\n')

export interface Process {
    pid: number
    ppid: number
    /** Short name (comm) */
    name: string
    /** Full command line; empty for kernel threads */
    command: string
    user: string
    uid: number
    state: string
    /** % of one core over the second between the samples (can exceed 100) */
    cpu: number
    memoryBytes: number
    /** % of all memory */
    memory?: number
    startTicks: number
}

export interface ProcessList {
    uid: number
    processes: Process[]
}

function between (lines: string[], from: string, to: string): string[] {
    const a = lines.indexOf(from)
    const b = lines.indexOf(to, a + 1)
    return a < 0 ? [] : lines.slice(a + 1, b < 0 ? undefined : b)
}

export function parseProcessList (stdout: string): ProcessList {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(PROCS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start)
    const value = (tag: string): number => Number(body.find(l => l.startsWith(`${tag} `))?.slice(tag.length + 1))
    const self = value('@@self')
    const uid = value('@@uid')
    const a = parseStatus(between(body, '@@a', '@@b').join('\n'))
    const b = parseStatus(between(body, '@@b', '@@owners').join('\n'))
    const owners = new Map<number, number>()
    for (const l of between(body, '@@owners', '@@users')) {
        const [pid, id] = l.trim().split(' ').map(Number)
        if (Number.isInteger(pid) && Number.isInteger(id)) {
            owners.set(pid, id)
        }
    }
    const users = new Map<number, string>()
    for (const l of between(body, '@@users', '@@cmdlines')) {
        const [id, name] = l.trim().split(' ')
        if (id && name && !users.has(Number(id))) {
            users.set(Number(id), name)
        }
    }
    const commands = new Map<number, string>()
    for (const l of between(body, '@@cmdlines', '@@done')) {
        const m = /^(\d+) (.*)$/.exec(l)
        if (m) {
            commands.set(Number(m[1]), m[2].trim())
        }
    }
    const status = summarize(a, b, Infinity)
    const sample = new Map(b.processes.map(p => [p.pid, p]))
    const processes: Process[] = []
    for (const top of status.top) {
        const p = sample.get(top.pid)!
        if (p.pid === self || p.ppid === self) {
            continue
        }
        const id = owners.get(p.pid) ?? -1
        processes.push({
            pid: p.pid, ppid: p.ppid, name: p.name, command: commands.get(p.pid) ?? '', state: p.state, startTicks: p.startTicks,
            uid: id, user: users.get(id) ?? (id >= 0 ? String(id) : '?'),
            cpu: top.cpu ?? 0, memoryBytes: top.memoryBytes, memory: top.memory,
        })
    }
    return { uid, processes }
}

export type Signal = 'TERM' | 'KILL'

/** Exit codes of killScript */
export const KILL_ENDED = 0
export const KILL_GONE = 3
export const KILL_FAILED = 4
export const KILL_STILL_RUNNING = 5

/**
 * Sends the signal only if `pid` is still the process that started at `startTicks`, then waits up
 * to 3 s: ended (0), already gone or a different process now (3), kill failed (4, why on stderr),
 * still running (5). A zombie counts as ended: it has stopped, only its parent has not collected it.
 */
export function killScript (pid: number, startTicks: number, signal: Signal, sudo: boolean): string {
    if (!Number.isInteger(pid) || pid < 2 || !Number.isInteger(startTicks) || startTicks < 0) {
        throw new Error(`not a process: ${pid}`)
    }
    const fields = `sed 's/.*) //' /proc/${pid}/stat 2>/dev/null`
    return [
        `same() { [ "$(${fields} | cut -d' ' -f20)" = "${startTicks}" ]; }`,
        `zombie() { [ "$(${fields} | cut -d' ' -f1)" = Z ]; }`,
        'same || exit 3',
        `${sudo ? 'sudo -n ' : ''}kill -${signal} ${pid} || exit 4`,
        'i=0',
        'while [ $i -lt 30 ]; do',
        '  same || exit 0',
        '  zombie && exit 0',
        '  sleep 0.1 2>/dev/null || sleep 1',
        '  i=$((i + 1))',
        'done',
        'exit 5',
    ].join('\n')
}

/** Typed into an SSH terminal when sudo needs a password */
export function terminalKillCommand (pid: number, signal: Signal): string {
    if (!Number.isInteger(pid) || pid < 2) {
        throw new Error(`not a process: ${pid}`)
    }
    return `sudo kill -${signal} ${pid}`
}
