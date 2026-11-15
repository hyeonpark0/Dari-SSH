/**
 * "Package Updates…": the packages of a server with a newer version, security updates first, how
 * old the package lists are and whether a reboot is pending. Refreshing the lists runs right away
 * when it can (root, passwordless sudo, or dnf/yum's own cache); upgrading always opens a terminal,
 * so the package manager shows what it will do and asks.
 *
 * `executeCommand('dari.packageUpdates', { host | profileId, action: 'report' })` returns the
 * report without showing anything (e.g. to count updates on many hosts).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { sh } from '../sftp/shellFs'
import {
    PackageUpdate, parseUpdates, refreshCommand, UpdateReport, UPDATES_SCRIPT, upgradeAllCommand, upgradeOneCommand,
} from '../ssh/packageUpdates'
import { classifySudoError } from '../ssh/systemd'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'

/** Older package lists than this are called out */
const STALE_SECONDS = 7 * 24 * 3600

async function check (ctx: CommandContext, profile: HostProfile): Promise<UpdateReport> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 32 * 1024 * 1024, stdin: Buffer.from(UPDATES_SCRIPT) })
        try {
            return parseUpdates(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not check for updates: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

function inTerminal (ctx: CommandContext, profile: HostProfile, command: string): void {
    const terminal = vscode.window.createTerminal({ ...sshTerminalOptions(profile, ctx.manager, ctx.logger), iconPath: new vscode.ThemeIcon('package') })
    terminal.show()
    // Queued until the shell is open
    terminal.sendText(command, true)
}

function age (seconds: number): string {
    if (seconds < 3600) {
        return t('{0} min ago', String(Math.max(1, Math.round(seconds / 60))))
    }
    if (seconds < 2 * 86400) {
        return t('{0} h ago', String(Math.round(seconds / 3600)))
    }
    return t('{0} days ago', String(Math.round(seconds / 86400)))
}

/** Refreshes the package lists; false when it went to a terminal (sudo wants a password) */
async function refresh (ctx: CommandContext, profile: HostProfile, report: UpdateReport): Promise<boolean> {
    const pm = report.manager!
    const how = refreshCommand(pm)
    if (!how) {
        return true
    }
    const root = report.uid === 0
    const command = how.needsRoot && !root ? `sudo -n ${how.command}` : how.command
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('{0}: refreshing the package lists ({1})…', profile.name, how.command) }, () =>
        withConnection(ctx, profile, conn => conn.exec(sh(command), { maxBytes: 8 * 1024 * 1024 })))
    // dnf/yum check-update style exit codes: 100 = updates available
    if (r.code === 0 || ((pm === 'dnf' || pm === 'yum') && r.code === 100)) {
        return true
    }
    const stderr = r.stderr.trim()
    if (how.needsRoot && !root && classifySudoError(r.code, stderr) !== 'other') {
        const run = t('Run in Terminal')
        if (await vscode.window.showWarningMessage(t('{0}: refreshing the package lists needs root, and sudo wants a password. Run "sudo {1}" in a terminal?', profile.name, how.command), run) === run) {
            inTerminal(ctx, profile, ` sudo ${how.command}`)
        }
        return false
    }
    throw new Error(t('{0}: {1} failed: {2}', profile.name, how.command, stderr.split('\n').slice(-3).join(' / ') || t('exit code {0}', String(r.code))))
}

interface UpdatePick extends vscode.QuickPickItem {
    update?: PackageUpdate
    reboot?: boolean
}

async function showUpdates (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<UpdatePick>()
    qp.title = t('Package updates: {0}', profile.name)
    qp.placeholder = t('Reading the package lists…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refreshButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('sync'), tooltip: t('Refresh the package lists') }
    const upgradeAll: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('arrow-circle-up'), tooltip: t('Upgrade everything (in a terminal)') }
    const upgradeOne: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('arrow-up'), tooltip: t('Upgrade this package (in a terminal)') }
    let report: UpdateReport | undefined
    const render = (): void => {
        const r = report!
        const pm = r.manager!
        qp.title = t('Package updates: {0} ({1})', profile.name, pm)
        qp.buttons = [...refreshCommand(pm) ? [refreshButton] : [], ...r.updates.length ? [upgradeAll] : []]
        const items: UpdatePick[] = []
        if (r.rebootRequired) {
            items.push({ label: `$(warning) ${t('A reboot is pending')}`, description: r.rebootReasons.join(', '), alwaysShow: true, reboot: true })
        }
        for (const u of r.updates) {
            items.push({
                label: `$(${u.security ? 'shield' : 'package'}) ${u.name}`,
                description: `${u.current ?? '?'} → ${u.available}`,
                detail: [u.security ? t('security update') : '', u.repo, u.arch].filter(Boolean).join(' · '),
                buttons: upgradeOneCommand(pm, true, u.name) ? [upgradeOne] : [],
                update: u,
            })
        }
        qp.items = items
        const security = r.updates.filter(u => u.security).length
        const parts = [
            r.updates.length
                ? security ? t('{0} updates, {1} for security', String(r.updates.length), String(security)) : t('{0} updates', String(r.updates.length))
                : t('Everything is up to date'),
        ]
        if (r.noLists) {
            parts.push(t('no package lists yet — refresh them first'))
        } else if (r.listsAgeSeconds !== undefined) {
            parts.push(r.listsAgeSeconds > STALE_SECONDS ? t('package lists from {0} — refresh them', age(r.listsAgeSeconds)) : t('package lists from {0}', age(r.listsAgeSeconds)))
        }
        if (r.error) {
            parts.push(r.error)
        }
        qp.placeholder = parts.join(' · ')
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            report = await check(ctx, profile)
            if (!report.manager) {
                qp.hide()
                void vscode.window.showWarningMessage(t('{0}: no known package manager (apt, dnf, yum, apk, zypper, pacman)', profile.name))
                return
            }
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const fail = (e: unknown): void => void vscode.window.showErrorMessage(errorMessage(e))
    qp.onDidTriggerButton(b => {
        if (!report?.manager) {
            return
        }
        if (b === refreshButton) {
            qp.busy = true
            refresh(ctx, profile, report).then(done => (done ? load() : undefined), fail).finally(() => {
                qp.busy = false
            })
        } else if (b === upgradeAll) {
            qp.hide()
            inTerminal(ctx, profile, ` ${upgradeAllCommand(report.manager, report.uid === 0)}`)
        }
    })
    qp.onDidTriggerItemButton(e => {
        const u = e.item.update
        const cmd = u && report?.manager ? upgradeOneCommand(report.manager, report.uid === 0, u.name) : undefined
        if (cmd) {
            qp.hide()
            inTerminal(ctx, profile, ` ${cmd}`)
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick?.reboot) {
            void vscode.window.showInformationMessage(t('{0} asks for a reboot after updates ({1}). Reboot it yourself when convenient, e.g. "sudo reboot" in a terminal.', profile.name, report?.rebootReasons.join(', ') || '?'))
        } else if (pick?.update) {
            void vscode.env.clipboard.writeText(pick.update.name)
            void vscode.window.setStatusBarMessage(t('Copied {0}', pick.update.name), 3000)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

export function registerPackageUpdateCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('packageUpdates', t('Package updates'), async (arg?: unknown): Promise<UpdateReport | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Package updates'))
            if (!profile) {
                return undefined
            }
            const action = (arg && typeof arg === 'object' ? (arg as { action?: unknown }).action : undefined)
            if (action === 'report') {
                return check(ctx, profile)
            }
            if (action === 'refresh') {
                const report = await check(ctx, profile)
                if (report.manager && await refresh(ctx, profile, report)) {
                    return check(ctx, profile)
                }
                return report
            }
            await showUpdates(ctx, profile)
            return undefined
        }),
    ]
}

