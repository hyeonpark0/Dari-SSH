/**
 * Status bar: CPU / memory / disk of the current server, e.g. "$(pulse) CPU 23%  MEM 54%  DISK 71%".
 * The current server is the host of the active SSH terminal, else of the active sftp:// editor,
 * else the one used last, else the only connected host. Only connected hosts are sampled (this
 * never connects or asks for a password); click → the Server Status panel.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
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

function enabled (): boolean {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('statusBar.serverStatus', true)
}

function connectedConn (ctx: CommandContext, id: string | undefined): SshConnection | undefined {
    const conn = id ? ctx.manager.get(id) : undefined
    return conn?.state === 'connected' ? conn : undefined
}

function tooltip (name: string, st: ServerStatus, time: string): vscode.MarkdownString {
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
    md.appendMarkdown(`${esc(t('Updated {0}', time))} · ${esc(t('Click for details'))}`)
    return md
}

export function createServerStatusBar (ctx: CommandContext): vscode.Disposable {
    const item = vscode.window.createStatusBarItem('dari.serverStatus', vscode.StatusBarAlignment.Left, 48)
    item.name = t('SSH server status')
    let hostId: string | undefined
    /** Sticky choice: the host of the last SSH terminal or sftp:// editor that was active */
    let lastUsed: string | undefined
    let prev: StatusSample | undefined
    let timer: NodeJS.Timeout | undefined
    let busy = false
    let disposed = false

    const current = (): string | undefined => {
        const pty = sshPtyFor(vscode.window.activeTerminal)
        const editor = vscode.window.activeTextEditor?.document.uri
        const fromUi = pty?.profile.id ?? (editor?.scheme === SFTP_SCHEME ? editor.authority : undefined)
        if (fromUi && connectedConn(ctx, fromUi)) {
            lastUsed = fromUi
            return fromUi
        }
        if (connectedConn(ctx, lastUsed)) {
            return lastUsed
        }
        const ids = [...new Set(ctx.manager.connections().filter(c => c.state === 'connected').map(c => c.profile.id))]
        return ids.length === 1 ? ids[0] : undefined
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
        const id = enabled() ? current() : undefined
        const conn = connectedConn(ctx, id)
        if (!id || !conn) {
            hostId = undefined
            prev = undefined
            item.hide()
            schedule()
            return
        }
        if (id !== hostId) {
            hostId = id
            prev = undefined
            item.text = `$(pulse) ${conn.profile.name}`
            item.tooltip = t('{0}: reading the server status…', conn.profile.name)
            item.backgroundColor = undefined
        }
        item.command = { title: t('Server status'), command: 'dari.serverStatus', arguments: [{ profileId: id }] }
        item.show()
        busy = true
        try {
            const sample = await sampleStatus(conn, undefined, STATUS_SCRIPT_BRIEF)
            if (disposed || hostId !== id) {
                return
            }
            const st = summarize(prev, sample, 0)
            prev = sample
            const brief = briefStatus(st)
            // With several connections, say which server the numbers belong to
            const several = new Set(ctx.manager.connections().filter(c => c.state === 'connected').map(c => c.profile.id)).size > 1
            item.text = `$(pulse) ${several ? `${conn.profile.name}  ` : ''}${briefText(brief) || '—'}`
            item.backgroundColor = brief.high ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
            item.tooltip = tooltip(conn.profile.name, st, new Date().toLocaleTimeString(vscode.env.language))
            // The first sample has no CPU yet: take the second one soon
            if (brief.cpu === undefined && !st.unsupported) {
                clearTimeout(timer)
                timer = setTimeout(() => void refresh(), 1000)
                return
            }
        } catch (e) {
            if (hostId === id) {
                item.text = `$(pulse) ${conn.profile.name}  —`
                item.tooltip = t('{0}: cannot read the server status: {1}', conn.profile.name, errorMessage(e))
                item.backgroundColor = undefined
            }
            ctx.logger.debug(`status bar ${conn.profile.name}: ${errorMessage(e)}`)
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
        vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration(`${CONFIG_SECTION}.statusBar.serverStatus`) && now()),
        new vscode.Disposable(() => {
            disposed = true
            clearTimeout(timer)
        }),
    )
}
