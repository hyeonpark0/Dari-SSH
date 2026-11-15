/**
 * Server status of connected hosts in the host list (`dari.hosts` view): CPU / memory / disk as the
 * item's description, refreshed about every 30 s while VS Code is focused (every 2 min otherwise).
 * Only hosts that are already connected are read: this never connects or asks for a password.
 * A host at 90% or more somewhere is colored (file decoration on the item's resourceUri, theme color
 * `dari.hostStatusWarningForeground`) and gets a warning icon. Scheduling lives in ../ssh/hostListStatus.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { errorMessage } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { ConnectionManager } from '../ssh/connectionManager'
import { HostReading, HostStatusEntry, HostStatusTracker, statusTooltipLines } from '../ssh/hostListStatus'
import { STATUS_SCRIPT_BRIEF } from '../ssh/serverStatus'
import { sampleStatus } from './serverStatus'

const SETTING = 'hostList.showStatus'
const SCHEME = 'dari-host-status'
/** A sample that takes longer is given up (and tried again on the next interval) */
const SAMPLE_TIMEOUT_MS = 20000

export function showStatusSetting (): boolean {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>(SETTING, true)
}

/** What the host tree needs */
export interface HostStatusSource {
    readonly onDidChange: vscode.Event<void>
    get (profileId: string): HostStatusEntry | undefined
    /** The uri the item carries so the warning color can be applied */
    resourceUri (profileId: string): vscode.Uri
    tooltipLines (profileId: string): string[] | undefined
}

export class HostStatusMonitor implements HostStatusSource, vscode.FileDecorationProvider, vscode.Disposable {
    private readonly tracker = new HostStatusTracker()
    private readonly changeEmitter = new vscode.EventEmitter<void>()
    readonly onDidChange = this.changeEmitter.event
    private readonly decorationEmitter = new vscode.EventEmitter<vscode.Uri[]>()
    readonly onDidChangeFileDecorations = this.decorationEmitter.event
    private readonly running = new Map<string, AbortController>()
    private readonly disposables: vscode.Disposable[] = []
    private timer: NodeJS.Timeout | undefined
    private changeTimer: NodeJS.Timeout | undefined
    private disposed = false

    constructor (private readonly manager: ConnectionManager, private readonly logger: Logger) {
        const sub = manager.onDidChange(() => this.syncHosts())
        this.disposables.push(
            new vscode.Disposable(() => sub.dispose()),
            vscode.window.registerFileDecorationProvider(this),
            vscode.window.onDidChangeWindowState(s => {
                if (s.focused) {
                    this.tracker.focused(Date.now())
                    this.wake()
                }
            }),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration(`${CONFIG_SECTION}.${SETTING}`)) {
                    this.syncHosts()
                }
            }),
        )
        this.syncHosts()
    }

    get (profileId: string): HostStatusEntry | undefined {
        return this.tracker.get(profileId)
    }

    resourceUri (profileId: string): vscode.Uri {
        return vscode.Uri.from({ scheme: SCHEME, path: '/' + encodeURIComponent(profileId) })
    }

    tooltipLines (profileId: string): string[] | undefined {
        const entry = this.tracker.get(profileId)
        if (!entry) {
            return undefined
        }
        const time = entry.reading ? new Date(entry.reading.time).toLocaleTimeString(vscode.env.language) : ''
        return statusTooltipLines(entry, time)
    }

    provideFileDecoration (uri: vscode.Uri): vscode.FileDecoration | undefined {
        if (uri.scheme !== SCHEME) {
            return undefined
        }
        const reading = this.tracker.get(decodeURIComponent(uri.path.slice(1)))?.reading
        if (!reading?.brief.high) {
            return undefined
        }
        return new vscode.FileDecoration('!', t('Server usage is 90% or more'), new vscode.ThemeColor('dari.hostStatusWarningForeground'))
    }

    /** Connected hosts (or none while the setting is off) */
    private syncHosts (): void {
        if (this.disposed) {
            return
        }
        const connected = showStatusSetting()
            ? new Set(this.manager.connections().filter(c => c.state === 'connected').map(c => c.profile.id))
            : new Set<string>()
        const removed = this.tracker.sync(connected, Date.now())
        for (const id of removed) {
            this.running.get(id)?.abort()
            this.running.delete(id)
        }
        if (removed.length) {
            this.decorationEmitter.fire(removed.map(id => this.resourceUri(id)))
            this.changed()
        }
        this.wake()
    }

    /** Starts what is due, then sleeps until the next host is due */
    private wake (): void {
        clearTimeout(this.timer)
        this.timer = undefined
        if (this.disposed) {
            return
        }
        const now = Date.now()
        for (const id of this.tracker.due(now)) {
            void this.sample(id)
        }
        const wait = this.tracker.nextWake(Date.now())
        if (wait !== undefined) {
            this.timer = setTimeout(() => this.wake(), Math.max(wait, 50))
        }
    }

    private async sample (id: string): Promise<void> {
        const conn = this.manager.get(id)
        if (!conn || conn.state !== 'connected') {
            // Not connected (any more): wait for the next interval instead of retrying at once
            this.tracker.fail(id, t('Not connected'), Date.now(), vscode.window.state.focused)
            return
        }
        if (!this.tracker.start(id)) {
            return
        }
        const abort = new AbortController()
        this.running.set(id, abort)
        const timeout = setTimeout(() => abort.abort(), SAMPLE_TIMEOUT_MS)
        const wasHigh = this.tracker.get(id)?.reading?.brief.high ?? false
        let reading: HostReading | undefined
        try {
            const sample = await sampleStatus(conn, abort.signal, STATUS_SCRIPT_BRIEF)
            // Only if the host was not disconnected (and maybe connected again) meanwhile
            if (this.running.get(id) === abort) {
                reading = this.tracker.finish(id, sample, Date.now(), vscode.window.state.focused)
            }
        } catch (e) {
            if (this.running.get(id) === abort) {
                this.tracker.fail(id, errorMessage(e), Date.now(), vscode.window.state.focused)
            }
            this.logger.debug(`host list status ${conn.profile.name}: ${errorMessage(e)}`)
        } finally {
            clearTimeout(timeout)
        }
        if (this.disposed || this.running.get(id) !== abort) {
            return
        }
        this.running.delete(id)
        if ((reading?.brief.high ?? false) !== wasHigh) {
            this.decorationEmitter.fire([this.resourceUri(id)])
        }
        this.changed()
        this.wake()
    }

    /** Several hosts finishing together refresh the tree once */
    private changed (): void {
        if (!this.changeTimer) {
            this.changeTimer = setTimeout(() => {
                this.changeTimer = undefined
                if (!this.disposed) {
                    this.changeEmitter.fire()
                }
            }, 100)
        }
    }

    dispose (): void {
        this.disposed = true
        clearTimeout(this.timer)
        clearTimeout(this.changeTimer)
        for (const a of this.running.values()) {
            a.abort()
        }
        this.running.clear()
        this.tracker.clear()
        for (const d of this.disposables) {
            d.dispose()
        }
        this.changeEmitter.dispose()
        this.decorationEmitter.dispose()
    }
}
