/**
 * AI-09: what agents do, on screen as it happens. `dari.agent.showActivity`:
 * - `terminal` (default): a one-line note in the user's SSH terminal of that host, and the full
 *   record (commands, output, outcome) in the "Dari Agent Activity" terminal. With no SSH terminal
 *   open for the host, the activity terminal shows itself instead (without taking the focus).
 * - `activity`: only the activity terminal, shown when the first call comes.
 * - `off`: nothing on screen (the audit log is unchanged).
 *
 * Nothing here is written to a file: the activity terminal keeps its record in memory, for this
 * window only. Server output is shown without its escape sequences (activityFormat.ts).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { CONFIG_SECTION } from '../config/profileStore'
import { activityNote, activityText } from '../agent/activityFormat'
import { AgentActivity } from '../agent/contract'
import { stripAnsi } from '../terminal/suggest'
import { sshPtyFor } from '../terminal/sshPty'
import { CommandContext } from './common'
import type { Register } from './commands'

export type ActivityMode = 'terminal' | 'activity' | 'off'

/** Most text the activity terminal keeps to show again when it is opened */
const HISTORY_LIMIT = 1024 * 1024

class ActivityPty implements vscode.Pseudoterminal {
    private readonly writeEmitter = new vscode.EventEmitter<string>()
    private readonly closeEmitter = new vscode.EventEmitter<void>()
    readonly onDidWrite = this.writeEmitter.event
    readonly onDidClose = this.closeEmitter.event
    private opened = false
    private hinted = false

    constructor (private readonly history: () => string, private readonly closed: () => void) { }

    open (): void {
        this.opened = true
        this.writeEmitter.fire(`\x1b[2m${t('Dari SSH agent activity: what agents run and get, in this window only (not saved). Typing here does nothing.')}\x1b[0m\r\n\r\n`)
        this.writeEmitter.fire(this.history())
    }

    write (text: string): void {
        if (this.opened) {
            this.writeEmitter.fire(text)
        }
    }

    handleInput (): void {
        if (!this.hinted) {
            this.hinted = true
            this.writeEmitter.fire(`\x1b[2m${t('This terminal only shows agent activity; it does not reach any server.')}\x1b[0m\r\n`)
        }
    }

    close (): void {
        this.closed()
    }

    dispose (): void {
        this.writeEmitter.dispose()
        this.closeEmitter.dispose()
    }
}

export class AgentActivityView implements vscode.Disposable {
    private history: string[] = []
    private historySize = 0
    private terminal?: vscode.Terminal
    private pty?: ActivityPty
    /** Calls whose heading is on screen already (their begin came) */
    private readonly headed = new Set<number>()
    private readonly disposables: vscode.Disposable[] = []

    constructor (private readonly ctx: CommandContext) {
        this.disposables.push(vscode.window.registerTerminalLinkProvider({
            provideTerminalLinks: (context: vscode.TerminalLinkContext) => {
                const label = this.linkLabel()
                const at = context.line.indexOf(label)
                return at >= 0 ? [new vscode.TerminalLink(at, label.length, t('Open the agent activity terminal'))] : []
            },
            handleTerminalLink: () => {
                this.show(false)
            },
        }))
    }

    private mode (): ActivityMode {
        const value = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('agent.showActivity', 'terminal')
        return value === 'activity' || value === 'off' ? value : 'terminal'
    }

    private linkLabel (): string {
        return t('see Agent Activity')
    }

    private hostName (id: string | undefined): string | undefined {
        return id === undefined ? undefined : this.ctx.store.get(id)?.name ?? id
    }

    /** The SSH terminal the user works in for `hostId`: the active one if it is, else the newest */
    private sshTerminalOf (hostId: string): ReturnType<typeof sshPtyFor> {
        const active = sshPtyFor(vscode.window.activeTerminal)
        if (active?.profile.id === hostId) {
            return active
        }
        for (const terminal of [...vscode.window.terminals].reverse()) {
            const pty = sshPtyFor(terminal)
            if (pty?.profile.id === hostId) {
                return pty
            }
        }
        return undefined
    }

    handle (ev: AgentActivity): void {
        const mode = this.mode()
        if (mode === 'off') {
            return
        }
        const text = activityText(ev, this.hostName(ev.hostId), this.headed.has(ev.id))
        if (ev.phase === 'begin') {
            if (this.headed.has(ev.id)) {
                return
            }
            this.headed.add(ev.id)
        } else {
            this.headed.delete(ev.id)
        }
        this.append(text)
        if (ev.phase !== 'end') {
            return
        }
        const pty = mode === 'terminal' && ev.hostId !== undefined ? this.sshTerminalOf(ev.hostId) : undefined
        if (pty) {
            pty.note([activityNote(ev, this.linkLabel())])
        } else if (!this.terminal && (mode === 'activity' || ev.hostId !== undefined)) {
            // No SSH terminal to note it in: the activity terminal comes up, without the focus
            this.show(true)
        }
    }

    private append (text: string): void {
        this.history.push(text)
        this.historySize += text.length
        while (this.historySize > HISTORY_LIMIT && this.history.length > 1) {
            this.historySize -= this.history.shift()!.length
        }
        this.pty?.write(text)
    }

    /** Opens (or brings up) the activity terminal */
    show (preserveFocus: boolean): void {
        if (!this.terminal) {
            const pty = new ActivityPty(() => this.history.join(''), () => {
                this.terminal = undefined
                this.pty = undefined
            })
            this.pty = pty
            this.terminal = vscode.window.createTerminal({ name: t('Dari Agent Activity'), pty, iconPath: new vscode.ThemeIcon('hubot'), isTransient: true })
        }
        this.terminal.show(preserveFocus)
    }

    /** The record as plain text (E2E) */
    plainHistory (): string {
        return stripAnsi(this.history.join('')).replace(/\r\n/g, '\n')
    }

    dispose (): void {
        this.terminal?.dispose()
        for (const d of this.disposables) {
            d.dispose()
        }
    }
}

/** `dari.agentActivity`: opens the activity terminal; `{ history: true }` returns its record (E2E only) */
export function registerAgentActivity (ctx: CommandContext, reg: Register, view: AgentActivityView): vscode.Disposable[] {
    return [
        reg('agentActivity', t('Show agent activity'), (arg?: unknown) => {
            if (ctx.testMode && (arg as { history?: unknown } | undefined)?.history === true) {
                return view.plainHistory()
            }
            view.show(false)
            return undefined
        }),
    ]
}
