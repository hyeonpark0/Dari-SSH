/**
 * "Server Status": a panel with CPU, memory, swap, load, disks and the busiest processes of a host,
 * refreshed every few seconds while it is visible. One exec per refresh (`sh -s`, the script on
 * stdin, so it works with any login shell); nothing is installed on the server.
 */
import * as crypto from 'crypto'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { SshConnection } from '../ssh/connection'
import { parseStatus, STATUS_SCRIPT, StatusSample, summarize } from '../ssh/serverStatus'
import { CommandContext, hostArg } from './common'
import type { Register } from './commands'

const REFRESH_MS = 3000
const MAX_OUTPUT = 4 * 1024 * 1024

/** Strings the page needs */
function pageStrings (): Record<string, string> {
    return {
        cpu: t('CPU'),
        memory: t('Memory'),
        swap: t('Swap'),
        load: t('Load average'),
        uptime: t('Uptime'),
        tasks: t('Tasks'),
        running: t('running'),
        cores: t('cores'),
        disks: t('Disks'),
        mount: t('Mounted on'),
        filesystem: t('File system'),
        used: t('Used'),
        free: t('Free'),
        size: t('Size'),
        processes: t('Top processes'),
        allProcesses: t('All processes…'),
        pid: 'PID',
        name: t('Name'),
        measuring: t('measuring…'),
        none: t('none'),
        pause: t('Pause'),
        resume: t('Resume'),
        reconnect: t('Reconnect'),
        updated: t('Updated {0}'),
        paused: t('Paused'),
        day: t('{0} day'),
        days: t('{0} days'),
        min: t('{0} min'),
        unsupported: t('This server has no Linux /proc file system, so only the disks can be shown.'),
        noDisks: t('No disks found'),
    }
}

const panels = new Map<string, vscode.WebviewPanel>()

/** One refresh: run the script and parse its output */
export async function sampleStatus (conn: SshConnection, signal?: AbortSignal, script = STATUS_SCRIPT): Promise<StatusSample> {
    const r = await conn.exec('sh -s', { signal, maxBytes: MAX_OUTPUT, stdin: Buffer.from(script + '\n') })
    try {
        return parseStatus(r.stdout.toString('utf8'))
    } catch {
        throw new Error(r.stderr.trim() || t('The server did not run the status script (exit code {0})', String(r.code)))
    }
}

export function openServerStatus (ctx: CommandContext, profile: HostProfile): void {
    const existing = panels.get(profile.id)
    if (existing) {
        existing.reveal()
        return
    }
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media')
    const panel = vscode.window.createWebviewPanel('dari.serverStatus', t('Status: {0}', profile.name), vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [media],
        retainContextWhenHidden: true,
    })
    panel.iconPath = vscode.Uri.joinPath(media, 'ssh.svg')
    panels.set(profile.id, panel)

    const nonce = crypto.randomBytes(16).toString('base64')
    const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'serverStatus.js'))
    const style = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'serverStatus.css'))
    panel.webview.html = `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>${t('Status: {0}', profile.name).replace(/[<&"]/g, '')}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`

    const send = (message: unknown): Thenable<boolean> => panel.webview.postMessage(message)
    let conn: SshConnection | undefined
    let prev: StatusSample | undefined
    let timer: NodeJS.Timeout | undefined
    let paused = false
    let busy = false
    let stopped = false
    let abort = new AbortController()

    const release = (): void => {
        conn?.unref()
        conn = undefined
        prev = undefined
    }

    const schedule = (): void => {
        clearTimeout(timer)
        timer = undefined
        if (!stopped && !paused && panel.visible) {
            timer = setTimeout(() => void refresh(), REFRESH_MS)
        }
    }

    const refresh = async (): Promise<void> => {
        if (busy || stopped) {
            return
        }
        busy = true
        try {
            if (!conn || conn.state === 'disconnected') {
                release()
                conn = ctx.manager.acquire(profile, { shared: true })
            }
            if (conn.state !== 'connected') {
                await conn.connect(abort.signal)
            }
            const sample = await sampleStatus(conn, abort.signal)
            const status = summarize(prev, sample)
            prev = sample
            void send({ type: 'status', status, time: new Date().toLocaleTimeString(vscode.env.language) })
            // CPU use needs a second sample: take it soon after the first
            if (!status.unsupported && status.cpuPercent === undefined && !paused) {
                clearTimeout(timer)
                timer = setTimeout(() => void refresh(), 1000)
                return
            }
        } catch (e) {
            if (stopped) {
                return
            }
            if (!isCancelled(e)) {
                ctx.logger.warn(`server status ${profile.name}: ${errorMessage(e)}`)
            }
            // A lost connection is not reopened in the background (it could ask for a password):
            // the page shows the error with a Reconnect button
            const lost = !conn || conn.state === 'disconnected'
            if (lost) {
                release()
            }
            void send({ type: 'error', message: isCancelled(e) ? t('Connection cancelled') : errorMessage(e), lost })
            if (lost) {
                return
            }
        } finally {
            busy = false
        }
        schedule()
    }

    panel.webview.onDidReceiveMessage((msg: { type: string }) => {
        switch (msg.type) {
            case 'ready':
                void send({ type: 'init', strings: pageStrings(), title: profile.name, target: describeProfile(profile), refreshMs: REFRESH_MS })
                void refresh()
                return
            case 'pause':
                paused = true
                clearTimeout(timer)
                return
            case 'resume':
                paused = false
                void refresh()
                return
            case 'reconnect':
                abort = new AbortController()
                void refresh()
                return
            case 'processes':
                void vscode.commands.executeCommand('dari.processes', { profileId: profile.id })
        }
    })
    panel.onDidChangeViewState(() => {
        if (panel.visible && !timer && !busy && !paused && conn) {
            void refresh()
        }
    })
    panel.onDidDispose(() => {
        stopped = true
        abort.abort()
        clearTimeout(timer)
        panels.delete(profile.id)
        release()
    })
}

export function registerServerStatusCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('serverStatus', t('Server status'), async (arg?: unknown) => {
            const profile = await hostArg(ctx, arg, t('SSH: Server status'))
            if (profile) {
                openServerStatus(ctx, profile)
            }
        }),
    ]
}
