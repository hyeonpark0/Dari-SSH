/**
 * Server status of connected hosts in the host list: what each host shows ("CPU 12% · MEM 40% ·
 * DISK 71%") and when it is read again. Only hosts that are already connected are read (never a
 * new connection or a password prompt), one brief sample per host per interval, never two at once.
 * No `vscode` import (unit tested): the caller passes the clock, the focus state and the samples.
 */
import { t } from '../core/l10n'
import { BriefStatus, briefStatus, formatBytes, ServerStatus, StatusSample, summarize } from './serverStatus'

/** While VS Code is focused */
export const HOST_STATUS_INTERVAL_MS = 30000
/** While VS Code is in the background */
export const HOST_STATUS_BACKGROUND_MS = 120000
/** The first sample has no CPU use yet: the second one comes soon */
export const HOST_STATUS_SECOND_SAMPLE_MS = 2000
/** No /proc on the server (not Linux): try again rarely */
export const HOST_STATUS_UNSUPPORTED_MS = 600000

export interface HostReading {
    status: ServerStatus
    brief: BriefStatus
    /** "CPU 12% · MEM 40% · DISK 71%"; empty when the server gave no numbers */
    text: string
    /** When it was sampled (ms since the epoch) */
    time: number
}

export interface HostStatusEntry {
    reading?: HostReading
    /** The last sample failed */
    error?: string
}

/** "CPU 12% · MEM 40% · DISK 71%" — parts without data are left out (CPU on the first sample) */
export function hostStatusText (b: BriefStatus): string {
    return [
        b.cpu !== undefined ? `CPU ${b.cpu}%` : undefined,
        b.memory !== undefined ? `MEM ${b.memory}%` : undefined,
        b.disk !== undefined ? `DISK ${b.disk}%` : undefined,
    ].filter(Boolean).join(' · ')
}

/** Which of the three values are 90% or more (the status bar's threshold) */
export function highParts (b: BriefStatus): string[] {
    return ([['CPU', b.cpu], ['MEM', b.memory], ['DISK', b.disk]] as [string, number | undefined][])
        .filter(([, v]) => v !== undefined && v >= 90)
        .map(([k]) => k)
}

/** How long until the next sample of a host */
export function nextDelay (r: { hasCpu: boolean, unsupported: boolean, failed: boolean, focused: boolean }): number {
    if (r.unsupported) {
        return HOST_STATUS_UNSUPPORTED_MS
    }
    if (!r.hasCpu && !r.failed) {
        return HOST_STATUS_SECOND_SAMPLE_MS
    }
    return r.focused ? HOST_STATUS_INTERVAL_MS : HOST_STATUS_BACKGROUND_MS
}

/** Tooltip lines of a host's reading; `time` is the sampled time already formatted for display */
export function statusTooltipLines (entry: HostStatusEntry, time: string): string[] {
    if (entry.error && !entry.reading) {
        return [t('Cannot read the server status: {0}', entry.error)]
    }
    const r = entry.reading
    if (!r) {
        return [t('Reading the server status…')]
    }
    const st = r.status
    if (st.unsupported) {
        return [t('Server status is only available on Linux servers')]
    }
    const lines: string[] = []
    if (r.brief.cpu === undefined) {
        lines.push(t('CPU: measuring…'))
    } else if (st.cores > 1) {
        lines.push(t('CPU: {0}% of {1} cores', r.brief.cpu, st.cores))
    } else {
        lines.push(t('CPU: {0}%', r.brief.cpu))
    }
    if (st.memory && r.brief.memory !== undefined) {
        lines.push(t('Memory: {0} / {1} ({2}%)', formatBytes(st.memory.total - st.memory.available), formatBytes(st.memory.total), r.brief.memory))
    }
    const disk = st.disks.find(d => d.mount === r.brief.diskMount)
    if (disk && r.brief.disk !== undefined) {
        lines.push(t('Disk {0}: {1}% used, {2} free', disk.mount, r.brief.disk, formatBytes(disk.available)))
    }
    const high = highParts(r.brief)
    if (high.length) {
        lines.push(t('90% or more: {0}', high.join(', ')))
    }
    lines.push(t('Sampled at {0}', time))
    return lines
}

interface Host {
    prev?: StatusSample
    entry: HostStatusEntry
    busy: boolean
    /** When the next sample is due (ms since the epoch) */
    nextAt: number
    /** When the last sample finished, for catching up after the window is focused again */
    lastAt?: number
}

/** Per-host state and schedule. The caller runs the samples and keeps one timer for `nextWake`. */
export class HostStatusTracker {
    private readonly hosts = new Map<string, Host>()

    /** Follow the connected hosts: new ones are due now, gone ones are forgotten. Returns the removed ids. */
    sync (connected: Iterable<string>, now: number): string[] {
        const keep = new Set(connected)
        const removed: string[] = []
        for (const id of [...this.hosts.keys()]) {
            if (!keep.has(id)) {
                this.hosts.delete(id)
                removed.push(id)
            }
        }
        for (const id of keep) {
            if (!this.hosts.has(id)) {
                this.hosts.set(id, { entry: {}, busy: false, nextAt: now })
            }
        }
        return removed
    }

    ids (): string[] {
        return [...this.hosts.keys()]
    }

    get (id: string): HostStatusEntry | undefined {
        return this.hosts.get(id)?.entry
    }

    /** Hosts to sample now: due, and no sample of theirs still running */
    due (now: number): string[] {
        return [...this.hosts.entries()].filter(([, h]) => !h.busy && h.nextAt <= now).map(([id]) => id)
    }

    /** Marks a sample as running; false if the host is unknown or already being read */
    start (id: string): boolean {
        const h = this.hosts.get(id)
        if (!h || h.busy) {
            return false
        }
        h.busy = true
        return true
    }

    /** A sample arrived. Returns the new reading (undefined if the host was forgotten meanwhile). */
    finish (id: string, sample: StatusSample, now: number, focused: boolean): HostReading | undefined {
        const h = this.hosts.get(id)
        if (!h) {
            return undefined
        }
        const status = summarize(h.prev, sample, 0)
        const brief = briefStatus(status)
        h.prev = sample
        h.busy = false
        h.lastAt = now
        h.entry = { reading: { status, brief, text: hostStatusText(brief), time: now } }
        h.nextAt = now + nextDelay({ hasCpu: brief.cpu !== undefined, unsupported: status.unsupported, failed: false, focused })
        return h.entry.reading
    }

    /** A sample failed: the old numbers are dropped (they would be stale) and it is tried again later */
    fail (id: string, message: string, now: number, focused: boolean): void {
        const h = this.hosts.get(id)
        if (!h) {
            return
        }
        h.busy = false
        h.lastAt = now
        h.prev = undefined
        h.entry = { error: message }
        h.nextAt = now + nextDelay({ hasCpu: false, unsupported: false, failed: true, focused })
    }

    /** The window got the focus back: a host waiting for the slow background interval is read on the normal one */
    focused (now: number): void {
        for (const h of this.hosts.values()) {
            if (h.lastAt !== undefined && !h.entry.reading?.status.unsupported) {
                h.nextAt = Math.min(h.nextAt, Math.max(now, h.lastAt + HOST_STATUS_INTERVAL_MS))
            }
        }
    }

    /** Ms until the earliest due host that is not being read; undefined when there is nothing to wait for */
    nextWake (now: number): number | undefined {
        let next: number | undefined
        for (const h of this.hosts.values()) {
            if (!h.busy && (next === undefined || h.nextAt < next)) {
                next = h.nextAt
            }
        }
        return next === undefined ? undefined : Math.max(0, next - now)
    }

    clear (): void {
        this.hosts.clear()
    }
}
