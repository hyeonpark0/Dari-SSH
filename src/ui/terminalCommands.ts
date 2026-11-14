/**
 * SSH terminal tab commands (TERM-21, TERM-22) and the terminal "+" menu profile (TERM-20).
 */
import * as vscode from 'vscode'
import { sshPtyFor, sshTerminalOptions } from '../terminal/sshPty'
import { addRemoteFolder, askRemotePath, CommandContext, ensurePersistent, pickHost } from './common'
import type { Register } from './commands'

export const SSH_TERMINAL_CONTEXT_KEY = 'dari.isSshTerminal'
export const TERMINAL_PROFILE_ID = 'dari.terminal'

function activePty () {
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error('SSH 터미널이 아닙니다')
    }
    return pty
}

/** Keeps the `dari.isSshTerminal` context key in sync for terminal menus. */
export function trackActiveTerminal (): vscode.Disposable {
    const update = (t: vscode.Terminal | undefined) => {
        void vscode.commands.executeCommand('setContext', SSH_TERMINAL_CONTEXT_KEY, !!sshPtyFor(t))
    }
    update(vscode.window.activeTerminal)
    return vscode.window.onDidChangeActiveTerminal(update)
}

/** "SSH" entry in the terminal panel's "+" dropdown: pick a host, get an SSH terminal. */
export function registerTerminalProfile (ctx: CommandContext): vscode.Disposable {
    return vscode.window.registerTerminalProfileProvider(TERMINAL_PROFILE_ID, {
        async provideTerminalProfile () {
            const profile = await pickHost(ctx, 'SSH 터미널', { allowQuick: true })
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
        reg('terminalReconnect', '다시 연결', () => {
            activePty().reconnect()
        }),
        reg('terminalCopyCwd', '현재 경로 복사', async () => {
            const pty = activePty()
            if (!pty.cwd) {
                throw new Error('원격 셸이 현재 경로를 알려주지 않았습니다. README의 "현재 경로 추적" 설정을 참고하세요')
            }
            await vscode.env.clipboard.writeText(pty.cwd)
        }),
        reg('terminalOpenCwd', '현재 경로를 탐색기에 열기', async () => {
            const pty = activePty()
            const profile = await ensurePersistent(ctx, pty.profile)
            if (!profile) {
                return
            }
            const remote = await askRemotePath(ctx, profile, `SSH: ${profile.name} — 탐색기에 열 폴더`, pty.cwd)
            if (remote) {
                await addRemoteFolder(ctx, profile, remote)
            }
        }),
    ]
}
