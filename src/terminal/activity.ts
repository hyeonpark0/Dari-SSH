/**
 * Terminal activity / completion notifications (Tabby's "Notify on activity" and "Notify when
 * process completes"). No `vscode` here — src/ui/terminalNotify.ts tells a watch whether the user
 * is looking at its terminal, feeds it the shell output and shows the notifications.
 *
 * - activity: the first visible output while the terminal is not watched → notify once; looking at
 *   the terminal again re-arms it.
 * - quiet: output that arrived while not watched, then none for `quietMs` → notify once ("the
 *   command finished"); looking at the terminal again re-arms it.
 *
 * What does not count as output: the extension's own notices (written to the terminal without
 * passing the output hook), chunks with nothing visible in them (escape sequences only — titles,
 * cursor moves, colour resets, bells, bare line breaks), and anything in the first `graceMs` after
 * the user stopped watching: a focus-out report xterm sends by itself makes full-screen programs
 * redraw, and that is not news.
 */

export type NotifyKind = 'activity' | 'quiet'

export interface ActivityWatchOptions {
    /** How long the output must stop before "quiet" fires (read every time the timer starts) */
    quietMs: () => number
    /** Output this soon after the user stopped watching is ignored */
    graceMs?: number
    /** Whether the user looks at the terminal when the watch starts (default true) */
    watched?: boolean
}

export const DEFAULT_GRACE_MS = 1000

/* eslint-disable no-control-regex */
// CSI, OSC (also cut off at the end of a chunk), DCS/SOS/PM/APC strings, other two-byte escapes
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b[ -/]*[0-~]?/g
const INVISIBLE = /[\x00-\x20\x7f\u00a0\u200b-\u200d\u2028\u2029\ufeff]/g
/* eslint-enable no-control-regex */

/** True when `text` would put something visible on the screen (not only escape sequences or whitespace) */
export function hasVisibleOutput (text: string): boolean {
    return text.replace(ESCAPES, '').replace(INVISIBLE, '').length > 0
}

/** Per-terminal state of both notifications */
export class TerminalActivityWatch {
    private readonly enabled = new Set<NotifyKind>()
    private readonly armed = new Set<NotifyKind>()
    private watched = true
    private unwatchedAt = -Infinity
    private quietTimer?: ReturnType<typeof setTimeout>
    private readonly graceMs: number

    constructor (
        private readonly onNotify: (kind: NotifyKind) => void,
        private readonly options: ActivityWatchOptions,
    ) {
        this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS
        this.watched = options.watched ?? true
    }

    isEnabled (kind: NotifyKind): boolean {
        return this.enabled.has(kind)
    }

    /** Some notification is on */
    get active (): boolean {
        return this.enabled.size > 0
    }

    /** Turns a notification on (armed) or off */
    setEnabled (kind: NotifyKind, on: boolean): void {
        if (on) {
            this.enabled.add(kind)
            this.armed.add(kind)
        } else {
            this.enabled.delete(kind)
            this.armed.delete(kind)
            if (kind === 'quiet') {
                this.clearQuiet()
            }
        }
    }

    /** The user looks at the terminal (active terminal of the focused window) or stopped looking */
    setWatched (watched: boolean): void {
        if (watched === this.watched) {
            return
        }
        this.watched = watched
        if (watched) {
            // They saw it: whatever was pending is old news, and the next output is news again
            this.clearQuiet()
            for (const kind of this.enabled) {
                this.armed.add(kind)
            }
        } else {
            this.unwatchedAt = Date.now()
        }
    }

    /** A piece of shell output */
    output (text: string): void {
        if (!this.active || !hasVisibleOutput(text)) {
            return
        }
        if (this.watched) {
            this.clearQuiet()
            return
        }
        if (Date.now() - this.unwatchedAt < this.graceMs) {
            return
        }
        if (this.armed.has('activity')) {
            this.armed.delete('activity')
            this.onNotify('activity')
        }
        if (this.armed.has('quiet')) {
            this.clearQuiet()
            this.quietTimer = setTimeout(() => {
                this.quietTimer = undefined
                if (!this.watched && this.armed.delete('quiet')) {
                    this.onNotify('quiet')
                }
            }, Math.max(0, this.options.quietMs()))
        }
    }

    dispose (): void {
        this.clearQuiet()
        this.enabled.clear()
        this.armed.clear()
    }

    private clearQuiet (): void {
        if (this.quietTimer) {
            clearTimeout(this.quietTimer)
            this.quietTimer = undefined
        }
    }
}
