/**
 * UI-33: status bar item with the number of connected hosts; click → list them,
 * open a terminal on one or disconnect it.
 */
import * as vscode from 'vscode'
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
    item.name = 'Dari SSH 연결'
    item.command = 'dari.showConnections'
    const update = (): void => {
        const list = connected(ctx)
        if (!list.length) {
            item.hide()
            return
        }
        item.text = `$(remote) ${list.length === 1 ? list[0].profile.name : `SSH ${list.length}`}`
        item.tooltip = `SSH 연결됨: ${list.map(c => c.profile.name).join(', ')}\n클릭하면 연결 목록`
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

const DISCONNECT: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('debug-disconnect'), tooltip: '연결 끊기' }

async function showConnections (ctx: CommandContext): Promise<void> {
    const qp = vscode.window.createQuickPick<ConnPick>()
    qp.title = '연결된 SSH 호스트'
    qp.placeholder = '고르면 터미널을 엽니다'
    const refresh = (): void => {
        const list = connected(ctx)
        qp.items = list.length
            ? [
                ...list.map(c => ({
                    label: `$(vm-running) ${c.profile.name}`,
                    description: describeProfile(c.profile),
                    detail: c.forwards.list().length ? `포트 포워딩 ${c.forwards.list().length}개` : undefined,
                    buttons: [DISCONNECT],
                    conn: c,
                })),
                { label: '', kind: vscode.QuickPickItemKind.Separator },
                { label: '$(debug-disconnect) 모든 연결 끊기', all: true },
            ]
            : [{ label: '연결된 호스트가 없습니다' }]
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
    return [reg('showConnections', '연결 목록', () => showConnections(ctx))]
}
