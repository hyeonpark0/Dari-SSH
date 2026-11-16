/**
 * "Notify on Activity" / "Notify When Quiet" for SSH terminals (Tabby's tab menu notifications).
 * The timing is in src/terminal/activity.ts; this keeps one watch per terminal that has one on,
 * tells it whether the user is looking (active terminal of the focused window), feeds it the output
 * (terminal hook) and shows the notification with a "Show" button. A 🔔 before the tab name marks
 * terminals with a notification on.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { CONFIG_SECTION } from '../config/profileStore'
import { NotifyKind, TerminalActivityWatch } from '../terminal/activity'
import { plainTerminalName, SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import type { Register } from './commands'

const MARKER = '🔔 '
const MARKER_OWNER = 'notify'
const ACTIVITY_CONTEXT_KEY = 'dari.activeTerminalNotifyActivity'
const QUIET_CONTEXT_KEY = 'dari.activeTerminalNotifyQuiet'
const DEFAULT_QUIET_SECONDS = 5

export interface TerminalNotifyState {
    terminal: string
    activity: boolean
    quiet: boolean
    /** Notifications shown for this terminal so far, oldest first */
    notified: NotifyKind[]
}

interface Entry {
    watch: TerminalActivityWatch
    notified: NotifyKind[]
}

interface NotifyArgs {
    /** Tab name (without markers); default: the active terminal */
    terminal?: string
    /** true / false: turn on / off; default: toggle */
    enabled?: boolean
}

const entries = new Map<SshPseudoterminal, Entry>()

function quietMs (): number {
    const seconds = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>('terminal.notifyQuietSeconds', DEFAULT_QUIET_SECONDS)
    return Math.max(1, Number.isFinite(seconds) ? seconds : DEFAULT_QUIET_SECONDS) * 1000
}

function terminalOf (pty: SshPseudoterminal): vscode.Terminal | undefined {
    return vscode.window.terminals.find(term => sshPtyFor(term) === pty)
}

function nameOf (pty: SshPseudoterminal): string {
    const terminal = terminalOf(pty)
    return terminal ? plainTerminalName(terminal.name) : pty.profile.name
}

function isWatched (pty: SshPseudoterminal): boolean {
    return vscode.window.state.focused && sshPtyFor(vscode.window.activeTerminal) === pty
}

/** Output hook: feeds the terminal's watch, if it has one */
export function notifyOutput (pty: SshPseudoterminal, text: string): void {
    entries.get(pty)?.watch.output(text)
}

function show (pty: SshPseudoterminal, kind: NotifyKind): void {
    const name = nameOf(pty)
    const message = kind === 'activity'
        ? t('SSH {0}: new output in the terminal.', name)
        : t('SSH {0}: the output has stopped — the command may have finished.', name)
    const showLabel = t('Show')
    void vscode.window.showInformationMessage(message, showLabel).then(pick => {
        if (pick === showLabel) {
            terminalOf(pty)?.show(false)
        }
    })
}

function parseArgs (arg: unknown): NotifyArgs {
    const raw = (arg && typeof arg === 'object' && !(arg instanceof vscode.Uri) ? arg : {}) as Record<string, unknown>
    return {
        terminal: typeof raw.terminal === 'string' ? raw.terminal : undefined,
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    }
}

function targetPty (args: NotifyArgs): SshPseudoterminal {
    if (args.terminal !== undefined) {
        const terminal = vscode.window.terminals.find(term => sshPtyFor(term) && plainTerminalName(term.name) === args.terminal)
        if (!terminal) {
            throw new Error(t('No SSH terminal named {0}', args.terminal))
        }
        return sshPtyFor(terminal)!
    }
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error(t('Not an SSH terminal'))
    }
    return pty
}

function stateOf (pty: SshPseudoterminal): TerminalNotifyState {
    const entry = entries.get(pty)
    return {
        terminal: nameOf(pty),
        activity: !!entry?.watch.isEnabled('activity'),
        quiet: !!entry?.watch.isEnabled('quiet'),
        notified: [...entry?.notified ?? []],
    }
}

export function registerTerminalNotifyCommands (reg: Register): vscode.Disposable[] {
    const updateContext = (): void => {
        const active = sshPtyFor(vscode.window.activeTerminal)
        const entry = active && entries.get(active)
        void vscode.commands.executeCommand('setContext', ACTIVITY_CONTEXT_KEY, !!entry?.watch.isEnabled('activity'))
        void vscode.commands.executeCommand('setContext', QUIET_CONTEXT_KEY, !!entry?.watch.isEnabled('quiet'))
    }

    const updateWatched = (): void => {
        for (const [pty, entry] of entries) {
            entry.watch.setWatched(isWatched(pty))
        }
    }

    const remove = (pty: SshPseudoterminal, unmark: boolean): void => {
        const entry = entries.get(pty)
        if (!entry) {
            return
        }
        const name = nameOf(pty)
        entry.watch.dispose()
        entries.delete(pty)
        if (unmark) {
            pty.setNamePrefix('', name, MARKER_OWNER)
        }
    }

    const set = (kind: NotifyKind, arg: unknown, enabled?: boolean): TerminalNotifyState => {
        const args = parseArgs(arg)
        const pty = targetPty(args)
        let entry = entries.get(pty)
        const on = enabled ?? args.enabled ?? !entry?.watch.isEnabled(kind)
        if (on && !entry) {
            const created: Entry = { notified: [], watch: new TerminalActivityWatch(k => {
                created.notified.push(k)
                show(pty, k)
            }, { quietMs, watched: isWatched(pty) }) }
            entry = created
            entries.set(pty, entry)
            pty.setNamePrefix(MARKER, nameOf(pty), MARKER_OWNER)
        }
        if (entry) {
            const was = entry.watch.isEnabled(kind)
            entry.watch.setEnabled(kind, on)
            if (was !== on) {
                const name = nameOf(pty)
                vscode.window.setStatusBarMessage(kind === 'activity'
                    ? (on ? t('SSH {0}: notifying on new output', name) : t('SSH {0}: no longer notifying on new output', name))
                    : (on ? t('SSH {0}: notifying when the output stops', name) : t('SSH {0}: no longer notifying when the output stops', name)), 4000)
            }
            if (!entry.watch.active) {
                remove(pty, true)
            }
        }
        updateContext()
        return stateOf(pty)
    }

    updateContext()
    return [
        { dispose: () => { for (const pty of [...entries.keys()]) remove(pty, false) } },
        vscode.window.onDidChangeActiveTerminal(() => {
            updateWatched()
            updateContext()
        }),
        vscode.window.onDidChangeWindowState(updateWatched),
        vscode.window.onDidCloseTerminal(terminal => {
            const pty = sshPtyFor(terminal)
            if (pty) {
                remove(pty, false)
            }
        }),
        // Toggles without `enabled`; return the terminal's state
        reg('terminalNotifyActivity', t('Notify on activity'), arg => set('activity', arg)),
        reg('terminalNotifyActivityOff', t('Notify on activity'), arg => set('activity', arg, false)),
        reg('terminalNotifyQuiet', t('Notify when quiet'), arg => set('quiet', arg)),
        reg('terminalNotifyQuietOff', t('Notify when quiet'), arg => set('quiet', arg, false)),
        // For tests: `{ terminal }` → that terminal's state; no argument → every terminal with a notification on
        reg('terminalNotifyStatus', t('Notification status'), arg => {
            const args = parseArgs(arg)
            return args.terminal !== undefined ? stateOf(targetPty(args)) : [...entries.keys()].map(stateOf)
        }),
    ]
}
