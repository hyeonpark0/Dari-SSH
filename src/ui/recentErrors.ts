/**
 * "Recent Errors…": the error-level log messages of the last hour, 24 hours or 7 days grouped by
 * where they come from (systemd unit, program, kernel), most messages first. Read-only. Picking a
 * group opens all its lines as text and, for a systemd unit, offers to follow its journal.
 *
 * `executeCommand('dari.recentErrors', { host | profileId, action: 'report', hours? })` returns the
 * parsed messages without showing anything.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import { DEFAULT_WINDOW, ERROR_WINDOWS, ErrorGroup, errorsScript, parseRecentErrors, Priority, RecentErrors } from '../ssh/recentErrors'
import { journalScript } from '../ssh/systemd'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { openStreamTerminal } from './followFile'
import { showOutput } from './outputDocument'

async function readErrors (ctx: CommandContext, profile: HostProfile, hours: number): Promise<RecentErrors> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 64 * 1024 * 1024, stdin: Buffer.from(errorsScript(hours)) })
        try {
            return parseRecentErrors(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the error logs: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

function rangeLabel (hours: number): string {
    switch (hours) {
        case 1: return t('last hour')
        case 24: return t('last 24 hours')
        case 168: return t('last 7 days')
        default: return t('last {0} hours', String(hours))
    }
}

function when (ms: number | undefined): string {
    if (ms === undefined) {
        return '?'
    }
    return new Date(ms).toLocaleString(vscode.env.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function priorityLabel (p: Priority | undefined): string | undefined {
    switch (p) {
        case 0: return 'emerg'
        case 1: return 'alert'
        case 2: return 'crit'
        default: return undefined
    }
}

function sourceLabel (r: RecentErrors): string {
    const where = r.source === 'journal' ? 'journal' : r.source ?? ''
    return r.viaSudo ? t('{0}, read with sudo', where) : where
}

/** No system log readable (journal or files exist but need root / a group) */
function needsAccess (r: RecentErrors): boolean {
    return !r.source && r.denied.length > 0
}

function summary (r: RecentErrors): string {
    if (needsAccess(r) && !r.groups.length) {
        return t('Error logs need root or the adm / systemd-journal group')
    }
    if (!r.groups.length) {
        return r.source || r.kernel.source ? t('No error messages in the {0}', rangeLabel(r.hours)) : t('No system log found')
    }
    const text = t('{0} error messages from {1} sources in the {2}', String(r.total), String(r.groups.length), rangeLabel(r.hours))
    return r.truncated ? `${text} · ${t('newest {0} only', String(r.limit))}` : text
}

function groupTitle (g: ErrorGroup): string {
    return g.kernel ? t('kernel') : g.source
}

function groupHeader (g: ErrorGroup): string {
    const extra = g.unit && g.unit !== g.source ? ` (${g.unit})` : ''
    return `${groupTitle(g)}${extra} — ${t('{0} messages, last {1}', String(g.count), when(g.last))}`
}

interface StatusNote {
    /** Codicon for the list */
    icon: string
    text: string
    /** Why, when known (sudo's error) */
    detail?: string
}

/** What the report says about how it was read: no severities, the kernel messages, cut at the limit */
function statusNotes (r: RecentErrors): StatusNote[] {
    const out: StatusNote[] = []
    if (r.format === 'keyword') {
        out.push({ icon: 'info', text: t('This log has no severity: lines with words like error, fail or fatal are shown') })
    }
    if (r.kernel.source === 'dmesg') {
        out.push({ icon: 'info', text: r.kernel.viaSudo ? t('Kernel messages: dmesg, read with sudo') : t('Kernel messages: dmesg') })
    } else if (r.kernel.error) {
        out.push({ icon: 'lock', text: t('Kernel messages not readable: {0}', r.kernel.error), detail: r.kernel.sudoError })
    }
    if (r.truncated) {
        out.push({ icon: 'warning', text: t('Only the newest {0} messages were read', String(r.limit)) })
    }
    return out
}

function notes (r: RecentErrors): string[] {
    const out: string[] = []
    if (r.source) {
        out.push(t('Source: {0}', sourceLabel(r)))
    }
    // Before the status notes, as in the list. Never next to the keyword note: that one comes with a log file (a source)
    if (needsAccess(r)) {
        out.push(t('Not readable: {0}', r.denied.join(', ')) + (r.sudoError ? ` (${r.sudoError})` : ''))
    }
    for (const n of statusNotes(r)) {
        out.push(n.detail ? `${n.text} (${n.detail})` : n.text)
    }
    return out
}

/** Everything as text: a section per source, all its lines */
function reportText (profile: HostProfile, r: RecentErrors): string {
    const lines = [`# ${t('Recent errors: {0}', profile.name)} — ${rangeLabel(r.hours)}, ${new Date(r.now).toLocaleString(vscode.env.language)}`, summary(r), ...notes(r), '']
    for (const g of r.groups) {
        lines.push(`## ${groupHeader(g)}`, ...g.lines, '')
    }
    return `${lines.join('\n')}\n`
}

function groupText (profile: HostProfile, r: RecentErrors, g: ErrorGroup): string {
    return `# ${profile.name}: ${groupHeader(g)} · ${rangeLabel(r.hours)}\n${g.lines.join('\n')}\n`
}

interface ErrorPick extends vscode.QuickPickItem {
    group?: ErrorGroup
    report?: boolean
    /** A time range to pick */
    hours?: number
}

function oneLine (s: string, max = 200): string {
    const line = s.replace(/\s*\n\s*/g, ' ⏎ ').trim()
    return line.length > max ? `${line.slice(0, max)}…` : line
}

function items (r: RecentErrors, follow: vscode.QuickInputButton): ErrorPick[] {
    const out: ErrorPick[] = r.groups.map(g => {
        const severity = priorityLabel(g.priority)
        return {
            label: `$(${g.kernel ? 'circuit-board' : severity ? 'flame' : 'error'}) ${plainLabel(groupTitle(g))}`,
            description: [
                t('{0}× · last {1}', String(g.count), when(g.last)),
                severity,
                g.unit && g.unit !== g.source ? g.unit : undefined,
            ].filter(Boolean).join(' · '),
            detail: oneLine(g.message),
            buttons: g.unit ? [follow] : undefined,
            group: g,
        }
    })
    if (r.groups.length) {
        out.push({ label: '', kind: vscode.QuickPickItemKind.Separator })
    }
    if (!r.groups.length && (r.source || r.kernel.source)) {
        out.push({ label: `$(check) ${t('No error messages in the {0}', rangeLabel(r.hours))}`, description: r.source ? sourceLabel(r) : undefined })
    } else if (r.source) {
        out.push({ label: `$(info) ${t('Source: {0}', sourceLabel(r))}`, report: true })
    }
    if (needsAccess(r)) {
        out.push({
            label: `$(lock) ${t('The system log needs root, or an account in the adm or systemd-journal group (sudo -n was not allowed)')}`,
            detail: `${r.denied.join(', ')}${r.sudoError ? ` — ${r.sudoError}` : ''}`,
        })
    } else if (!r.source) {
        out.push({ label: `$(info) ${t('No system log found (journal, /var/log/syslog, /var/log/messages, logread)')}` })
    }
    for (const n of statusNotes(r)) {
        out.push({ label: `$(${n.icon}) ${n.text}`, detail: n.detail })
    }
    return out
}

function followJournal (ctx: CommandContext, profile: HostProfile, unit: string): void {
    openStreamTerminal(ctx, profile, {
        script: journalScript(unit),
        label: unit,
        name: t('journal {0} ({1})', unit, profile.name),
    })
}

async function showErrors (ctx: CommandContext, profile: HostProfile, initialHours: number): Promise<void> {
    let hours = initialHours
    const qp = vscode.window.createQuickPick<ErrorPick>()
    const setTitle = (): void => {
        qp.title = `${t('Recent errors: {0}', profile.name)} — ${rangeLabel(hours)}`
    }
    setTitle()
    qp.placeholder = t('Reading the error logs…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const range: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('calendar'), tooltip: t('Time range') }
    const asText: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open as text') }
    const follow: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: t('Follow the journal') }
    qp.buttons = [range, refresh, asText]
    let result: RecentErrors | undefined
    let loading = 0
    /** The range list replaces the messages in the same picker until one is chosen */
    let choosingRange = false
    const load = async (): Promise<void> => {
        const id = ++loading
        qp.busy = true
        try {
            const r = await readErrors(ctx, profile, hours)
            if (id !== loading) {
                return
            }
            result = r
            // the range list stays while it is open
            if (!choosingRange) {
                qp.items = items(r, follow)
                qp.placeholder = summary(r)
            }
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            if (id === loading) {
                qp.busy = false
            }
        }
    }
    const pickRange = (): void => {
        choosingRange = true
        qp.value = ''
        qp.items = ERROR_WINDOWS.map(h => ({ label: `$(${h === hours ? 'check' : 'blank'}) ${rangeLabel(h)}`, hours: h }))
        qp.placeholder = t('Time range')
    }
    const openGroup = async (g: ErrorGroup): Promise<void> => {
        if (!result) {
            return
        }
        qp.hide()
        await showOutput(`${groupTitle(g)} (${profile.name})`, groupText(profile, result, g), 'log')
        if (g.unit) {
            const journal = t('Follow the journal')
            const pick = await vscode.window.showInformationMessage(t('{0}: {1} error messages in the {2}', g.unit, String(g.count), rangeLabel(result.hours)), journal)
            if (pick === journal) {
                followJournal(ctx, profile, g.unit)
            }
        }
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            choosingRange = false
            void load()
        } else if (b === range) {
            pickRange()
        } else if (b === asText && result) {
            qp.hide()
            void showOutput(t('Recent errors: {0}', profile.name), reportText(profile, result), 'log')
        }
    })
    qp.onDidTriggerItemButton(e => {
        if (e.item.group?.unit) {
            qp.hide()
            followJournal(ctx, profile, e.item.group.unit)
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (choosingRange) {
            if (pick?.hours !== undefined) {
                choosingRange = false
                hours = pick.hours
                setTitle()
                qp.items = []
                qp.placeholder = t('Reading the error logs…')
                void load()
            }
        } else if (pick?.group) {
            void openGroup(pick.group)
        } else if (pick?.report && result) {
            qp.hide()
            void showOutput(t('Recent errors: {0}', profile.name), reportText(profile, result), 'log')
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

function hoursArg (arg: unknown): number {
    const h = arg && typeof arg === 'object' ? Number((arg as { hours?: unknown }).hours) : NaN
    return Number.isFinite(h) && h > 0 ? h : DEFAULT_WINDOW
}

export function registerRecentErrorsCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('recentErrors', t('Recent errors'), async (arg?: unknown): Promise<RecentErrors | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Recent errors'))
            if (!profile) {
                return undefined
            }
            const action = (arg && typeof arg === 'object' ? (arg as { action?: unknown }).action : undefined)
            if (action === 'report') {
                return readErrors(ctx, profile, hoursArg(arg))
            }
            await showErrors(ctx, profile, hoursArg(arg))
            return undefined
        }),
    ]
}
