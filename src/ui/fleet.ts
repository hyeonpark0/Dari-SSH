/**
 * "Fleet Overview…": the health of many hosts in one read-only table (load, memory, swap, the fullest
 * disk, failed systemd units, a pending reboot, the clock), worst first. Hosts are read like "Run
 * Command on Hosts" does it (shared connections, 5 at a time), one `sh -s` script each; a host that
 * cannot be reached becomes a row with the reason instead of stopping the run. The tab has Refresh
 * and Host Status buttons; `executeCommand('dari.fleetOverview', { hosts | profileIds | group | all })`
 * runs without the picker and returns the rows.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, mapLimit } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { normalizeGroup } from '../config/groupMove'
import { FleetRow, formatFleetTable, groupCounts, isFailure, rankRows, readHost, rowSummary, selectHosts, stateLabel } from '../ssh/fleet'
import { CommandContext } from './common'
import type { Register } from './commands'
import { GroupNode, HostNode } from './hostTree'
import { PARALLEL, preselected } from './multiRun'
import { showOutput, updateOutput } from './outputDocument'
import { openServerStatus } from './serverStatus'

const CONTEXT_KEY = 'dari.fleetDocs'

interface FleetDoc {
    hostIds: string[]
    rows: FleetRow[]
}

/** Open fleet tabs (by URI) with their hosts, for Refresh and Host Status */
const docs = new Map<string, FleetDoc>()

function updateContext (): void {
    void vscode.commands.executeCommand('setContext', CONTEXT_KEY, [...new Set([...docs.keys()].map(u => vscode.Uri.parse(u).path))])
}

/** Shared connection, like Run Command on Hosts; never throws */
function sampleHost (ctx: CommandContext, profile: HostProfile, signal: AbortSignal): Promise<FleetRow> {
    return readHost(profile, () => ctx.manager.acquire(profile, { shared: true }), signal, {
        onError: e => ctx.logger.warn(`fleet ${profile.name}: ${errorMessage(e)}`),
    })
}

/** All hosts, 5 at a time, with a cancellable progress notification; rows in the order of `hosts` */
async function readHosts (ctx: CommandContext, hosts: HostProfile[]): Promise<FleetRow[]> {
    ctx.logger.info(`fleet overview of ${hosts.length} host(s)`)
    return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('SSH: reading {0} host(s)…', hosts.length), cancellable: true },
        async (progress, token) => {
            const abort = new AbortController()
            token.onCancellationRequested(() => abort.abort())
            let done = 0
            return mapLimit(hosts, PARALLEL, async h => {
                const row = await sampleHost(ctx, h, abort.signal)
                done++
                progress.report({ increment: 100 / hosts.length, message: t('{0}/{1} — {2}', done, hosts.length, h.name) })
                return row
            })
        },
    )
}

function reportText (rows: FleetRow[]): string {
    return `${formatFleetTable(rows, new Date(), vscode.env.language)}\n${t('Refresh, or open the status of one host, with the buttons at the top right of this tab.')}\n`
}

interface Pick extends vscode.QuickPickItem {
    all?: boolean
    group?: string
    id?: string
}

/** Hosts, groups (with their sub-groups) and "all hosts" in one multi-select list */
async function pickHosts (ctx: CommandContext): Promise<HostProfile[] | undefined> {
    const hosts = ctx.store.all()
    if (!hosts.length) {
        throw new Error(t('No hosts yet. Add one first.'))
    }
    const items: Pick[] = [
        { label: `$(server-environment) ${t('All hosts')}`, description: t('{0} hosts', hosts.length), all: true },
        ...groupCounts(hosts).map(g => ({ label: `$(folder) ${g.group}`, description: t('{0} hosts', g.count), group: g.group })),
        { label: t('Hosts'), kind: vscode.QuickPickItemKind.Separator },
        ...hosts.map(h => ({
            label: `$(${ctx.manager.isConnected(h.id) ? 'vm-running' : 'vm'}) ${h.name}`,
            description: describeProfile(h),
            detail: normalizeGroup(h.group),
            id: h.id,
        })),
    ]
    const picks = await vscode.window.showQuickPick(items, {
        title: t('SSH: Fleet overview'), canPickMany: true, matchOnDescription: true, matchOnDetail: true, ignoreFocusOut: true,
        placeHolder: t('Hosts or groups to check (read only, nothing is installed)'),
    })
    if (!picks?.length) {
        return undefined
    }
    return selectHosts(hosts, {
        all: picks.some(p => p.all),
        groups: picks.flatMap(p => (p.group ? [p.group] : [])),
        ids: picks.flatMap(p => (p.id ? [p.id] : [])),
    })
}

interface FleetArgs {
    hosts?: unknown
    profileIds?: unknown
    group?: unknown
    all?: unknown
    /** false: return the rows without opening the tab */
    show?: unknown
}

function hostsFromArgs (ctx: CommandContext, args: FleetArgs): HostProfile[] {
    const refs = [
        ...(Array.isArray(args.hosts) ? args.hosts : []),
        ...(Array.isArray(args.profileIds) ? args.profileIds : []),
    ]
    const picked = refs.map(ref => {
        const h = typeof ref === 'string' ? ctx.store.findByRef(ref) : undefined
        if (!h) {
            throw new Error(t('Unknown host: {0}', String(ref)))
        }
        return h
    })
    const all = ctx.store.all()
    const selected = selectHosts(all, { all: args.all === true, groups: typeof args.group === 'string' ? [args.group] : [] })
    return [...new Map([...picked, ...selected].map(h => [h.id, h])).values()]
}

async function fleetOverview (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<FleetRow[] | undefined> {
    let hosts: HostProfile[] | undefined
    let show = true
    if (clicked && typeof clicked === 'object' && !(clicked instanceof GroupNode) && !(clicked instanceof HostNode) && !(clicked instanceof vscode.Uri)) {
        const args = clicked as FleetArgs
        hosts = hostsFromArgs(ctx, args)
        show = args.show !== false
    } else if (clicked instanceof GroupNode || clicked instanceof HostNode) {
        // A group (or hosts selected in the list): no question, it only reads
        const ids = preselected(ctx, clicked, selected)
        hosts = ctx.store.all().filter(h => ids.has(h.id))
    } else {
        hosts = await pickHosts(ctx)
    }
    if (!hosts) {
        return undefined
    }
    if (!hosts.length) {
        throw new Error(t('No hosts to check'))
    }
    const rows = await readHosts(ctx, hosts)
    if (show) {
        const editor = await showOutput(t('Fleet overview ({0} hosts)', hosts.length), reportText(rows), 'log')
        docs.set(editor.document.uri.toString(), { hostIds: hosts.map(h => h.id), rows })
        updateContext()
    }
    notifyFailures(rows)
    return rankRows(rows)
}

function notifyFailures (rows: FleetRow[]): void {
    const failed = rows.filter(r => isFailure(r) && r.state !== 'cancelled').length
    if (failed) {
        void vscode.window.showWarningMessage(t('SSH: {0} of {1} host(s) could not be read. See the table for the reason.', failed, rows.length))
    }
}

function fleetDoc (uri: unknown): [string, FleetDoc] | undefined {
    const key = (uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri)?.toString()
    const doc = key ? docs.get(key) : undefined
    return key && doc ? [key, doc] : undefined
}

async function refresh (ctx: CommandContext, uri: unknown): Promise<FleetRow[] | undefined> {
    const found = fleetDoc(uri)
    if (!found) {
        throw new Error(t('Open a fleet overview tab first'))
    }
    const [key, doc] = found
    const hosts = doc.hostIds.map(id => ctx.store.get(id)).filter((h): h is HostProfile => !!h)
    if (!hosts.length) {
        throw new Error(t('No hosts to check'))
    }
    const rows = await readHosts(ctx, hosts)
    docs.set(key, { hostIds: hosts.map(h => h.id), rows })
    updateOutput(vscode.Uri.parse(key), reportText(rows))
    notifyFailures(rows)
    return rankRows(rows)
}

const STATE_ICON: Record<FleetRow['state'], string> = {
    unreachable: 'error', auth: 'error', timeout: 'error', error: 'error', critical: 'error', warning: 'warning', ok: 'pass', cancelled: 'circle-slash',
}

interface RowPick extends vscode.QuickPickItem {
    row?: FleetRow
    refresh?: boolean
}

/** The rows, worst first; picking one opens that host's Server Status */
async function hostStatus (ctx: CommandContext, uri: unknown): Promise<void> {
    const found = fleetDoc(uri)
    if (!found) {
        throw new Error(t('Open a fleet overview tab first'))
    }
    const items: RowPick[] = [
        { label: `$(refresh) ${t('Refresh')}`, refresh: true },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        ...rankRows(found[1].rows).map(r => ({
            label: `$(${STATE_ICON[r.state]}) ${r.host}`,
            description: `${stateLabel(r.state)} · ${r.target}`,
            detail: [rowSummary(r), ...r.problems.map(p => p.text)].filter(Boolean).join(' — '),
            row: r,
        })),
    ]
    const pick = await vscode.window.showQuickPick(items, { title: t('Server status of which host?'), matchOnDescription: true, matchOnDetail: true })
    if (pick?.refresh) {
        await refresh(ctx, vscode.Uri.parse(found[0]))
        return hostStatus(ctx, vscode.Uri.parse(found[0]))
    }
    const profile = pick?.row?.profileId ? ctx.store.get(pick.row.profileId) : undefined
    if (pick?.row && !profile) {
        throw new Error(t('Unknown host: {0}', pick.row.host))
    }
    if (profile) {
        openServerStatus(ctx, profile)
    }
}

export function registerFleetCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('fleetOverview', t('Fleet overview'), (clicked, selected) => fleetOverview(ctx, clicked, selected)),
        reg('fleetRefresh', t('Refresh fleet overview'), uri => refresh(ctx, uri)),
        reg('fleetHostStatus', t('Server status'), uri => hostStatus(ctx, uri)),
        // Closing the tab forgets its hosts (not on close events: changing the language closes and reopens)
        vscode.window.tabGroups.onDidChangeTabs(e => {
            let changed = false
            for (const tab of e.closed) {
                if (tab.input instanceof vscode.TabInputText && docs.delete(tab.input.uri.toString())) {
                    changed = true
                }
            }
            if (changed) {
                updateContext()
            }
        }),
    ]
}
