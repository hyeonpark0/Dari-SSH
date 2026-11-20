/**
 * "Services (systemd)…": the services of a server in a list (failed first, then running), and per
 * service: follow the journal, status, start / stop / restart / reload, enable / disable, the unit
 * file, copy the name. Uses the server's own systemctl and journalctl; changes need root, so other
 * accounts use passwordless sudo, or a terminal where sudo can ask for the password.
 *
 * From keybindings or other extensions: `{ host | profileId, service: "nginx" or "nginx.service",
 * action }` runs the action right away (no confirmation: the caller chose it).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { sh } from '../sftp/shellFs'
import {
    actionCommand, catCommand, classifySudoError, isAccessDenied, isNotable, journalScript, listScript, parseServiceList, Service,
    ServiceAction, ServiceList, shortName, statusCommand, SystemctlCommand, terminalActionCommand,
} from '../ssh/systemd'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { openStreamTerminal } from './followFile'
import { showOutput } from './outputDocument'

type Action = ServiceAction | 'journal' | 'status' | 'cat' | 'copy'
const ACTIONS: Action[] = ['journal', 'status', 'start', 'stop', 'restart', 'reload', 'enable', 'disable', 'cat', 'copy']

/** How listing worked on each host (plain or through sudo), for this session */
const listCommands = new Map<string, SystemctlCommand>()

function problemMessage (profile: HostProfile, list: ServiceList): string {
    switch (list.problem) {
        case 'missing':
            return t('{0}: no systemctl on this server (it does not use systemd)', profile.name)
        case 'notrunning':
            return t('{0}: systemd is not running on this server (a container, WSL or another init system)', profile.name)
        default:
            return t('{0}: systemctl failed: {1}', profile.name, list.error || t('no error message'))
    }
}

/** Lists the services; plain systemctl first, sudo -n when it cannot talk to systemd (no D-Bus) */
async function listServices (ctx: CommandContext, profile: HostProfile): Promise<{ systemctl: SystemctlCommand, list: ServiceList }> {
    return withConnection(ctx, profile, async conn => {
        const known = listCommands.get(profile.id)
        const tries: SystemctlCommand[] = known ? [known] : ['systemctl', 'sudo -n systemctl']
        let first: ServiceList | undefined
        for (const systemctl of tries) {
            const r = await conn.exec('sh -s', { maxBytes: 8 * 1024 * 1024, stdin: Buffer.from(listScript(systemctl)) })
            let list: ServiceList
            try {
                list = parseServiceList(r.stdout.toString('utf8'))
            } catch {
                throw new Error(t('{0}: could not list services: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
            }
            if (!list.problem) {
                listCommands.set(profile.id, systemctl)
                return { systemctl, list }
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

function icon (s: Service): string {
    if (s.active === 'failed') {
        return 'error'
    }
    if (s.active === 'inactive') {
        return 'circle-outline'
    }
    if (s.active !== 'active') {
        return 'loading~spin'
    }
    return s.sub === 'running' ? 'play-circle' : 'pass'
}

function actionLabel (action: Action): string {
    switch (action) {
        case 'journal': return `$(output) ${t('Follow the journal (journalctl -f)')}`
        case 'status': return `$(info) ${t('Status (systemctl status)')}`
        case 'start': return `$(debug-start) ${t('Start')}`
        case 'stop': return `$(debug-stop) ${t('Stop')}`
        case 'restart': return `$(debug-restart) ${t('Restart')}`
        case 'reload': return `$(refresh) ${t('Reload configuration')}`
        case 'enable': return `$(pass) ${t('Enable (start at boot)')}`
        case 'disable': return `$(circle-slash) ${t('Disable (do not start at boot)')}`
        case 'cat': return `$(file-code) ${t('Show the unit file')}`
        case 'copy': return `$(copy) ${t('Copy the service name')}`
    }
}

function available (s: Service, action: Action): boolean {
    const stopped = s.active === 'inactive' || s.active === 'failed'
    switch (action) {
        case 'start': return stopped
        case 'stop': return !stopped
        case 'restart': return s.active !== 'inactive'
        case 'reload': return s.active === 'active'
        case 'enable': return s.enabled === 'disabled'
        case 'disable': return s.enabled === 'enabled'
        default: return true
    }
}

/** Types a `sudo …` command into a new SSH terminal: sudo asks for the password there */
export function runInTerminal (ctx: CommandContext, profile: HostProfile, command: string): void {
    const options = sshTerminalOptions(profile, ctx.manager, ctx.logger)
    const terminal = vscode.window.createTerminal({ ...options, iconPath: new vscode.ThemeIcon('server-process') })
    terminal.show()
    // Queued until the shell is open; the leading space keeps it out of the shell history
    terminal.sendText(` ${command}`, true)
}

export type SystemctlChange =
    | { ok: true }
    /** sudo wants a password: a terminal was offered */
    | { ok: false, problem: 'password' }
    /** Not root, and sudo may not run systemctl for this account */
    | { ok: false, problem: 'denied' }
    /** systemctl itself failed (the unit did not start…): its message */
    | { ok: false, problem: 'failed', message: string }

/**
 * A change through systemctl (services, timers): as root directly, otherwise through `sudo -n`;
 * when sudo wants a password, offers to type `terminal` into an SSH terminal where sudo can ask
 * (without waiting for the answer).
 */
export async function systemctlChange (ctx: CommandContext, profile: HostProfile, uid: number, opts: {
    /** The command for plain or sudo -n systemctl */
    command: (systemctl: SystemctlCommand) => string
    /** `sudo systemctl …` for the terminal */
    terminal: string
    /** "systemctl stop nginx", for the question */
    display: string
    /** Progress notification title */
    progress: string
}): Promise<SystemctlChange> {
    const systemctl: SystemctlCommand = uid === 0 ? 'systemctl' : 'sudo -n systemctl'
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: opts.progress }, () =>
        withConnection(ctx, profile, conn => conn.exec(sh(opts.command(systemctl)))))
    if (r.code === 0) {
        return { ok: true }
    }
    const stderr = r.stderr.trim()
    if (systemctl !== 'systemctl' && !isAccessDenied(stderr)) {
        const problem = classifySudoError(r.code, stderr)
        if (problem === 'password') {
            const inTerminal = t('Run in Terminal')
            void vscode.window.showWarningMessage(
                t('{0}: sudo needs a password for "{1}". Run it in a terminal, where sudo can ask?', profile.name, opts.display), inTerminal).then(pick => {
                if (pick === inTerminal) {
                    runInTerminal(ctx, profile, opts.terminal)
                }
            })
            return { ok: false, problem: 'password' }
        }
        if (problem === 'denied' || problem === 'missing') {
            return { ok: false, problem: 'denied' }
        }
    }
    return { ok: false, problem: 'failed', message: stderr || t('exit code {0}', String(r.code)) }
}

async function confirmChange (profile: HostProfile, s: Service, action: ServiceAction): Promise<boolean> {
    const name = shortName(s.unit)
    const question = {
        stop: t('Stop the service {0} on {1}?', name, profile.name),
        restart: t('Restart the service {0} on {1}?', name, profile.name),
        disable: t('Disable the service {0} on {1}? It will not start at the next boot.', name, profile.name),
    }[action as 'stop' | 'restart' | 'disable']
    if (!question) {
        return true
    }
    const yes = action === 'stop' ? t('Stop') : action === 'restart' ? t('Restart') : t('Disable')
    const sshd = action === 'stop' && /^sshd?\.service$/.test(s.unit)
    const detail = [s.description, sshd ? t('This is the SSH server: new SSH connections fail until it runs again.') : ''].filter(Boolean).join('\n\n')
    return await vscode.window.showWarningMessage(question, { modal: true, detail }, yes) === yes
}

async function change (ctx: CommandContext, profile: HostProfile, uid: number, s: Service, action: ServiceAction): Promise<void> {
    const name = shortName(s.unit)
    const title = {
        start: t('Starting {0}…', name), stop: t('Stopping {0}…', name), restart: t('Restarting {0}…', name),
        reload: t('Reloading {0}…', name), enable: t('Enabling {0}…', name), disable: t('Disabling {0}…', name),
    }[action]
    const r = await systemctlChange(ctx, profile, uid, {
        command: systemctl => actionCommand(systemctl, action, s.unit),
        terminal: terminalActionCommand(action, s.unit),
        display: `systemctl ${action} ${name}`,
        progress: title,
    })
    if (r.ok) {
        const done = {
            start: t('{0} started', name), stop: t('{0} stopped', name), restart: t('{0} restarted', name),
            reload: t('{0} reloaded', name), enable: t('{0} enabled', name), disable: t('{0} disabled', name),
        }[action]
        void vscode.window.setStatusBarMessage(`$(check) ${done}`, 5000)
        return
    }
    if (r.problem === 'password') {
        return
    }
    if (r.problem === 'denied') {
        throw new Error(t('{0}: changing services needs root, and this account may not use sudo for systemctl', profile.name))
    }
    // systemctl itself failed (the service did not start…): offer what tells why
    const journal = t('Follow the journal')
    const status = t('Status')
    const pick = await vscode.window.showErrorMessage(t('{0}: {1}', name, r.message), journal, status)
    if (pick === journal) {
        await runAction(ctx, profile, uid, s, 'journal', false)
    } else if (pick === status) {
        await runAction(ctx, profile, uid, s, 'status', false)
    }
}

async function runAction (ctx: CommandContext, profile: HostProfile, uid: number, s: Service, action: Action, confirm: boolean): Promise<void> {
    const name = shortName(s.unit)
    switch (action) {
        case 'journal':
            openStreamTerminal(ctx, profile, {
                script: journalScript(s.unit),
                label: name,
                name: t('journal {0} ({1})', name, profile.name),
            })
            return
        case 'status':
        case 'cat': {
            const r = await withConnection(ctx, profile, conn => conn.exec(sh(action === 'status' ? statusCommand(s.unit) : catCommand(s.unit)), { maxBytes: 4 * 1024 * 1024 }))
            const text = r.stdout.toString('utf8')
            if (!text.trim()) {
                throw new Error(r.stderr.trim() || t('exit code {0}', String(r.code)))
            }
            await showOutput(action === 'status' ? t('{0} status ({1})', name, profile.name) : `${s.unit} (${profile.name})`, text, action === 'status' ? 'log' : 'ini')
            return
        }
        case 'copy':
            await vscode.env.clipboard.writeText(s.unit)
            void vscode.window.setStatusBarMessage(t('Copied {0}', s.unit), 3000)
            return
        default:
            if (confirm && !await confirmChange(profile, s, action)) {
                return
            }
            await change(ctx, profile, uid, s, action)
    }
}

interface ActionPick extends vscode.QuickPickItem {
    action: Action
}

async function pickAction (ctx: CommandContext, profile: HostProfile, uid: number, s: Service): Promise<void> {
    const items: ActionPick[] = ACTIONS.filter(a => available(s, a)).map(a => ({ label: actionLabel(a), action: a }))
    const pick = await vscode.window.showQuickPick(items, {
        title: `${shortName(s.unit)} · ${profile.name}`,
        placeHolder: [s.description, `${s.active} (${s.sub})`, s.enabled].filter(Boolean).join(' · '),
    })
    if (pick) {
        await runAction(ctx, profile, uid, s, pick.action, true)
    }
}

interface ServicePick extends vscode.QuickPickItem {
    service: Service
}

async function showServices (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<ServicePick>()
    qp.title = t('Services: {0}', profile.name)
    qp.placeholder = t('Pick a service')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    let showAll = false
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const allButton = (): vscode.QuickInputButton => showAll
        ? { iconPath: new vscode.ThemeIcon('eye-closed'), tooltip: t('Hide inactive system services') }
        : { iconPath: new vscode.ThemeIcon('eye'), tooltip: t('Show all services') }
    let toggle = allButton()
    qp.buttons = [toggle, refresh]
    const journal: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: t('Follow the journal') }
    const status: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('info'), tooltip: t('Status') }
    let loaded: { systemctl: SystemctlCommand, list: ServiceList } | undefined
    const render = (): void => {
        if (!loaded) {
            return
        }
        const all = loaded.list.services
        const shown = showAll ? all : all.filter(isNotable)
        qp.items = shown.map(s => ({
            label: `$(${icon(s)}) ${shortName(s.unit)}`,
            description: s.description,
            detail: [`${s.active} (${s.sub})`, s.enabled].filter(Boolean).join(' · '),
            buttons: [journal, status],
            service: s,
        }))
        const running = all.filter(s => s.active === 'active' && s.sub === 'running').length
        const failed = all.filter(s => s.active === 'failed').length
        const hidden = all.length - shown.length
        qp.placeholder = all.length
            ? t('Pick a service ({0} running, {1} failed{2}){3}', String(running), String(failed),
                hidden ? t(', {0} inactive system services hidden', String(hidden)) : '', loaded.systemctl === 'sudo -n systemctl' ? ' · sudo' : '')
            : t('No services on {0}', profile.name)
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            loaded = await listServices(ctx, profile)
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (s: Service, action: Action | undefined): void => {
        qp.hide()
        const uid = loaded?.list.uid ?? -1
        const job = action ? runAction(ctx, profile, uid, s, action, true) : pickAction(ctx, profile, uid, s)
        job.catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        } else if (b === toggle) {
            showAll = !showAll
            toggle = allButton()
            qp.buttons = [toggle, refresh]
            render()
        }
    })
    qp.onDidTriggerItemButton(e => run(e.item.service, e.button === journal ? 'journal' : 'status'))
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick) {
            run(pick.service, undefined)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

/** `{ service, action }` from a keybinding or another extension */
async function direct (ctx: CommandContext, profile: HostProfile, ref: string, action: unknown): Promise<void> {
    const { list } = await listServices(ctx, profile)
    const unit = ref.endsWith('.service') ? ref : `${ref}.service`
    const s = list.services.find(x => x.unit === unit)
    if (!s) {
        throw new Error(t('{0}: no service {1}', profile.name, ref))
    }
    // SEC-26: a change runs straight away only in test mode; otherwise the action menu (and its confirmation)
    if (typeof action === 'string' && (ACTIONS as string[]).includes(action) && runsUnattended(ctx.testMode, action, ['journal', 'status', 'cat', 'copy'])) {
        await runAction(ctx, profile, list.uid, s, action as Action, false)
    } else {
        await pickAction(ctx, profile, list.uid, s)
    }
}

export function registerServiceCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('services', t('Services'), async (arg?: unknown) => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Services (systemd)'))
            if (!profile) {
                return
            }
            const { service, action } = (arg && typeof arg === 'object' ? arg : {}) as { service?: unknown, action?: unknown }
            if (typeof service === 'string' && service) {
                await direct(ctx, profile, service, action)
            } else {
                await showServices(ctx, profile)
            }
        }),
    ]
}
