/**
 * Paced send (TERM-29, Xshell's "Send ASCII file" and delayed paste): text goes into an SSH terminal
 * line by line, with a pause after each line (and optionally between characters), so slow devices,
 * serial consoles behind a console server and REPLs keep up. Optionally each line waits until the
 * output shows a prompt again. No `vscode` here — src/ui/pacedSend.ts picks the text and the
 * terminal, shows progress and stops the sender when the terminal closes or disconnects.
 *
 * Lines are typed like keys: every line ending (\r\n, \n, \r) becomes \r (Enter), and nothing is
 * wrapped in bracketed paste, so the shell or device sees each line as typed input.
 */

export interface PacedSendSettings {
    /** Pause between two lines (after the prompt, when waiting for one) */
    lineDelayMs: number
    /** Pause between two characters of a line; 0 writes the whole line at once */
    charDelayMs: number
    /** After each line, wait until the output (escape sequences removed) matches this */
    prompt?: RegExp
    /** How long to wait for the prompt before stopping */
    promptTimeoutMs: number
}

/** Where the text goes (the SSH terminal's shell) */
export interface PacedSendTarget {
    /** Types `data` into the shell */
    write (data: string): void
    /** False once the shell is closed or disconnected: the sender stops before the next write */
    isOpen (): boolean
}

export interface Timers {
    setTimeout (fn: () => void, ms: number): unknown
    clearTimeout (handle: unknown): void
}

const realTimers: Timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * done: every line was sent. cancelled: the user stopped it. closed: the terminal closed or
 * disconnected. timeout: the prompt did not appear after line `sent`.
 */
export type PacedSendStatus = 'done' | 'cancelled' | 'closed' | 'timeout'

export interface PacedSendResult {
    status: PacedSendStatus
    /** Lines written completely */
    sent: number
    total: number
}

/** Output kept for prompt matching (the end of it) */
const OUTPUT_KEEP = 4096

// CSI, OSC (BEL or ST), DCS/SOS/PM/APC strings, other two-byte escapes
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][^\x1b]*(?:\x1b\\)?|\x1b[@-Z\\-_]|\x1b[ -/]+[0-~]/g

/** Text without terminal escape sequences (what the prompt regex is matched against) */
export function stripEscapes (text: string): string {
    return text.replace(ESCAPES, '')
}

/**
 * The text as lines to type, each ending in \r (Enter). A UTF-8 byte order mark is dropped. The last
 * line keeps no \r when the text does not end with a line break (like a paste: it is typed, not run).
 */
export function splitLines (text: string): string[] {
    const body = text.startsWith('\uFEFF') ? text.slice(1) : text
    if (!body) {
        return []
    }
    const lines = body.split(/\r\n|\r|\n/)
    const last = lines.pop() as string
    const out = lines.map(l => `${l}\r`)
    if (last) {
        out.push(last)
    }
    return out
}

/** About how long sending `lines` takes without prompt waits (for the large-text warning) */
export function estimateMs (lines: readonly string[], settings: Pick<PacedSendSettings, 'lineDelayMs' | 'charDelayMs'>): number {
    const chars = lines.reduce((n, l) => n + Math.max(0, [...l].length - 1), 0)
    return Math.max(0, lines.length - 1) * settings.lineDelayMs + chars * settings.charDelayMs
}

/**
 * A prompt regular expression from the setting; '' (or only spaces) means do not wait. Throws a
 * SyntaxError for an invalid expression.
 */
export function compilePrompt (source: string | undefined): RegExp | undefined {
    return source?.trim() ? new RegExp(source) : undefined
}

/** Sends one text once; `run()` resolves when it is done or stopped. */
export class PacedSender {
    private sentLines = 0
    private stopped?: 'cancelled' | 'closed'
    private started = false
    private output = ''
    /** Ends the current pause or prompt wait early (cancel) */
    private wake?: () => void
    /** Checks the output while a prompt wait runs */
    private outputCheck?: () => void

    /** Called after each line is written */
    onProgress?: (sent: number, total: number) => void

    constructor (
        private readonly lines: readonly string[],
        private readonly settings: PacedSendSettings,
        private readonly target: PacedSendTarget,
        private readonly timers: Timers = realTimers,
    ) { }

    get total (): number {
        return this.lines.length
    }

    get sent (): number {
        return this.sentLines
    }

    /** Output the terminal shows (for the prompt wait) */
    feedOutput (text: string): void {
        this.output = (this.output + text).slice(-OUTPUT_KEEP)
        this.outputCheck?.()
    }

    /** Stops before the next write; a line half typed (character delay) stays as it is */
    cancel (reason: 'cancelled' | 'closed' = 'cancelled'): void {
        this.stopped ??= reason
        this.wake?.()
    }

    async run (): Promise<PacedSendResult> {
        if (this.started) {
            throw new Error('PacedSender.run() can only be called once')
        }
        this.started = true
        for (let i = 0; i < this.lines.length; i++) {
            if (i > 0) {
                await this.pause(this.settings.lineDelayMs)
            }
            this.output = ''
            if (!await this.writeLine(this.lines[i])) {
                break
            }
            this.sentLines = i + 1
            this.onProgress?.(this.sentLines, this.total)
            if (this.settings.prompt && this.lines[i].endsWith('\r') && !await this.waitForPrompt(this.settings.prompt)) {
                if (!this.stopped) {
                    return this.result('timeout')
                }
                break
            }
        }
        return this.result(this.stopped ?? 'done')
    }

    private result (status: PacedSendStatus): PacedSendResult {
        return { status, sent: this.sentLines, total: this.total }
    }

    /** False when it stopped (cancelled, or the terminal is gone) */
    private canWrite (): boolean {
        if (!this.stopped && !this.target.isOpen()) {
            this.stopped = 'closed'
        }
        return !this.stopped
    }

    private async writeLine (line: string): Promise<boolean> {
        if (this.settings.charDelayMs <= 0) {
            if (!this.canWrite()) {
                return false
            }
            this.target.write(line)
            return true
        }
        const chars = [...line]
        for (let c = 0; c < chars.length; c++) {
            if (c > 0) {
                await this.pause(this.settings.charDelayMs)
            }
            if (!this.canWrite()) {
                return false
            }
            this.target.write(chars[c])
        }
        return true
    }

    private pause (ms: number): Promise<void> {
        if (ms <= 0 || this.stopped) {
            return Promise.resolve()
        }
        return new Promise(resolve => {
            const handle = this.timers.setTimeout(() => {
                this.wake = undefined
                resolve()
            }, ms)
            this.wake = () => {
                this.wake = undefined
                this.timers.clearTimeout(handle)
                resolve()
            }
        })
    }

    /** True when the prompt appeared; false on timeout or when stopped */
    private waitForPrompt (prompt: RegExp): Promise<boolean> {
        return new Promise(resolve => {
            if (this.stopped) {
                resolve(false)
                return
            }
            const seen = (): boolean => {
                prompt.lastIndex = 0
                // Escapes are removed here, not per chunk: one may be split between two chunks
                return prompt.test(stripEscapes(this.output))
            }
            if (seen()) {
                resolve(true)
                return
            }
            const finish = (ok: boolean): void => {
                this.timers.clearTimeout(handle)
                this.outputCheck = undefined
                this.wake = undefined
                resolve(ok)
            }
            const handle = this.timers.setTimeout(() => finish(false), this.settings.promptTimeoutMs)
            this.wake = () => finish(false)
            this.outputCheck = () => {
                if (seen()) {
                    finish(true)
                }
            }
        })
    }
}
