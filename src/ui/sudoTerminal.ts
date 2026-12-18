/**
 * When sudo wants a password over the SSH channel (sudo -n), the command can still run in an SSH
 * terminal, where sudo can ask: the shared "Run in Terminal" offer and the terminal it opens.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext } from './common'

/** Types a `sudo …` command into a new SSH terminal: sudo asks for the password there */
export function runInTerminal (ctx: CommandContext, profile: HostProfile, command: string, icon = 'server-process'): void {
    const options = sshTerminalOptions(profile, ctx.manager, ctx.logger)
    const terminal = vscode.window.createTerminal({ ...options, iconPath: new vscode.ThemeIcon(icon) })
    terminal.show()
    // Queued until the shell is open; the leading space keeps it out of the shell history
    terminal.sendText(` ${command}`, true)
}

/** Asks `question` with a "Run in Terminal" button; `open` runs when it is picked */
export async function offerTerminal (question: string, open: () => void): Promise<void> {
    const inTerminal = t('Run in Terminal')
    if (await vscode.window.showWarningMessage(question, inTerminal) === inTerminal) {
        open()
    }
}

/** Offers to run `command` in a terminal because sudo needs a password for it (`display` names it in the question) */
export function offerSudoInTerminal (ctx: CommandContext, profile: HostProfile, command: string, display = command): Promise<void> {
    return offerTerminal(t('{0}: sudo needs a password for "{1}". Run it in a terminal, where sudo can ask?', profile.name, display),
        () => runInTerminal(ctx, profile, command))
}
