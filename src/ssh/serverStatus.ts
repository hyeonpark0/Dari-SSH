/**
 * Server status (CPU, memory, disks, load, top processes) from one POSIX sh script over exec.
 * Nothing is installed: the script only reads /proc and runs uname, hostname and df, which exist on
 * GNU and BusyBox systems alike. CPU use needs two samples (counters in /proc are totals since boot).
 * No `vscode` import (unit tested).
 */

/** Marker on the first output line, so the parser can tell the output apart from a shell banner */
export const STATUS_MARKER = '@@dari-status 1'

export const STATUS_SCRIPT = [
    'export LC_ALL=C',
    `echo '${STATUS_MARKER}'`,
    'echo @@host; hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null',
    'echo @@kernel; uname -srm 2>/dev/null',
    'echo @@os; (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME")',
    'echo @@uptime; cat /proc/uptime 2>/dev/null',
    'echo @@load; cat /proc/loadavg 2>/dev/null',
    "echo @@cpu; grep '^cpu' /proc/stat 2>/dev/null",
    "echo @@mem; grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null",
    'echo @@page; getconf PAGESIZE 2>/dev/null || echo 4096',
    'echo @@df; df -Pk 2>/dev/null',
    'echo @@proc; cat /proc/[0-9]*/stat 2>/dev/null',
    'echo @@end',
].join('\n')

/** Without the per-process lines: what the status bar needs (about 1 KB per refresh instead of tens) */
export const STATUS_SCRIPT_BRIEF = STATUS_SCRIPT.split('\n').filter(line => !line.startsWith('echo @@proc')).join('\n')

export interface CpuTimes {
    /** All ticks of all cores */
    total: number
    /** idle + iowait */
    idle: number
}

export interface ProcSample {
    pid: number
    name: string
    /** utime + stime */
    ticks: number
    rssBytes: number
    /** R running, S sleeping, D waiting on I/O, Z zombie, T stopped… */
    state: string
    ppid: number
    /** Clock ticks after boot when it started: with the pid, identifies the process (pids are reused) */
    startTicks: number
}

export interface DiskUsage {
    filesystem: string
    mount: string
    size: number
    used: number
    available: number
}

export interface MemoryUsage {
    total: number
    available: number
    swapTotal: number
    swapFree: number
}

export interface StatusSample {
    host?: string
    kernel?: string
    os?: string
    uptimeSeconds?: number
    load?: [number, number, number]
    /** Running / all tasks, from /proc/loadavg */
    tasks?: { running: number, total: number }
    cpu?: CpuTimes
    cores: number
    memory?: MemoryUsage
    disks: DiskUsage[]
    processes: ProcSample[]
}

/** True when the output has no /proc data at all (not Linux, or no permission) */
export function isUnsupported (s: StatusSample): boolean {
    return !s.cpu && !s.memory && s.uptimeSeconds === undefined
}

/** The output split into its `@@name` sections (lines after the status marker; empty lines dropped) */
export function sections (text: string): Map<string, string[]> {
    const map = new Map<string, string[]>()
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    const start = lines.indexOf(STATUS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output (no status marker)')
    }
    let current: string[] | undefined
    for (const line of lines.slice(start + 1)) {
        const m = /^@@([a-z]+)$/.exec(line)
        if (m) {
            current = []
            map.set(m[1], current)
        } else if (current && line.trim() !== '') {
            current.push(line)
        }
    }
    return map
}

function num (s: string | undefined): number {
    const n = Number(s)
    return Number.isFinite(n) ? n : NaN
}

function parseCpu (lines: string[]): { cpu?: CpuTimes, cores: number } {
    let cpu: CpuTimes | undefined
    let cores = 0
    for (const line of lines) {
        const [name, ...rest] = line.trim().split(/\s+/)
        if (name === 'cpu') {
            const v = rest.map(Number).filter(Number.isFinite)
            if (v.length >= 4) {
                // user nice system idle iowait irq softirq steal (guest time is already in user)
                const total = v.slice(0, 8).reduce((a, b) => a + b, 0)
                cpu = { total, idle: v[3] + (v[4] ?? 0) }
            }
        } else if (/^cpu\d+$/.test(name)) {
            cores++
        }
    }
    return { cpu, cores: Math.max(cores, cpu ? 1 : 0) }
}

function parseMemory (lines: string[]): MemoryUsage | undefined {
    const kb = new Map<string, number>()
    for (const line of lines) {
        const m = /^(\w+):\s+(\d+)/.exec(line)
        if (m) {
            kb.set(m[1], Number(m[2]))
        }
    }
    const total = kb.get('MemTotal')
    if (!total) {
        return undefined
    }
    // Kernels before 3.14 have no MemAvailable: estimate it like `free` did
    const available = kb.get('MemAvailable')
        ?? (kb.get('MemFree') ?? 0) + (kb.get('Buffers') ?? 0) + (kb.get('Cached') ?? 0) + (kb.get('SReclaimable') ?? 0)
    return {
        total: total * 1024,
        available: Math.min(available, total) * 1024,
        swapTotal: (kb.get('SwapTotal') ?? 0) * 1024,
        swapFree: (kb.get('SwapFree') ?? 0) * 1024,
    }
}

const PSEUDO_FS = /^(tmpfs|devtmpfs|udev|none|shm|run|cgroup2?|proc|sysfs|efivarfs)$/
const SYSTEM_MOUNT = /^\/(dev|run|sys|proc|snap)(\/|$)/

/** `df -Pk` lines, without the header, pseudo file systems and the same file system mounted twice */
export function parseDisks (lines: string[]): DiskUsage[] {
    const disks: DiskUsage[] = []
    for (const line of lines) {
        // Filesystem 1024-blocks Used Available Capacity Mounted-on (the mount point may contain spaces)
        const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim())
        if (!m) {
            continue
        }
        const [, filesystem, size, used, available, mount] = m
        if (Number(size) === 0 || (mount !== '/' && (PSEUDO_FS.test(filesystem) || SYSTEM_MOUNT.test(mount)))) {
            continue
        }
        // The same file system mounted again (bind mounts such as Docker's /etc/hosts): keep the shortest path
        const same = disks.findIndex(d => d.mount === mount || (d.filesystem === filesystem && d.size === Number(size) * 1024))
        if (same >= 0) {
            if (mount.length < disks[same].mount.length) {
                disks[same] = { ...disks[same], mount }
            }
            continue
        }
        disks.push({ filesystem, mount, size: Number(size) * 1024, used: Number(used) * 1024, available: Number(available) * 1024 })
    }
    return disks
}

/** /proc/<pid>/stat lines; the name is in parentheses and may itself contain spaces or ")" */
export function parseProcesses (lines: string[], pageSize: number): ProcSample[] {
    const out: ProcSample[] = []
    for (const line of lines) {
        const open = line.indexOf(' (')
        const close = line.lastIndexOf(') ')
        if (open < 0 || close < open) {
            continue
        }
        const pid = Number(line.slice(0, open))
        // Fields after the name start at field 3 (state): utime = 14, stime = 15, rss = 24
        const f = line.slice(close + 2).trim().split(/\s+/)
        const utime = Number(f[11])
        const stime = Number(f[12])
        const rss = Number(f[21])
        if (!Number.isInteger(pid) || !Number.isFinite(utime) || !Number.isFinite(stime)) {
            continue
        }
        out.push({
            pid, name: line.slice(open + 2, close), ticks: utime + stime, rssBytes: Number.isFinite(rss) ? rss * pageSize : 0,
            state: f[0] ?? '', ppid: Number(f[1]) || 0, startTicks: Number(f[19]) || 0,
        })
    }
    return out
}

export function parseStatus (text: string): StatusSample {
    const s = sections(text)
    const first = (key: string): string | undefined => s.get(key)?.[0]?.trim() || undefined
    const uptime = num(first('uptime')?.split(/\s+/)[0])
    const loadParts = first('load')?.split(/\s+/) ?? []
    const load = loadParts.slice(0, 3).map(Number)
    const tasks = /^(\d+)\/(\d+)$/.exec(loadParts[3] ?? '')
    const { cpu, cores } = parseCpu(s.get('cpu') ?? [])
    const page = num(first('page'))
    return {
        host: first('host'),
        kernel: first('kernel'),
        os: first('os'),
        uptimeSeconds: Number.isFinite(uptime) ? uptime : undefined,
        load: load.length === 3 && load.every(Number.isFinite) ? load as [number, number, number] : undefined,
        tasks: tasks ? { running: Number(tasks[1]), total: Number(tasks[2]) } : undefined,
        cpu,
        cores,
        memory: parseMemory(s.get('mem') ?? []),
        disks: parseDisks(s.get('df') ?? []),
        processes: parseProcesses(s.get('proc') ?? [], page > 0 ? page : 4096),
    }
}

export interface TopProcess {
    pid: number
    name: string
    /** % of one core since the previous sample (can exceed 100); undefined on the first sample */
    cpu?: number
    memoryBytes: number
    /** % of all memory */
    memory?: number
}

export interface ServerStatus extends Omit<StatusSample, 'processes' | 'cpu'> {
    /** % of all cores since the previous sample; undefined on the first sample */
    cpuPercent?: number
    top: TopProcess[]
    unsupported: boolean
}

const round1 = (n: number): number => Math.round(n * 10) / 10

/**
 * What the panel shows: CPU use since `prev`, and the busiest processes (by CPU, then memory;
 * by memory alone on the first sample).
 */
export function summarize (prev: StatusSample | undefined, cur: StatusSample, topN = 10): ServerStatus {
    const { processes, cpu, ...rest } = cur
    const dTotal = prev?.cpu && cpu ? cpu.total - prev.cpu.total : 0
    const cpuPercent = prev?.cpu && cpu && dTotal > 0
        ? round1(Math.min(100, Math.max(0, 100 * (dTotal - (cpu.idle - prev.cpu.idle)) / dTotal)))
        : undefined
    const before = new Map(prev?.processes.map(p => [p.pid, p.ticks]))
    const memTotal = cur.memory?.total
    const top: TopProcess[] = processes.map(p => {
        const old = before.get(p.pid)
        const procCpu = dTotal > 0 && old !== undefined && p.ticks >= old ? round1(100 * cur.cores * (p.ticks - old) / dTotal) : undefined
        return {
            pid: p.pid,
            name: p.name,
            cpu: cpuPercent === undefined ? undefined : procCpu ?? 0,
            memoryBytes: p.rssBytes,
            memory: memTotal ? round1(100 * p.rssBytes / memTotal) : undefined,
        }
    })
    top.sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0) || b.memoryBytes - a.memoryBytes || a.pid - b.pid)
    return { ...rest, cpuPercent, top: top.slice(0, topN), unsupported: isUnsupported(cur) }
}


/** "1.5 GB" */
export function formatBytes (n: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
    let i = 0
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024
        i++
    }
    return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
}

export interface BriefStatus {
    /** % of all cores; undefined until the second sample */
    cpu?: number
    memory?: number
    /** Usage of the root file system (or the first one) */
    disk?: number
    diskMount?: string
    /** 90% or more somewhere */
    high: boolean
}

/** The three numbers of the status bar */
export function briefStatus (st: ServerStatus): BriefStatus {
    const memory = st.memory && st.memory.total > 0 ? Math.round(100 * (st.memory.total - st.memory.available) / st.memory.total) : undefined
    const root = st.disks.find(d => d.mount === '/') ?? st.disks[0]
    const disk = root && root.used + root.available > 0 ? Math.round(100 * root.used / (root.used + root.available)) : undefined
    const cpu = st.cpuPercent === undefined ? undefined : Math.round(st.cpuPercent)
    return { cpu, memory, disk, diskMount: root?.mount, high: [cpu, memory, disk].some(v => v !== undefined && v >= 90) }
}

/** "CPU 23%  MEM 54%  DISK 71%" — parts without data are left out (CPU on the first sample) */
export function briefText (b: BriefStatus): string {
    return [
        b.cpu !== undefined ? `CPU ${b.cpu}%` : undefined,
        b.memory !== undefined ? `MEM ${b.memory}%` : undefined,
        b.disk !== undefined ? `DISK ${b.disk}%` : undefined,
    ].filter(Boolean).join('  ')
}
