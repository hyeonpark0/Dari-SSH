/**
 * SSH terminal tab commands (TERM-21, TERM-22) and the terminal "+" menu profile (TERM-20).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { sshPtyFor, sshTerminalOptions } from '../terminal/sshPty'
import { addRemoteFolder, askRemotePath, CommandContext, ensurePersistent, pickHost, saveQuickHost } from './common'
import type { Register } from './commands'

export const SSH_TERMINAL_CONTEXT_KEY = 'dari.isSshTerminal'
export const QUICK_TERMINAL_CONTEXT_KEY = 'dari.isQuickSshTerminal'
export const TERMINAL_PROFILE_ID = 'dari.terminal'

function activePty () {
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error(t('Not an SSH terminal'))
    }
    return pty
}

/** Keeps the `dari.isSshTerminal` / `dari.isQuickSshTerminal` context keys in sync for terminal menus. */
export function trackActiveTerminal (): vscode.Disposable {
    const update = (term: vscode.Terminal | undefined) => {
        const pty = sshPtyFor(term)
        void vscode.commands.executeCommand('setContext', SSH_TERMINAL_CONTEXT_KEY, !!pty)
        void vscode.commands.executeCommand('setContext', QUICK_TERMINAL_CONTEXT_KEY, pty?.profile.source === 'quick')
    }
    update(vscode.window.activeTerminal)
    return vscode.window.onDidChangeActiveTerminal(update)
}

/** "SSH" entry in the terminal panel's "+" dropdown: pick a host, get an SSH terminal. */
export function registerTerminalProfile (ctx: CommandContext): vscode.Disposable {
    return vscode.window.registerTerminalProfileProvider(TERMINAL_PROFILE_ID, {
        async provideTerminalProfile () {
            const profile = await pickHost(ctx, t('SSH terminal'), { allowQuick: true })
            if (!profile) {
                return undefined
            }
            void ctx.recent.add(profile.id)
            return new vscode.TerminalProfile(sshTerminalOptions(profile, ctx.manager, ctx.logger))
        },
    })
}

export function registerTerminalCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('terminalReconnect', t('Reconnect'), () => {
            activePty().reconnect()
        }),
        reg('terminalCopyCwd', t('Copy current path'), async () => {
            const pty = activePty()
            if (!pty.cwd) {
                throw new Error(t('The remote shell has not reported its current path. See "Current path tracking" in the README'))
            }
            await vscode.env.clipboard.writeText(pty.cwd)
        }),
        reg('terminalSaveHost', t('Save as host'), async () => {
            const pty = activePty()
            if (pty.profile.source !== 'quick') {
                void vscode.window.showInformationMessage(t('SSH: {0} is already in the host list.', pty.profile.name))
                return
            }
            const saved = await saveQuickHost(ctx, pty.profile, pty.loginUser)
            if (saved) {
                void vscode.commands.executeCommand('setContext', QUICK_TERMINAL_CONTEXT_KEY, false)
                void vscode.window.showInformationMessage(t('SSH: saved {0} to the host list.', saved.name))
            }
        }),
        reg('terminalOpenCwd', t('Open current path in Explorer'), async () => {
            const pty = activePty()
            const profile = await ensurePersistent(ctx, pty.profile)
            if (!profile) {
                return
            }
            const remote = await askRemotePath(ctx, profile, t('SSH: {0} — folder to open in Explorer', profile.name), pty.cwd, { selectLabel: t('Open this folder in Explorer') })
            if (remote) {
                await addRemoteFolder(ctx, profile, remote)
            }
        }),
    ]
}
