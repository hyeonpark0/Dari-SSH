/**
 * Broadcast input (Tabby's multifocus.service.ts): what the user types in one SSH terminal of the
 * group is typed into the others too. No `vscode` here — the pty joins/leaves and reports input,
 * src/ui/broadcast.ts shows the state (status bar, tab names, notices).
 *
 * What is mirrored: input the user gives the terminal while its shell is open — keystrokes, pastes,
 * Ctrl+C / Ctrl+D. What is not: input the extension types itself (sudo password offers, login
 * scripts, the initial cd write to the channel directly; snippets use handleInput(…, false)), input
 * while a terminal is connecting or at its reconnect prompt, and replies the terminal emulator sends
 * on its own (cursor position, device attributes, focus, colour queries, mouse reports) — those
 * answer one shell's query and mean nothing to the others.
 */

export interface BroadcastMember {
    /** The shell is open (connected); only open terminals receive or send broadcast input */
    readonly isOpen: boolean
    /** Types input mirrored from another member into this shell (not mirrored again) */
    mirrorInput (data: string): void
}

export type LeaveReason = 'closed' | 'disconnected' | 'removed'
export type StopReason = 'user' | 'tooFew' | 'replaced'

export type BroadcastEvent<M> =
    | { kind: 'started', members: M[] }
    | { kind: 'left', member: M, reason: LeaveReason, members: M[] }
    | { kind: 'stopped', members: M[], reason: StopReason }

/** Fewer connected terminals than this and broadcasting stops on its own */
export const MIN_MEMBERS = 2

// Replies xterm.js sends through the pty input without a key being pressed
const REPORT = [
    '\\x1b\\[\\d+;\\d+R', // cursor position report (DSR 6)
    '\\x1b\\[\\??\\d+(?:;\\d+)*n', // device status report
    '\\x1b\\[[?>=][\\d;]*c', // primary / secondary device attributes
    '\\x1b\\[\\??\\d+(?:;\\d+)*\\$y', // mode report (DECRPM)
    '\\x1b\\[\\d+(?:;\\d+)*t', // window size / position reports
    '\\x1b\\[\\?\\d*u', // keyboard protocol query reply
    '\\x1b\\[[IO]', // focus in / out
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', // OSC replies (colours, clipboard query)
    '\\x1bP[^\\x1b]*\\x1b\\\\', // DCS replies (DECRQSS, XTGETTCAP)
    '\\x1b\\[<\\d+;\\d+;\\d+[Mm]', // SGR mouse report
    '\\x1b\\[M[\\s\\S]{3}', // X10 mouse report
].join('|')
const ONLY_REPORTS = new RegExp(`^(?:${REPORT})+$`)

/**
 * True when `data` consists only of terminal replies (not typed by the user). A chunk with anything
 * else in it is mirrored unchanged, so typed text is never altered.
 * Known ambiguity: Shift/Ctrl/Alt+F3 (`ESC[1;<mod>R`) looks like a cursor position report and is not mirrored.
 */
export function isTerminalReport (data: string): boolean {
    return ONLY_REPORTS.test(data)
}

/** Should input given in a member be typed into the other members? */
export function shouldMirror (data: string): boolean {
    return data.length > 0 && !isTerminalReport(data)
}

/**
 * The broadcast group (one at a time, like Tabby). Starting needs at least two open terminals; a
 * member that is closed or disconnects leaves, and when fewer than two are left the group stops.
 */
export class BroadcastGroup<M extends BroadcastMember = BroadcastMember> {
    private readonly members = new Set<M>()
    private readonly listeners = new Set<(e: BroadcastEvent<M>) => void>()

    get active (): boolean {
        return this.members.size >= MIN_MEMBERS
    }

    get size (): number {
        return this.members.size
    }

    list (): M[] {
        return [...this.members]
    }

    has (member: M): boolean {
        return this.members.has(member)
    }

    onEvent (listener: (e: BroadcastEvent<M>) => void): { dispose (): void } {
        this.listeners.add(listener)
        return { dispose: () => this.listeners.delete(listener) }
    }

    private emit (e: BroadcastEvent<M>): void {
        for (const l of [...this.listeners]) {
            l(e)
        }
    }

    /**
     * Starts broadcasting between the open terminals of `candidates` (a running group stops first).
     * Returns the members, or an empty list (nothing started) when fewer than two are open.
     */
    start (candidates: Iterable<M>): M[] {
        const open = [...new Set(candidates)].filter(m => m.isOpen)
        if (open.length < MIN_MEMBERS) {
            return []
        }
        if (this.members.size) {
            this.stop('replaced')
        }
        for (const m of open) {
            this.members.add(m)
        }
        this.emit({ kind: 'started', members: this.list() })
        return this.list()
    }

    stop (reason: StopReason = 'user'): void {
        if (!this.members.size) {
            return
        }
        const members = this.list()
        this.members.clear()
        this.emit({ kind: 'stopped', members, reason })
    }

    /** A member closed or disconnected (no-op for terminals not in the group) */
    leave (member: M, reason: LeaveReason = 'removed'): void {
        if (!this.members.delete(member)) {
            return
        }
        this.emit({ kind: 'left', member, reason, members: this.list() })
        if (this.members.size < MIN_MEMBERS) {
            this.stop('tooFew')
        }
    }

    /**
     * The user gave `data` to `source`; types it into the other open members and returns them.
     * Members found disconnected on the way leave the group.
     */
    input (source: M, data: string): M[] {
        if (!this.members.has(source) || !shouldMirror(data)) {
            return []
        }
        const targets: M[] = []
        for (const m of this.list()) {
            if (m === source) {
                continue
            }
            if (!m.isOpen) {
                this.leave(m, 'disconnected')
                continue
            }
            targets.push(m)
        }
        if (!this.members.has(source)) {
            // The others all left: the group stopped
            return []
        }
        for (const m of targets) {
            m.mirrorInput(data)
        }
        return targets
    }
}

/** The group the SSH ptys report to */
export const inputBroadcast = new BroadcastGroup()

/** What VS Code's Terminal.sendText hands the pty: line ends as Enter, plus Enter if asked */
export function asTypedInput (text: string, enter: boolean): string {
    const data = text.replace(/\r?\n/g, '\r')
    return enter && !data.endsWith('\r') ? data + '\r' : data
}
