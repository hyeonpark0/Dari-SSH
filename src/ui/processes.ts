/**
 * "Processes…": every process of a server, busiest first (CPU over one second, then memory), with
 * owner and command line; type to filter. Per process: end it (SIGTERM, then SIGKILL if it does not
 * stop), copy the pid or the command line. Other accounts' processes go through passwordless sudo,
 * or a terminal where sudo can ask.
 *
 * From keybindings or other extensions: `{ host | profileId, pid, signal: "TERM" | "KILL" }` ends
 * that process right away (no confirmation: the caller chose it).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { mustConfirm } from '../core/unattended'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import { sh } from '../sftp/shellFs'
import {
    KILL_ENDED, KILL_FAILED, KILL_GONE, KILL_STILL_RUNNING, killScript, parseProcessList, Process, ProcessList, PROCS_SCRIPT, Signal,
    terminalKillCommand,
} from '../ssh/processes'
import { formatBytes } from '../ssh/serverStatus'
import { classifySudoError } from '../ssh/systemd'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'

async function listProcesses (ctx: CommandContext, profile: HostProfile): Promise<ProcessList> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 32 * 1024 * 1024, stdin: Buffer.from(PROCS_SCRIPT) })
        try {
            return parseProcessList(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the processes: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

function label (p: Process): string {
    return `${p.name} (${p.pid})`
}

/** Ends the process; follows up with SIGKILL, a terminal for sudo, or why it failed */
async function end (ctx: CommandContext, profile: HostProfile, myUid: number, p: Process, signal: Signal, interactive: boolean): Promise<void> {
    const sudo = myUid !== 0 && p.uid !== myUid
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Ending {0}…', label(p)) }, () =>
        withConnection(ctx, profile, conn => conn.exec(sh(killScript(p.pid, p.startTicks, signal, sudo)))))
    switch (r.code) {
        case KILL_ENDED:
            void vscode.window.setStatusBarMessage(`$(check) ${t('{0} ended', label(p))}`, 5000)
            return
        case KILL_GONE:
            void vscode.window.showInformationMessage(t('{0} had already ended.', label(p)))
            return
        case KILL_STILL_RUNNING: {
            if (!interactive) {
                throw new Error(t('{0} is still running 3 seconds after SIGTERM', label(p)))
            }
            const force = t('Force (SIGKILL)')
            if (await vscode.window.showWarningMessage(t('{0} is still running 3 seconds after SIGTERM. Force it to end?', label(p)), force) === force) {
                await end(ctx, profile, myUid, p, 'KILL', interactive)
            }
            return
        }
    }
    const stderr = r.stderr.trim()
    if (r.code === KILL_FAILED && sudo && classifySudoError(r.code, stderr) === 'password' && interactive) {
        const inTerminal = t('Run in Terminal')
        const pick = await vscode.window.showWarningMessage(
            t('{0}: {1} belongs to {2}, and sudo needs a password to end it. Run it in a terminal, where sudo can ask?', profile.name, label(p), p.user), inTerminal)
        if (pick === inTerminal) {
            const terminal = vscode.window.createTerminal({ ...sshTerminalOptions(profile, ctx.manager, ctx.logger), iconPath: new vscode.ThemeIcon('close') })
            terminal.show()
            terminal.sendText(` ${terminalKillCommand(p.pid, signal)}`, true)
        }
        return
    }
    if (r.code === KILL_FAILED && sudo && classifySudoError(r.code, stderr) !== 'other') {
        throw new Error(t('{0}: {1} belongs to {2}; ending it needs root, and this account may not use sudo for kill', profile.name, label(p), p.user))
    }
    throw new Error(t('Could not end {0}: {1}', label(p), stderr || t('exit code {0}', String(r.code))))
}

async function confirmEnd (profile: HostProfile, p: Process, signal: Signal): Promise<boolean> {
    const yes = signal === 'TERM' ? t('End') : t('Force (SIGKILL)')
    const detail = [
        p.command || p.name,
        t('User {0} · CPU {1}% · memory {2}', p.user, String(p.cpu), formatBytes(p.memoryBytes)),
        p.name === 'sshd' ? t('This is part of the SSH server: ending it may close SSH sessions, maybe this one.') : '',
        signal === 'KILL' ? t('SIGKILL ends it at once, without letting it save or clean up.') : '',
    ].filter(Boolean).join('\n\n')
    return await vscode.window.showWarningMessage(t('End the process {0} on {1}?', label(p), profile.name), { modal: true, detail }, yes) === yes
}

type Action = 'term' | 'kill' | 'copyPid' | 'copyCommand'

async function pickAction (ctx: CommandContext, profile: HostProfile, myUid: number, p: Process): Promise<void> {
    const items: (vscode.QuickPickItem & { action: Action })[] = [
        { label: `$(close) ${t('End (SIGTERM)')}`, detail: t('Asks it to stop; it can save and clean up first'), action: 'term' },
        { label: `$(error) ${t('Force (SIGKILL)')}`, detail: t('Stops it at once'), action: 'kill' },
        { label: `$(copy) ${t('Copy the pid')}`, action: 'copyPid' },
        ...p.command ? [{ label: `$(copy) ${t('Copy the command line')}`, action: 'copyCommand' as const }] : [],
    ]
    const pick = await vscode.window.showQuickPick(items, { title: `${label(p)} · ${profile.name}`, placeHolder: p.command || p.name })
    if (!pick) {
        return
    }
    if (pick.action === 'copyPid' || pick.action === 'copyCommand') {
        await vscode.env.clipboard.writeText(pick.action === 'copyPid' ? String(p.pid) : p.command)
        return
    }
    const signal: Signal = pick.action === 'kill' ? 'KILL' : 'TERM'
    if (await confirmEnd(profile, p, signal)) {
        await end(ctx, profile, myUid, p, signal, true)
    }
}

interface ProcessPick extends vscode.QuickPickItem {
    process: Process
}

async function showProcesses (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<ProcessPick>()
    qp.title = t('Processes: {0}', profile.name)
    qp.placeholder = t('Measuring CPU for a second…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    let byMemory = false
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Measure again') }
    const sortButton = (): vscode.QuickInputButton => byMemory
        ? { iconPath: new vscode.ThemeIcon('pulse'), tooltip: t('Sort by CPU') }
        : { iconPath: new vscode.ThemeIcon('database'), tooltip: t('Sort by memory') }
    let sort = sortButton()
    qp.buttons = [sort, refresh]
    const endButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('close'), tooltip: t('End (SIGTERM)…') }
    let list: ProcessList | undefined
    const render = (): void => {
        if (!list) {
            return
        }
        const procs = [...list.processes]
        if (byMemory) {
            procs.sort((a, b) => b.memoryBytes - a.memoryBytes || b.cpu - a.cpu)
        }
        qp.items = procs.map(p => ({
            label: `${p.cpu >= 50 ? '$(flame) ' : ''}${plainLabel(p.name)}`,
            description: `CPU ${p.cpu}%  ·  ${formatBytes(p.memoryBytes)}${p.memory !== undefined ? ` (${p.memory}%)` : ''}  ·  ${p.user}`,
            detail: `${p.pid}${p.state === 'Z' ? ' · zombie' : ''}  ${p.command}`,
            buttons: p.pid > 1 ? [endButton] : [],
            process: p,
        }))
        const mine = list.processes.filter(p => p.uid === list!.uid).length
        qp.placeholder = t('{0} processes ({1} of this account), busiest first — type to filter', String(list.processes.length), String(mine))
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            list = await listProcesses(ctx, profile)
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (job: Promise<void>): void => {
        job.catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        } else if (b === sort) {
            byMemory = !byMemory
            sort = sortButton()
            qp.buttons = [sort, refresh]
            render()
        }
    })
    qp.onDidTriggerItemButton(e => {
        qp.hide()
        const p = e.item.process
        run((async () => {
            if (await confirmEnd(profile, p, 'TERM')) {
                await end(ctx, profile, list?.uid ?? -1, p, 'TERM', true)
            }
        })())
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick) {
            qp.hide()
            run(pickAction(ctx, profile, list?.uid ?? -1, pick.process))
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

/** `{ pid, signal }` from a keybinding or another extension */
async function direct (ctx: CommandContext, profile: HostProfile, pid: number, signal: unknown): Promise<void> {
    const list = await listProcesses(ctx, profile)
    const p = list.processes.find(x => x.pid === pid)
    if (!p) {
        throw new Error(t('{0}: no process {1}', profile.name, String(pid)))
    }
    const sig: Signal = signal === 'KILL' ? 'KILL' : 'TERM'
    // SEC-26: without the confirmation only in test mode
    if (mustConfirm(ctx.testMode, false)) {
        if (await confirmEnd(profile, p, sig)) {
            await end(ctx, profile, list.uid, p, sig, true)
        }
        return
    }
    await end(ctx, profile, list.uid, p, sig, false)
}

export function registerProcessCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('processes', t('Processes'), async (arg?: unknown) => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Processes'))
            if (!profile) {
                return
            }
            const { pid, signal } = (arg && typeof arg === 'object' ? arg : {}) as { pid?: unknown, signal?: unknown }
            const n = typeof pid === 'string' ? Number(pid) : pid
            if (typeof n === 'number' && Number.isInteger(n) && n > 1) {
                await direct(ctx, profile, n, signal)
            } else {
                await showProcesses(ctx, profile)
            }
        }),
    ]
}
