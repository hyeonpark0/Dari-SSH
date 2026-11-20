/**
 * Saving SSH terminal output to log files: per terminal from its tab menu or the status bar, or for
 * every new terminal with `dari.terminal.saveLogs`. Files: `<dari.terminal.logDirectory>/<host>_<time>.log`.
 * The status bar shows the state of the active SSH terminal (⏺ saving / ○ off).
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { expandPath, describeProfile } from '../config/profile'
import { logFileName, TerminalLogCleaner } from '../terminal/terminalLog'
import { SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import { CommandContext } from './common'
import type { Register } from './commands'

interface ActiveLog {
    file: string
    stream: fs.WriteStream
    cleaner: TerminalLogCleaner
}

const logs = new Map<SshPseudoterminal, ActiveLog>()
const changed = new vscode.EventEmitter<void>()
/** Context key for the terminal tab menu: "Start saving" vs "Stop saving" */
const CONTEXT_KEY = 'dari.activeTerminalLogging'

export function logDirectory (): string {
    const configured = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('terminal.logDirectory', '')
    return configured.trim() ? expandPath(configured.trim(), { home: os.homedir(), host: '' }) : path.join(os.homedir(), 'dari-ssh-logs')
}

export function autoLogging (): boolean {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('terminal.saveLogs', false)
}

export function startLog (pty: SshPseudoterminal, logger: { warn: (m: string) => void }): string | undefined {
    const existing = logs.get(pty)
    if (existing) {
        return existing.file
    }
    try {
        const dir = logDirectory()
        // SEC-22: transcripts are for this user only (Linux / macOS; Windows keeps the folder's ACL)
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        const file = path.join(dir, logFileName(pty.profile.name, new Date()))
        const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8', mode: 0o600 })
        stream.on('error', e => {
            logger.warn(`terminal log ${file}: ${errorMessage(e)}`)
            logs.delete(pty)
            changed.fire()
        })
        stream.write(`# Dari SSH — ${pty.profile.name} (${describeProfile(pty.profile)}) — ${new Date().toISOString()}\n`)
        logs.set(pty, { file, stream, cleaner: new TerminalLogCleaner() })
        changed.fire()
        return file
    } catch (e) {
        logger.warn(`cannot start terminal log: ${errorMessage(e)}`)
        return undefined
    }
}

export function stopLog (pty: SshPseudoterminal): string | undefined {
    const log = logs.get(pty)
    if (!log) {
        return undefined
    }
    logs.delete(pty)
    log.stream.end(`\n# ${new Date().toISOString()}\n`)
    changed.fire()
    return log.file
}

/** Output hook: append cleaned text to the terminal's log, if it has one */
export function logOutput (pty: SshPseudoterminal, text: string): void {
    const log = logs.get(pty)
    if (log) {
        const clean = log.cleaner.feed(text)
        if (clean) {
            log.stream.write(clean)
        }
    }
}

function activePty (): SshPseudoterminal {
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error(t('Not an SSH terminal'))
    }
    return pty
}

/** Notifications are not awaited: commands finish right away (keybindings, tests) */
function notify (message: string, file: string): void {
    const openFolder = t('Open folder')
    void vscode.window.showInformationMessage(message, openFolder).then(pick => {
        if (pick === openFolder) {
            void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file))
        }
    })
}

function start (ctx: CommandContext, pty: SshPseudoterminal): void {
    const file = startLog(pty, ctx.logger)
    if (!file) {
        throw new Error(t('Could not create a log file in {0}', logDirectory()))
    }
    notify(t('SSH {0}: saving the output to {1}', pty.profile.name, file), file)
}

function stop (pty: SshPseudoterminal): void {
    const file = stopLog(pty)
    if (file) {
        notify(t('SSH {0}: stopped saving the output. Log: {1}', pty.profile.name, file), file)
    }
}

/** Status bar click: start, or (while saving) stop / open the log / open the folder */
async function statusMenu (ctx: CommandContext): Promise<void> {
    const pty = activePty()
    const log = logs.get(pty)
    if (!log) {
        start(ctx, pty)
        return
    }
    const items = [
        { label: `$(debug-stop) ${t('Stop saving the output')}`, action: 'stop' },
        { label: `$(go-to-file) ${t('Open the log file')}`, description: path.basename(log.file), action: 'open' },
        { label: `$(folder-opened) ${t('Open log folder')}`, action: 'folder' },
    ]
    const pick = await vscode.window.showQuickPick(items, { title: t('SSH {0}: saving the output', pty.profile.name) })
    if (pick?.action === 'stop') {
        stop(pty)
    } else if (pick?.action === 'open') {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(log.file))
    } else if (pick?.action === 'folder') {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(log.file))
    }
}

/** Status bar item for the active SSH terminal, plus the context key used by the tab menu */
export function createLogStatus (): vscode.Disposable {
    const item = vscode.window.createStatusBarItem('dari.terminalLog', vscode.StatusBarAlignment.Left, 49)
    item.name = t('SSH terminal log')
    item.command = 'dari.terminalLogStatus'
    const update = (): void => {
        const pty = sshPtyFor(vscode.window.activeTerminal)
        const log = pty ? logs.get(pty) : undefined
        void vscode.commands.executeCommand('setContext', CONTEXT_KEY, !!log)
        if (!pty) {
            item.hide()
            return
        }
        if (log) {
            item.text = `$(record) ${t('Saving log')}`
            item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground')
            item.tooltip = t('{0}: the terminal output is saved to {1}. Click to stop or open it.', pty.profile.name, log.file)
        } else {
            item.text = `$(circle-large-outline) ${t('Log')}`
            item.backgroundColor = undefined
            item.tooltip = t('{0}: the terminal output is not saved. Click to start saving it to a file.', pty.profile.name)
        }
        item.show()
    }
    update()
    return vscode.Disposable.from(
        item,
        changed.event(update),
        vscode.window.onDidChangeActiveTerminal(update),
        vscode.window.onDidCloseTerminal(update),
    )
}

export function registerLogCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('terminalToggleLog', t('Save output to a file'), () => {
            const pty = activePty()
            if (logs.has(pty)) {
                stop(pty)
            } else {
                start(ctx, pty)
            }
        }),
        reg('terminalStartLog', t('Start saving the output'), () => start(ctx, activePty())),
        reg('terminalStopLog', t('Stop saving the output'), () => stop(activePty())),
        reg('terminalLogStatus', t('Terminal log'), () => statusMenu(ctx)),
        reg('openLogFolder', t('Open log folder'), async () => {
            fs.mkdirSync(logDirectory(), { recursive: true })
            await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(logDirectory()))
        }),
    ]
}
