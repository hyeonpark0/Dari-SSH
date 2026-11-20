/**
 * "Broadcast Input…": type into several SSH terminals at once (Tabby multifocus). The group logic is
 * in src/terminal/broadcast.ts; this shows it — a status bar item (click to stop), a marker before
 * the tab names, a note in each terminal — and asks which terminals and for confirmation.
 * "Toggle Broadcast Input" (Ctrl+Alt+Shift+B) skips both: all connected SSH terminals, at once.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { mustConfirm } from '../core/unattended'
import { describeProfile } from '../config/profile'
import { BroadcastEvent, BroadcastMember, inputBroadcast, MIN_MEMBERS } from '../terminal/broadcast'
import { plainTerminalName, SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import type { Register } from './commands'

export const BROADCAST_CONTEXT_KEY = 'dari.broadcasting'
const MARKER = '⇉ '

interface BroadcastArgs {
    /** Terminal names, or 'all' connected SSH terminals */
    terminals?: string[] | 'all'
    action?: 'start' | 'stop'
    /**
     * false: start without the confirmation — test mode only (SEC-26): a keybinding the user wrote
     * cannot be told apart from another extension. "Toggle Broadcast Input" starts without it.
     */
    confirm?: boolean
}

interface TerminalPick extends vscode.QuickPickItem {
    pty: SshPseudoterminal
}

interface OpenSsh {
    terminal: vscode.Terminal
    pty: SshPseudoterminal
}

/** Tab name without our markers (also the notification bell) */
function plainName (terminal: vscode.Terminal): string {
    return plainTerminalName(terminal.name)
}

function parseArgs (arg: unknown): BroadcastArgs {
    const raw = (arg && typeof arg === 'object' ? arg : {}) as Record<string, unknown>
    const terminals = raw.terminals === 'all' ? 'all'
        : Array.isArray(raw.terminals) ? raw.terminals.filter((n): n is string => typeof n === 'string') : undefined
    return {
        terminals,
        action: raw.action === 'start' || raw.action === 'stop' ? raw.action : undefined,
        confirm: raw.confirm === false ? false : undefined,
    }
}

/** SSH terminals whose shell is open */
function connectedTerminals (): OpenSsh[] {
    return vscode.window.terminals
        .map(terminal => ({ terminal, pty: sshPtyFor(terminal) }))
        .filter((e): e is OpenSsh => !!e.pty?.isOpen)
}

function sshMembers (list: BroadcastMember[] = inputBroadcast.list()): SshPseudoterminal[] {
    return list.filter((m): m is SshPseudoterminal => m instanceof SshPseudoterminal)
}

export function setupBroadcast (reg: Register, testMode: boolean): vscode.Disposable[] {
    /** Tab name of each member before the marker was added */
    const names = new Map<SshPseudoterminal, string>()
    const item = vscode.window.createStatusBarItem('dari.broadcast', vscode.StatusBarAlignment.Left, 51)
    item.name = t('SSH broadcast input')
    item.command = 'dari.terminalBroadcastStop'
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground')

    const nameOf = (pty: SshPseudoterminal): string => names.get(pty) ?? pty.profile.name

    const unmark = (pty: SshPseudoterminal): void => {
        const name = names.get(pty)
        names.delete(pty)
        if (name !== undefined) {
            pty.setNamePrefix('', name)
        }
    }

    const refresh = (): void => {
        void vscode.commands.executeCommand('setContext', BROADCAST_CONTEXT_KEY, inputBroadcast.active)
        if (!inputBroadcast.active) {
            item.hide()
            return
        }
        const list = sshMembers()
        item.text = t('⇉ Broadcasting to {0} terminals — click to stop', list.length)
        item.tooltip = `${t('What you type in one of these terminals is also typed into the others. Click to stop broadcasting.')}\n\n${list.map(nameOf).join('\n')}`
        item.show()
    }

    const onEvent = (e: BroadcastEvent<BroadcastMember>): void => {
        if (e.kind === 'started') {
            const ptys = sshMembers(e.members)
            for (const pty of ptys) {
                const terminal = vscode.window.terminals.find(term => sshPtyFor(term) === pty)
                const name = terminal ? plainName(terminal) : pty.profile.name
                names.set(pty, name)
                pty.setNamePrefix(MARKER, name)
            }
            for (const pty of ptys) {
                const others = ptys.filter(p => p !== pty).map(nameOf).join(', ')
                pty.notice(t('Broadcast input ON: what you type here is also typed into {0}. Stop: click the status bar item or run "Stop Broadcasting".', others))
            }
        } else if (e.kind === 'left' && e.member instanceof SshPseudoterminal) {
            const name = nameOf(e.member)
            unmark(e.member)
            if (e.reason !== 'closed') {
                e.member.notice(t('Broadcast input OFF for this terminal.'))
            }
            if (e.members.length >= MIN_MEMBERS) {
                for (const m of sshMembers(e.members)) {
                    m.notice(t('{0} left the broadcast.', name))
                }
            }
        } else if (e.kind === 'stopped') {
            for (const m of sshMembers(e.members)) {
                unmark(m)
                m.notice(e.reason === 'tooFew' ? t('Broadcast input OFF: only this terminal is left.') : t('Broadcast input OFF.'))
            }
            if (e.reason === 'tooFew') {
                void vscode.window.showInformationMessage(t('SSH: broadcast input stopped — only one connected terminal was left.'))
            }
        }
        refresh()
    }

    const sub = inputBroadcast.onEvent(onEvent)
    refresh()

    const tooFew = (n: number): Error => new Error(t('Broadcast input needs at least two connected SSH terminals; {0} chosen.', n))

    /** `toggle`: the shortcut, which starts on all terminals without the confirmation */
    const start = async (args: BroadcastArgs, toggle = false): Promise<string[] | undefined> => {
        const open = connectedTerminals()
        const label = (p: SshPseudoterminal): string => {
            const terminal = open.find(e => e.pty === p)?.terminal
            return terminal ? plainName(terminal) : p.profile.name
        }
        let chosen: SshPseudoterminal[]
        if (args.terminals !== undefined) {
            const wanted = args.terminals
            chosen = open.filter(e => wanted === 'all' || wanted.includes(plainName(e.terminal))).map(e => e.pty)
        } else {
            if (open.length < MIN_MEMBERS) {
                void vscode.window.showInformationMessage(t('SSH: broadcast input needs at least two connected SSH terminals ({0} open).', open.length))
                return undefined
            }
            const active = sshPtyFor(vscode.window.activeTerminal)
            const items: TerminalPick[] = open.map(e => ({
                label: `$(terminal) ${plainName(e.terminal)}`,
                description: describeProfile(e.pty.profile),
                picked: e.pty === active,
                pty: e.pty,
            }))
            const picks = await vscode.window.showQuickPick(items, {
                title: t('SSH: Broadcast input to'),
                placeHolder: t('Pick the terminals that get what you type (at least two)'),
                canPickMany: true,
            })
            if (!picks) {
                return undefined
            }
            chosen = picks.map(p => p.pty)
        }
        if (chosen.length < MIN_MEMBERS) {
            throw tooFew(chosen.length)
        }
        if (!toggle && mustConfirm(testMode, args.confirm)) {
            const go = t('Start Broadcasting')
            const pick = await vscode.window.showWarningMessage(
                t('Broadcast input to {0} terminals? Everything you type in one of them (including Ctrl+C) is also typed into the others.', chosen.length),
                { modal: true, detail: chosen.map(p => `• ${label(p)} (${describeProfile(p.profile)})`).join('\n') },
                go,
            )
            if (pick !== go) {
                return undefined
            }
        }
        // Terminals may have disconnected while the user picked or confirmed: start() takes the open ones
        if (!inputBroadcast.start(chosen).length) {
            throw tooFew(chosen.filter(p => p.isOpen).length)
        }
        return sshMembers().map(nameOf)
    }

    const stop = (): string[] => {
        const was = sshMembers().map(nameOf)
        inputBroadcast.stop('user')
        return was
    }

    return [
        item,
        sub,
        { dispose: () => inputBroadcast.stop('user') },
        vscode.window.onDidCloseTerminal(terminal => {
            const pty = sshPtyFor(terminal)
            if (pty) {
                inputBroadcast.leave(pty, 'closed')
            }
        }),
        // No argument: stop while broadcasting, else pick terminals and start. Returns the member names.
        reg('terminalBroadcast', t('Broadcast input'), async arg => {
            const args = parseArgs(arg)
            const action = args.action ?? (inputBroadcast.active && args.terminals === undefined ? 'stop' : 'start')
            return action === 'stop' ? stop() : await start(args)
        }),
        reg('terminalBroadcastStop', t('Stop broadcasting'), () => stop()),
        // The shortcut (Ctrl+Alt+Shift+B): no picker, no confirmation — all connected SSH terminals,
        // and the same key stops. The status bar item and the ⇉ tab marker show it is on.
        reg('terminalBroadcastToggle', t('Toggle broadcast input'), async () => {
            if (inputBroadcast.active) {
                return stop()
            }
            const open = connectedTerminals()
            if (open.length < MIN_MEMBERS) {
                void vscode.window.showInformationMessage(t('SSH: broadcast input needs at least two connected SSH terminals ({0} open).', open.length))
                return undefined
            }
            return start({ terminals: 'all' }, true)
        }),
    ]
}

/**
 * Where a snippet goes when its terminal is in the broadcast group: only there (the default for
 * everything the extension types), or into every member if the user chooses so. `choice` comes
 * from the command argument; undefined asks.
 */
export async function snippetTargets (pty: SshPseudoterminal, snippetName: string, choice?: boolean): Promise<SshPseudoterminal[] | undefined> {
    const all = sshMembers()
    if (!inputBroadcast.has(pty) || all.length < MIN_MEMBERS || choice === false) {
        return [pty]
    }
    if (choice === true) {
        return all
    }
    const onlyHere = { label: t('Only in {0}', pty.profile.name), targets: [pty] }
    const everywhere = { label: t('In all {0} broadcasting terminals', all.length), targets: all }
    const pick = await vscode.window.showQuickPick([onlyHere, everywhere], { title: t('SSH: Run "{0}" in', snippetName) })
    return pick?.targets
}
