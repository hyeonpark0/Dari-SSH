/**
 * "Timers (systemd)…": the timers of a server in a list (a service whose last run failed first, then
 * by next run), with schedule, next / last run and enabled state, and per timer: the activated
 * service's status and journal, run it now, start / stop and enable / disable the timer, the unit
 * files, copy the name. Uses the server's own systemctl and journalctl; changes need root, so other
 * accounts use passwordless sudo, or a terminal where sudo can ask (like services).
 *
 * From keybindings, other extensions or tests:
 * - `{ host | profileId, action: 'report' }` returns the parsed list without showing anything;
 * - `{ host | profileId, timer: "backup" or "backup.timer", action }` runs the action right away (no
 *   confirmation: the caller chose it) and returns its result: the text for status / cat (also shown
 *   in a tab), `{ ok, problem?, message? }` for changes.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { sh } from '../sftp/shellFs'
import { actionCommand, journalScript, shortName, statusCommand, SystemctlCommand, terminalActionCommand } from '../ssh/systemd'
import {
    activatedService, parseTimerList, serviceFailed, shortTimerName, terminalTimerActionCommand, Timer, TimerAction, timerActionCommand,
    timerCatCommand, TimerList, timersScript,
} from '../ssh/timers'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { openStreamTerminal } from './followFile'
import { showOutput } from './outputDocument'
import { SystemctlChange, systemctlChange } from './services'

type Action = TimerAction | 'run' | 'journal' | 'status' | 'cat' | 'copy'
const ACTIONS: Action[] = ['status', 'journal', 'run', 'start', 'stop', 'enable', 'disable', 'cat', 'copy']

export interface TimerReport extends TimerList {
    /** How the list was read: plain systemctl, or through sudo -n */
    systemctl: SystemctlCommand
}

/** How listing worked on each host (plain or through sudo), for this session */
const listCommands = new Map<string, SystemctlCommand>()

function problemMessage (profile: HostProfile, list: TimerList): string {
    switch (list.problem) {
        case 'missing':
            return t('{0}: no systemctl on this server (it does not use systemd)', profile.name)
        case 'notrunning':
            return t('{0}: systemd is not running on this server (a container, WSL or another init system)', profile.name)
        default:
            return t('{0}: systemctl failed: {1}', profile.name, list.error || t('no error message'))
    }
}

/** Lists the timers; plain systemctl first, sudo -n when it cannot talk to systemd (no D-Bus) */
async function listTimers (ctx: CommandContext, profile: HostProfile): Promise<TimerReport> {
    return withConnection(ctx, profile, async conn => {
        const known = listCommands.get(profile.id)
        const tries: SystemctlCommand[] = known ? [known] : ['systemctl', 'sudo -n systemctl']
        let first: TimerList | undefined
        for (const systemctl of tries) {
            const r = await conn.exec('sh -s', { maxBytes: 8 * 1024 * 1024, stdin: Buffer.from(timersScript(systemctl)) })
            let list: TimerList
            try {
                list = parseTimerList(r.stdout.toString('utf8'))
            } catch {
                throw new Error(t('{0}: could not list timers: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
            }
            if (!list.problem) {
                listCommands.set(profile.id, systemctl)
                return { ...list, systemctl }
            }
            first ??= list
            if (list.problem !== 'failed' || list.uid === 0) {
                break
            }
        }
        listCommands.delete(profile.id)
        throw new Error(problemMessage(profile, first!))
    })
}

function icon (tm: Timer): string {
    if (serviceFailed(tm.service)) {
        return 'error'
    }
    if (tm.service && (tm.service.active === 'activating' || tm.service.active === 'active' || tm.service.active === 'reloading')) {
        return 'loading~spin'
    }
    if (tm.active !== 'active') {
        return 'circle-outline'
    }
    return 'watch'
}

/** "exit-code" with status 3 → "failed (exit 3)" */
function lastResult (tm: Timer): string {
    const s = tm.service
    if (!s) {
        return ''
    }
    if (s.active === 'activating' || s.active === 'active' || s.active === 'reloading') {
        return t('running now')
    }
    if (!serviceFailed(s)) {
        return ''
    }
    return s.result === 'exit-code' && s.status !== undefined
        ? t('last run failed (exit {0})', String(s.status))
        : t('last run failed ({0})', s.result || s.active)
}

function detail (tm: Timer): string {
    const parts: string[] = []
    if (tm.next) {
        parts.push(t('next {0}', tm.left ? `${tm.next} (${tm.left})` : tm.next))
    } else if (tm.active !== 'active') {
        parts.push(t('not running'))
    }
    if (tm.last) {
        parts.push(t('last {0}', tm.passed ? `${tm.last} (${tm.passed})` : tm.last))
    }
    parts.push(tm.enabled, lastResult(tm))
    return parts.filter(Boolean).join(' · ')
}

function actionLabel (tm: Timer, action: Action): string {
    const service = activatedService(tm)
    switch (action) {
        case 'status': return `$(info) ${t('Service status (systemctl status {0})', shortName(service))}`
        case 'journal': return `$(output) ${t('Follow the service journal (journalctl -f)')}`
        case 'run': return `$(play) ${t('Run now (start {0})', shortName(service))}`
        case 'start': return `$(debug-start) ${t('Start the timer')}`
        case 'stop': return `$(debug-stop) ${t('Stop the timer')}`
        case 'enable': return `$(pass) ${t('Enable (start at boot)')}`
        case 'disable': return `$(circle-slash) ${t('Disable (do not start at boot)')}`
        case 'cat': return `$(file-code) ${t('Show the unit files')}`
        case 'copy': return `$(copy) ${t('Copy the timer name')}`
    }
}

function available (tm: Timer, action: Action): boolean {
    const service = activatedService(tm)
    const running = tm.active === 'active'
    switch (action) {
        case 'status':
        case 'journal':
            return !!service
        case 'run':
            return !!service && !['active', 'activating', 'reloading'].includes(tm.service?.active ?? '')
        case 'start': return !running
        case 'stop': return running
        case 'enable': return tm.enabled === 'disabled'
        case 'disable': return tm.enabled === 'enabled'
        default: return true
    }
}

async function confirmChange (profile: HostProfile, tm: Timer, action: Action): Promise<boolean> {
    const name = shortTimerName(tm.unit)
    if (action === 'stop') {
        const yes = t('Stop')
        return await vscode.window.showWarningMessage(t('Stop the timer {0} on {1}?', name, profile.name), {
            modal: true, detail: t('{0} does not run on schedule until the timer is started again (or the server restarts, if the timer is enabled).', tm.activates || name),
        }, yes) === yes
    }
    if (action === 'disable') {
        const yes = t('Disable')
        return await vscode.window.showWarningMessage(t('Disable the timer {0} on {1}? It will not start at the next boot.', name, profile.name), {
            modal: true, detail: t('It keeps running until the server restarts; stop it too to end the schedule now.'),
        }, yes) === yes
    }
    return true
}

type ChangeAction = TimerAction | 'run'

async function change (ctx: CommandContext, profile: HostProfile, uid: number, tm: Timer, action: ChangeAction): Promise<SystemctlChange> {
    const service = activatedService(tm)
    const name = action === 'run' ? shortName(service) : shortTimerName(tm.unit)
    const unit = action === 'run' ? service : tm.unit
    const progress = {
        run: t('Running {0}…', name), start: t('Starting {0}…', name), stop: t('Stopping {0}…', name),
        enable: t('Enabling {0}…', name), disable: t('Disabling {0}…', name),
    }[action]
    const r = await systemctlChange(ctx, profile, uid, action === 'run'
        ? { command: s => actionCommand(s, 'start', service), terminal: terminalActionCommand('start', service), display: `systemctl start ${unit}`, progress }
        : { command: s => timerActionCommand(s, action, tm.unit), terminal: terminalTimerActionCommand(action, tm.unit), display: `systemctl ${action} ${unit}`, progress })
    if (r.ok) {
        const done = {
            run: t('{0} ran', name), start: t('{0} started', name), stop: t('{0} stopped', name),
            enable: t('{0} enabled', name), disable: t('{0} disabled', name),
        }[action]
        void vscode.window.setStatusBarMessage(`$(check) ${done}`, 5000)
        return r
    }
    if (r.problem === 'denied') {
        throw new Error(t('{0}: changing timers needs root, and this account may not use sudo for systemctl', profile.name))
    }
    if (r.problem === 'failed') {
        // systemctl itself failed (the job exited non-zero…): offer what tells why
        const journal = t('Follow the journal')
        const status = t('Status')
        const buttons = service ? [journal, status] : []
        void vscode.window.showErrorMessage(t('{0}: {1}', name, r.message), ...buttons).then(pick => {
            const next = pick === journal ? 'journal' : pick === status ? 'status' : undefined
            if (next) {
                runAction(ctx, profile, uid, tm, next, false).catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
            }
        })
    }
    return r
}

async function runAction (ctx: CommandContext, profile: HostProfile, uid: number, tm: Timer, action: Action, confirm: boolean): Promise<unknown> {
    const service = activatedService(tm)
    if ((action === 'status' || action === 'journal' || action === 'run') && !service) {
        throw new Error(t('{0}: the timer activates {1}, not a service', profile.name, tm.activates || '?'))
    }
    switch (action) {
        case 'journal':
            openStreamTerminal(ctx, profile, {
                script: journalScript(service),
                label: shortName(service),
                name: t('journal {0} ({1})', shortName(service), profile.name),
            })
            return undefined
        case 'status':
        case 'cat': {
            const command = action === 'status' ? statusCommand(service) : timerCatCommand(tm)
            const r = await withConnection(ctx, profile, conn => conn.exec(sh(command), { maxBytes: 4 * 1024 * 1024 }))
            const text = r.stdout.toString('utf8')
            if (!text.trim()) {
                throw new Error(r.stderr.trim() || t('exit code {0}', String(r.code)))
            }
            await showOutput(action === 'status' ? t('{0} status ({1})', shortName(service), profile.name) : `${tm.unit} (${profile.name})`, text, action === 'status' ? 'log' : 'ini')
            return text
        }
        case 'copy':
            await vscode.env.clipboard.writeText(tm.unit)
            void vscode.window.setStatusBarMessage(t('Copied {0}', tm.unit), 3000)
            return undefined
        default:
            if (confirm && !await confirmChange(profile, tm, action)) {
                return undefined
            }
            return change(ctx, profile, uid, tm, action)
    }
}

interface ActionPick extends vscode.QuickPickItem {
    action: Action
}

async function pickAction (ctx: CommandContext, profile: HostProfile, uid: number, tm: Timer): Promise<void> {
    const items: ActionPick[] = ACTIONS.filter(a => available(tm, a)).map(a => ({ label: actionLabel(tm, a), action: a }))
    const pick = await vscode.window.showQuickPick(items, {
        title: `${shortTimerName(tm.unit)} · ${profile.name}`,
        placeHolder: [tm.schedules.join(', '), tm.activates && `→ ${tm.activates}`, detail(tm)].filter(Boolean).join(' · '),
    })
    if (pick) {
        await runAction(ctx, profile, uid, tm, pick.action, true)
    }
}

interface TimerPick extends vscode.QuickPickItem {
    timer: Timer
}

async function showTimers (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<TimerPick>()
    qp.title = t('Timers: {0}', profile.name)
    qp.placeholder = t('Pick a timer')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    qp.buttons = [refresh]
    const journal: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: t('Follow the service journal') }
    const status: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('info'), tooltip: t('Service status') }
    let loaded: TimerReport | undefined
    const render = (): void => {
        if (!loaded) {
            return
        }
        const all = loaded.timers
        qp.items = all.map(tm => ({
            label: `$(${icon(tm)}) ${shortTimerName(tm.unit)}`,
            description: [tm.schedules.join(', '), tm.description].filter(Boolean).join(' · '),
            detail: detail(tm),
            buttons: activatedService(tm) ? [journal, status] : [],
            timer: tm,
        }))
        const waiting = all.filter(tm => tm.active === 'active').length
        const failed = all.filter(tm => serviceFailed(tm.service)).length
        qp.placeholder = all.length
            ? t('Pick a timer ({0} active, {1} with a failed last run){2}', String(waiting), String(failed), loaded.systemctl === 'sudo -n systemctl' ? ' · sudo' : '')
            : t('No timers on {0}', profile.name)
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            loaded = await listTimers(ctx, profile)
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (tm: Timer, action: Action | undefined): void => {
        qp.hide()
        const uid = loaded?.uid ?? -1
        const job = action ? runAction(ctx, profile, uid, tm, action, true) : pickAction(ctx, profile, uid, tm)
        job.catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        }
    })
    qp.onDidTriggerItemButton(e => run(e.item.timer, e.button === journal ? 'journal' : 'status'))
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick) {
            run(pick.timer, undefined)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

/** `{ timer, action }` from a keybinding, another extension or a test */
async function direct (ctx: CommandContext, profile: HostProfile, ref: string, action: unknown): Promise<unknown> {
    const list = await listTimers(ctx, profile)
    const unit = ref.endsWith('.timer') ? ref : `${ref}.timer`
    const tm = list.timers.find(x => x.unit === unit)
    if (!tm) {
        throw new Error(t('{0}: no timer {1}', profile.name, ref))
    }
    // SEC-26: a change runs straight away only in test mode; otherwise the action menu (and its confirmation)
    if (typeof action === 'string' && (ACTIONS as string[]).includes(action) && runsUnattended(ctx.testMode, action, ['status', 'journal', 'cat', 'copy'])) {
        return runAction(ctx, profile, list.uid, tm, action as Action, false)
    }
    await pickAction(ctx, profile, list.uid, tm)
    return undefined
}

export function registerTimerCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('timers', t('Timers'), async (arg?: unknown) => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Timers (systemd)'))
            if (!profile) {
                return undefined
            }
            const { timer, action } = (arg && typeof arg === 'object' ? arg : {}) as { timer?: unknown, action?: unknown }
            if (action === 'report') {
                return listTimers(ctx, profile)
            }
            if (typeof timer === 'string' && timer) {
                return direct(ctx, profile, timer, action)
            }
            await showTimers(ctx, profile)
            return undefined
        }),
    ]
}
