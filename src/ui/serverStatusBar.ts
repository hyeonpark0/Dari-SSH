/**
 * Status bar: CPU / memory / disk, e.g. "$(pulse) CPU 23%  MEM 54%  DISK 71%".
 * - the host of the active SSH terminal, else of the active sftp:// editor (connected hosts only:
 *   this never connects or asks for a password); click → the Server Status panel
 * - otherwise (a local terminal, or none) this PC, with a desktop icon
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { sampleLocal } from '../core/localStatus'
import { errorMessage } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { SshConnection } from '../ssh/connection'
import { briefStatus, briefText, formatBytes, ServerStatus, STATUS_SCRIPT_BRIEF, StatusSample, summarize } from '../ssh/serverStatus'
import { sshPtyFor } from '../terminal/sshPty'
import { CommandContext } from './common'
import { sampleStatus } from './serverStatus'

const REFRESH_MS = 5000
/** Slower while VS Code is in the background */
const BACKGROUND_MS = 30000

function setting (key: 'serverStatus' | 'localStatus'): boolean {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>(`statusBar.${key}`, true)
}

/** What the item shows: a connected host, or this PC */
type Target = { kind: 'host', conn: SshConnection } | { kind: 'local' }
const LOCAL = 'local:'

function connectedConn (ctx: CommandContext, id: string | undefined): SshConnection | undefined {
    const conn = id ? ctx.manager.get(id) : undefined
    return conn?.state === 'connected' ? conn : undefined
}

function tooltip (name: string, st: ServerStatus, time: string, clickable: boolean): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true)
    md.isTrusted = false
    const esc = (s: string): string => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&')
    md.appendMarkdown(`**${esc(name)}**${st.host && st.host !== name ? ` · ${esc(st.host)}` : ''}\n\n`)
    const rows: [string, string][] = []
    if (st.cpuPercent !== undefined) {
        rows.push([t('CPU'), `${st.cpuPercent}%${st.cores ? ` (${st.cores} ${t('cores')})` : ''}`])
    }
    if (st.memory) {
        const used = st.memory.total - st.memory.available
        rows.push([t('Memory'), `${formatBytes(used)} / ${formatBytes(st.memory.total)}`])
        if (st.memory.swapTotal > 0) {
            rows.push([t('Swap'), `${formatBytes(st.memory.swapTotal - st.memory.swapFree)} / ${formatBytes(st.memory.swapTotal)}`])
        }
    }
    if (st.load) {
        rows.push([t('Load average'), st.load.map(n => n.toFixed(2)).join(' ')])
    }
    for (const d of st.disks.slice(0, 5)) {
        const total = d.used + d.available
        rows.push([esc(d.mount), `${total > 0 ? Math.round(100 * d.used / total) : 0}% · ${formatBytes(d.available)} ${t('free')}`])
    }
    md.appendMarkdown('| | |\n|---|---|\n' + rows.map(([k, v]) => `| ${k} | ${v} |`).join('\n') + '\n\n')
    md.appendMarkdown(esc(t('Updated {0}', time)) + (clickable ? ` · ${esc(t('Click for details'))}` : ''))
    return md
}

export function createServerStatusBar (ctx: CommandContext): vscode.Disposable {
    const item = vscode.window.createStatusBarItem('dari.serverStatus', vscode.StatusBarAlignment.Left, 48)
    item.name = t('SSH server status')
    /** Host id, or LOCAL: a change resets the CPU sample */
    let key: string | undefined
    let prev: StatusSample | undefined
    let timer: NodeJS.Timeout | undefined
    let busy = false
    let disposed = false

    const current = (): Target | undefined => {
        if (setting('serverStatus')) {
            const pty = sshPtyFor(vscode.window.activeTerminal)
            const editor = vscode.window.activeTextEditor?.document.uri
            for (const id of [pty?.profile.id, editor?.scheme === SFTP_SCHEME ? editor.authority : undefined]) {
                const conn = connectedConn(ctx, id)
                if (conn) {
                    return { kind: 'host', conn }
                }
            }
        }
        // A local terminal, no terminal, or a disconnected SSH terminal: this PC
        return setting('localStatus') ? { kind: 'local' } : undefined
    }

    const schedule = (): void => {
        clearTimeout(timer)
        if (!disposed) {
            timer = setTimeout(() => void refresh(), vscode.window.state.focused ? REFRESH_MS : BACKGROUND_MS)
        }
    }

    const refresh = async (): Promise<void> => {
        if (busy || disposed) {
            return
        }
        const target = current()
        if (!target) {
            key = undefined
            prev = undefined
            item.hide()
            schedule()
            return
        }
        const local = target.kind === 'local'
        const id = local ? LOCAL : target.conn.profile.id
        const name = local ? t('This PC') : target.conn.profile.name
        const icon = local ? '$(device-desktop)' : '$(pulse)'
        if (id !== key) {
            key = id
            prev = undefined
            item.text = `${icon} ${name}`
            item.tooltip = local ? name : t('{0}: reading the server status…', name)
            item.backgroundColor = undefined
        }
        item.command = local ? undefined : { title: t('Server status'), command: 'dari.serverStatus', arguments: [{ profileId: id }] }
        item.show()
        busy = true
        try {
            const sample = local ? await sampleLocal() : await sampleStatus(target.conn, undefined, STATUS_SCRIPT_BRIEF)
            if (disposed || key !== id) {
                return
            }
            const st = summarize(prev, sample, 0)
            prev = sample
            const brief = briefStatus(st)
            // With several connections, say which server the numbers belong to
            const several = !local && new Set(ctx.manager.connections().filter(c => c.state === 'connected').map(c => c.profile.id)).size > 1
            item.text = `${icon} ${several ? `${name}  ` : ''}${briefText(brief) || '—'}`
            item.backgroundColor = brief.high ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
            item.tooltip = tooltip(name, st, new Date().toLocaleTimeString(vscode.env.language), !local)
            // The first sample has no CPU yet: take the second one soon
            if (brief.cpu === undefined && !st.unsupported) {
                clearTimeout(timer)
                timer = setTimeout(() => void refresh(), 1000)
                return
            }
        } catch (e) {
            if (key === id) {
                item.text = `${icon} ${name}  —`
                item.tooltip = local ? errorMessage(e) : t('{0}: cannot read the server status: {1}', name, errorMessage(e))
                item.backgroundColor = undefined
            }
            ctx.logger.debug(`status bar ${name}: ${errorMessage(e)}`)
        } finally {
            busy = false
        }
        schedule()
    }

    const now = (): void => {
        if (!busy) {
            void refresh()
        }
    }
    void refresh()
    return vscode.Disposable.from(
        item,
        vscode.window.onDidChangeActiveTerminal(now),
        vscode.window.onDidChangeActiveTextEditor(now),
        vscode.window.onDidChangeWindowState(s => s.focused && now()),
        ctx.manager.onDidChange(now),
        vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration(`${CONFIG_SECTION}.statusBar`) && now()),
        new vscode.Disposable(() => {
            disposed = true
            clearTimeout(timer)
        }),
    )
}
