/**
 * UI-33: status bar item with the number of connected hosts; click → list them,
 * open a terminal on one or disconnect it.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { describeProfile } from '../config/profile'
import { SshConnection } from '../ssh/connection'
import { CommandContext } from './common'
import type { Register } from './commands'

function connected (ctx: CommandContext): SshConnection[] {
    const seen = new Set<string>()
    return ctx.manager.connections().filter(c => {
        if (c.state !== 'connected' || seen.has(c.profile.id)) {
            return false
        }
        seen.add(c.profile.id)
        return true
    })
}

export function createConnectionStatus (ctx: CommandContext): vscode.Disposable {
    const item = vscode.window.createStatusBarItem('dari.connections', vscode.StatusBarAlignment.Left, 50)
    item.name = t('Dari SSH connections')
    item.command = 'dari.showConnections'
    const update = (): void => {
        const list = connected(ctx)
        if (!list.length) {
            item.hide()
            return
        }
        item.text = `$(remote) ${list.length === 1 ? list[0].profile.name : `SSH ${list.length}`}`
        item.tooltip = t('SSH connected: {0}\nClick to list connections', list.map(c => c.profile.name).join(', '))
        item.show()
    }
    const sub = ctx.manager.onDidChange(update)
    update()
    return new vscode.Disposable(() => {
        sub.dispose()
        item.dispose()
    })
}

interface ConnPick extends vscode.QuickPickItem {
    conn?: SshConnection
    all?: boolean
}

async function showConnections (ctx: CommandContext): Promise<void> {
    const disconnect: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('debug-disconnect'), tooltip: t('Disconnect') }
    const qp = vscode.window.createQuickPick<ConnPick>()
    qp.title = t('Connected SSH hosts')
    qp.placeholder = t('Pick a host to open a terminal')
    const refresh = (): void => {
        const list = connected(ctx)
        qp.items = list.length
            ? [
                ...list.map(c => ({
                    label: `$(vm-running) ${c.profile.name}`,
                    description: describeProfile(c.profile),
                    detail: c.forwards.list().length ? t('Port forwards: {0}', c.forwards.list().length) : undefined,
                    buttons: [disconnect],
                    conn: c,
                })),
                { label: '', kind: vscode.QuickPickItemKind.Separator },
                { label: t('$(debug-disconnect) Disconnect all'), all: true },
            ]
            : [{ label: t('No connected hosts') }]
    }
    refresh()
    const sub = ctx.manager.onDidChange(refresh)
    qp.onDidTriggerItemButton(e => {
        if (e.item.conn) {
            void vscode.commands.executeCommand('dari.disconnect', { profileId: e.item.conn.profile.id })
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        qp.hide()
        if (pick?.all) {
            void vscode.commands.executeCommand('dari.disconnectAll')
        } else if (pick?.conn) {
            void vscode.commands.executeCommand('dari.newTerminal', { profileId: pick.conn.profile.id })
        }
    })
    qp.onDidHide(() => {
        sub.dispose()
        qp.dispose()
    })
    qp.show()
}

export function registerStatusCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('showConnections', t('List connections'), () => showConnections(ctx))]
}
