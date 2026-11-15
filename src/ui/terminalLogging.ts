/**
 * Saving SSH terminal output to log files: per terminal from its tab menu, or for every new
 * terminal with `dari.terminal.saveLogs`. Files: `<dari.terminal.logDirectory>/<host>_<time>.log`.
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
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, logFileName(pty.profile.name, new Date()))
        const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' })
        stream.on('error', e => {
            logger.warn(`terminal log ${file}: ${errorMessage(e)}`)
            logs.delete(pty)
        })
        stream.write(`# Dari SSH — ${pty.profile.name} (${describeProfile(pty.profile)}) — ${new Date().toISOString()}\n`)
        logs.set(pty, { file, stream, cleaner: new TerminalLogCleaner() })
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

function toggleLog (ctx: CommandContext): void {
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error(t('Not an SSH terminal'))
    }
    const openFolder = t('Open folder')
    // Notifications are not awaited: the command finishes right away (keybindings, tests)
    const offerFolder = (message: string, file: string): void => {
        void vscode.window.showInformationMessage(message, openFolder).then(pick => {
            if (pick === openFolder) {
                void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file))
            }
        })
    }
    const stopped = stopLog(pty)
    if (stopped) {
        offerFolder(t('SSH {0}: stopped saving the output. Log: {1}', pty.profile.name, stopped), stopped)
        return
    }
    const file = startLog(pty, ctx.logger)
    if (!file) {
        throw new Error(t('Could not create a log file in {0}', logDirectory()))
    }
    offerFolder(t('SSH {0}: saving the output to {1}', pty.profile.name, file), file)
}

export function registerLogCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('terminalToggleLog', t('Save output to a file'), () => toggleLog(ctx)),
        reg('openLogFolder', t('Open log folder'), async () => {
            fs.mkdirSync(logDirectory(), { recursive: true })
            await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(logDirectory()))
        }),
    ]
}
