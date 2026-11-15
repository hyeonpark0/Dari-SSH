/**
 * Status of this PC for the status bar (when no SSH terminal is active): CPU, memory and the system
 * disk from Node's `os` and `fs.statfs`, in the same shape as a server sample so the same summary
 * and text can be used. No `vscode` import (unit tested).
 */
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import { CpuTimes, DiskUsage, MemoryUsage, StatusSample } from '../ssh/serverStatus'

export function cpuTimes (cpus: os.CpuInfo[]): CpuTimes | undefined {
    if (!cpus.length) {
        return undefined
    }
    let total = 0
    let idle = 0
    for (const { times } of cpus) {
        total += times.user + times.nice + times.sys + times.idle + times.irq
        idle += times.idle
    }
    return { total, idle }
}

/**
 * Memory that can be used without swapping, from `vm_stat` (macOS). `os.freemem()` there counts only
 * completely free pages, so memory would always look nearly full.
 */
export function availableFromVmStat (output: string): number | undefined {
    const page = Number(/page size of (\d+) bytes/.exec(output)?.[1])
    if (!page) {
        return undefined
    }
    const pages = (name: string): number => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(output)?.[1] ?? 0)
    return (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * page
}

function vmStat (): Promise<string> {
    return new Promise(resolve => {
        execFile('vm_stat', { timeout: 2000 }, (err, stdout) => resolve(err ? '' : stdout))
    })
}

/** The disk of the system: C:\ (or %SystemDrive%) on Windows, / elsewhere */
export function systemRoot (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
    return platform === 'win32' ? `${(env.SystemDrive || 'C:').replace(/\\+$/, '')}\\` : '/'
}

async function disk (root: string): Promise<DiskUsage[]> {
    try {
        const s = await fs.promises.statfs(root)
        const size = s.blocks * s.bsize
        if (!size) {
            return []
        }
        return [{ filesystem: root, mount: root, size, used: (s.blocks - s.bfree) * s.bsize, available: s.bavail * s.bsize }]
    } catch {
        return []
    }
}

export async function sampleLocal (platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<StatusSample> {
    const cpus = os.cpus()
    const total = os.totalmem()
    let available = os.freemem()
    if (platform === 'darwin') {
        available = availableFromVmStat(await vmStat()) ?? available
    }
    const memory: MemoryUsage = { total, available: Math.min(available, total), swapTotal: 0, swapFree: 0 }
    // Windows has no load average (always 0, 0, 0)
    const load = os.loadavg()
    return {
        host: os.hostname(),
        kernel: `${os.type()} ${os.release()} ${os.arch()}`,
        uptimeSeconds: os.uptime(),
        load: platform === 'win32' ? undefined : [load[0], load[1], load[2]],
        cpu: cpuTimes(cpus),
        cores: cpus.length,
        memory,
        disks: await disk(systemRoot(platform, env)),
        processes: [],
    }
}
