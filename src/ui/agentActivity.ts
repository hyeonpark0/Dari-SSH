/**
 * AI-09: what agents do, on screen as it happens. `dari.agent.showActivity`:
 * - `terminal` (default): a one-line note in the user's SSH terminal of that host, and the full
 *   record (commands, output, outcome) in an activity terminal of that host ("Agent Activity:
 *   web-1"). With no SSH terminal open for the host, its activity terminal shows itself instead
 *   (without taking the focus).
 * - `single`: the same notes, and one activity terminal for every host ("Dari Agent Activity").
 * - `activity`: only the activity terminals of each host, shown when a host's first call comes.
 * - `off`: nothing on screen (the audit log is unchanged).
 * Calls about no host (list_hosts) show only in the single terminal; the audit log has them all.
 *
 * Nothing here is written to a file: each activity terminal keeps its record in memory, for this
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

export type ActivityMode = 'terminal' | 'single' | 'activity' | 'off'

/** Most text one activity terminal keeps to show again when it is opened */
const HISTORY_LIMIT = 1024 * 1024
/** Key of the one activity terminal of the `single` mode */
const ALL = '*'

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

/** The record and the terminal of one host (or of all, in the `single` mode) */
class ActivityChannel implements vscode.Disposable {
    private history: string[] = []
    private historySize = 0
    terminal?: vscode.Terminal
    private pty?: ActivityPty

    constructor (private readonly look: () => { name: string, color?: vscode.ThemeColor }) { }

    get empty (): boolean {
        return this.history.length === 0
    }

    append (text: string): void {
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
            const { name, color } = this.look()
            this.terminal = vscode.window.createTerminal({ name, pty, iconPath: new vscode.ThemeIcon('hubot'), color, isTransient: true })
        }
        this.terminal.show(preserveFocus)
    }

    plain (): string {
        return stripAnsi(this.history.join('')).replace(/\r\n/g, '\n')
    }

    dispose (): void {
        this.terminal?.dispose()
    }
}

class ActivityLink extends vscode.TerminalLink {
    constructor (start: number, length: number, readonly key: string) {
        super(start, length, t('Open the agent activity terminal'))
    }
}

export class AgentActivityView implements vscode.Disposable {
    private readonly channels = new Map<string, ActivityChannel>()
    /** Calls whose heading is on screen already (their begin came) */
    private readonly headed = new Set<number>()
    private readonly disposables: vscode.Disposable[] = []

    constructor (private readonly ctx: CommandContext) {
        this.disposables.push(vscode.window.registerTerminalLinkProvider({
            provideTerminalLinks: (context: vscode.TerminalLinkContext) => {
                const label = this.linkLabel()
                const at = context.line.indexOf(label)
                if (at < 0) {
                    return []
                }
                // The note is in the SSH terminal of the host it is about: open that host's record
                const key = this.mode() === 'single' ? ALL : sshPtyFor(context.terminal)?.profile.id ?? ALL
                return [new ActivityLink(at, label.length, key)]
            },
            handleTerminalLink: (link: ActivityLink) => {
                this.channel(this.channels.has(link.key) ? link.key : ALL).show(false)
            },
        }))
    }

    private mode (): ActivityMode {
        const value = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('agent.showActivity', 'terminal')
        return value === 'single' || value === 'activity' || value === 'off' ? value : 'terminal'
    }

    private linkLabel (): string {
        return t('see Agent Activity')
    }

    private hostName (id: string | undefined): string | undefined {
        return id === undefined ? undefined : this.ctx.store.get(id)?.name ?? id
    }

    private channel (key: string): ActivityChannel {
        let channel = this.channels.get(key)
        if (!channel) {
            channel = new ActivityChannel(() => {
                if (key === ALL) {
                    return { name: t('Dari Agent Activity') }
                }
                const profile = this.ctx.store.get(key)
                return {
                    name: t('Agent Activity: {0}', profile?.name ?? key),
                    ...(profile?.color ? { color: new vscode.ThemeColor(profile.color) } : {}),
                }
            })
            this.channels.set(key, channel)
        }
        return channel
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
        const key = mode === 'single' ? ALL : ev.hostId
        if (key === undefined) {
            // About no host (list_hosts): no terminal of its own; the audit log has it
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
        const channel = this.channel(key)
        channel.append(text)
        if (ev.phase !== 'end') {
            return
        }
        const pty = mode !== 'activity' && ev.hostId !== undefined ? this.sshTerminalOf(ev.hostId) : undefined
        if (pty) {
            pty.note([activityNote(ev, this.linkLabel())])
        } else if (!channel.terminal && (mode === 'activity' || ev.hostId !== undefined)) {
            // No SSH terminal to note it in: the activity terminal comes up, without the focus
            channel.show(true)
        }
    }

    /** Opens the activity of a host: the only one there is, or one the user picks */
    async pick (): Promise<void> {
        const used = [...this.channels.entries()].filter(([, c]) => !c.empty)
        if (!used.length) {
            void vscode.window.showInformationMessage(t('No agent activity yet in this window.'))
            return
        }
        if (used.length === 1) {
            used[0][1].show(false)
            return
        }
        const items = used.map(([key, channel]) => ({ label: `$(hubot) ${key === ALL ? t('All hosts') : this.hostName(key) ?? key}`, channel }))
        const pick = await vscode.window.showQuickPick(items, { title: t('Show agent activity of which host?') })
        pick?.channel.show(false)
    }

    /** The record as plain text, of one host or of all (E2E) */
    plainHistory (hostId?: string): string {
        if (hostId !== undefined) {
            return this.channels.get(hostId)?.plain() ?? ''
        }
        return [...this.channels.values()].map(c => c.plain()).join('')
    }

    /** Names of the activity terminals open now (E2E) */
    terminalNames (): string[] {
        return [...this.channels.values()].flatMap(c => c.terminal ? [c.terminal.name] : [])
    }

    dispose (): void {
        for (const c of this.channels.values()) {
            c.dispose()
        }
        for (const d of this.disposables) {
            d.dispose()
        }
    }
}

/**
 * `dari.agentActivity`: opens the activity of a host (a pick when there are several);
 * `{ history: true, host? }` returns the record and `{ terminals: true }` the open activity
 * terminals (E2E only).
 */
export function registerAgentActivity (ctx: CommandContext, reg: Register, view: AgentActivityView): vscode.Disposable[] {
    return [
        reg('agentActivity', t('Show agent activity'), async (arg?: unknown) => {
            const a = arg as { history?: unknown, host?: unknown, terminals?: unknown } | undefined
            if (ctx.testMode && a?.history === true) {
                return view.plainHistory(typeof a.host === 'string' ? a.host : undefined)
            }
            if (ctx.testMode && a?.terminals === true) {
                return view.terminalNames()
            }
            await view.pick()
            return undefined
        }),
    ]
}
