/**
 * Disk usage of a remote folder: the size of each file and folder directly inside, from the
 * server's own du (GNU, BSD and BusyBox all have `du -a -k -x` and a depth limit), plus the disk it
 * is on (df) and which entries are other mounted disks (not counted, -x). Nothing is installed.
 * No `vscode` import (unit tested).
 */
import { posix as posixPath } from 'path'
import { shellQuote } from '../core/util'

export const DU_MARKER = '@@dari-du 1'

export interface DiskEntry {
    name: string
    path: string
    /** Space used, in KiB (blocks, like du: sparse files count what they really use) */
    kb: number
    dir: boolean
    /** Another disk mounted here: du -x does not count it, open it to measure that disk */
    mount: boolean
}

export interface DiskUsage {
    path: string
    totalKb: number
    /** Largest first */
    entries: DiskEntry[]
    /** The disk the folder is on */
    disk?: { sizeKb: number, usedKb: number, availKb: number, mount: string }
    /** Folders du could not read (permission denied): the sizes are lower than the truth */
    unreadable: number
}

export function normalizeDir (p: string): string {
    const n = posixPath.normalize('/' + p)
    return n.length > 1 ? n.replace(/\/+$/, '') : n
}

/** Sent through `sh -c`; -d 1 (GNU 8.6+, BusyBox, BSD) or --max-depth=1 (older GNU) */
export function diskUsageScript (dir: string): string {
    const d = shellQuote(normalizeDir(dir))
    return [
        `D=${d}`,
        `echo '${DU_MARKER}'`,
        "[ -d \"$D\" ] || { echo '@@notdir'; exit 0; }",
        "echo '@@df'; df -Pk -- \"$D\" 2>/dev/null | tail -n 1",
        "echo '@@dirs'; find \"$D\" -mindepth 1 -maxdepth 1 -type d 2>/dev/null",
        "echo '@@mounts'; awk '{ print $2 }' /proc/mounts 2>/dev/null",
        "if du -d 0 /dev/null >/dev/null 2>&1; then DEPTH='-d 1'; else DEPTH='--max-depth=1'; fi",
        "echo '@@du'; du -akx $DEPTH -- \"$D\"",
        "echo '@@end'",
    ].join('\n')
}

/** /proc/mounts writes spaces and the like as octal escapes (\040) */
function unescapeMount (s: string): string {
    return s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)))
}

export function parseDiskUsage (dir: string, stdout: string, stderr = ''): DiskUsage {
    const path = normalizeDir(dir)
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(DU_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const sections = new Map<string, string[]>()
    let current: string[] | undefined
    for (const line of lines.slice(start + 1)) {
        if (/^@@[a-z]+$/.test(line)) {
            if (line === '@@notdir') {
                throw new Error(`not a folder: ${path}`)
            }
            current = []
            sections.set(line, current)
            continue
        }
        current?.push(line)
    }
    const prefix = path === '/' ? '/' : `${path}/`
    const dirs = new Set(sections.get('@@dirs') ?? [])
    const mounts = new Set((sections.get('@@mounts') ?? []).map(unescapeMount))
    const out: DiskUsage = { path, totalKb: 0, entries: [], unreadable: 0 }
    for (const line of sections.get('@@du') ?? []) {
        // A name with a newline in it splits its line: only well-formed "size<TAB>path" lines count
        const m = /^(\d+)[\t](.+)$/.exec(line)
        if (!m) {
            continue
        }
        const kb = Number(m[1])
        const p = m[2].length > 1 ? m[2].replace(/\/+$/, '') : m[2]
        if (p === path) {
            out.totalKb = kb
        } else if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
            out.entries.push({ name: p.slice(prefix.length), path: p, kb, dir: dirs.has(p), mount: mounts.has(p) })
        }
    }
    out.entries.sort((a, b) => b.kb - a.kb || a.name.localeCompare(b.name))
    const df = /^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec((sections.get('@@df') ?? [])[0] ?? '')
    if (df) {
        out.disk = { sizeKb: Number(df[1]), usedKb: Number(df[2]), availKb: Number(df[3]), mount: df[4] }
    }
    out.unreadable = stderr.split('\n').filter(l => /Permission denied|can't (open|read)/i.test(l)).length
    return out
}

/** "1.5 GB" from KiB */
export function formatKb (kb: number): string {
    const units = ['KB', 'MB', 'GB', 'TB', 'PB']
    let v = kb
    let i = 0
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024
        i++
    }
    return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

/** A text bar for a share (0…1) */
export function bar (share: number, width = 12): string {
    const n = Math.max(0, Math.min(width, Math.round(share * width)))
    return '█'.repeat(n) + '░'.repeat(width - n)
}

const SYSTEM = /^\/(proc|sys|dev|run)(\/|$)/

/**
 * Deleting from this list is allowed only two levels down or deeper (/var/log/x, not /var or /):
 * a top-level folder is never what fills a disk by mistake. Never inside /proc, /sys, /dev, /run.
 */
export function canDelete (p: string): boolean {
    const n = normalizeDir(p)
    return n.split('/').filter(Boolean).length >= 2 && !SYSTEM.test(n)
}

export function deleteCommand (p: string): string {
    if (!canDelete(p)) {
        throw new Error(`refusing to delete ${p}`)
    }
    return `rm -rf -- ${shellQuote(normalizeDir(p))}`
}
