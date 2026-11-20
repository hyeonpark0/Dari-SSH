/**
 * Command suggestions in SSH terminals (TERM-31): what the user is typing on the shell's command
 * line, the commands they ran before on each host, and the gray text shown after the cursor.
 *
 * The line is followed from the keys typed in this window: letters, Backspace, Ctrl+W, Ctrl+U,
 * Enter and Ctrl+C keep it known. Keys the shell handles itself (arrows, Tab, history search,
 * Ctrl+A …) make it unknown until the next Enter, and nothing is suggested then.
 *
 * A line is remembered only when the shell echoed what was typed: password prompts do not echo,
 * so passwords are never stored. Lines starting with a space (like HISTCONTROL=ignorespace) and
 * lines that look like they hold a secret are left out too.
 *
 * No `vscode` import (unit tested).
 */
import { redactSecrets } from '../core/redact'

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_X][^\x1b]*\x1b\\|\x1b[ -/]*[0-~]/g

/** Output text without escape sequences */
export function stripAnsi (text: string): string {
    return text.replace(ANSI, '')
}

/** Lines that look like they contain a password, token or key: never stored */
export function looksSecret (line: string): boolean {
    return /(pass(word|wd)?|pwd|token|secret|api[_-]?key|private[_-]?key|credential)s?["']?\s*[=:]\s*\S/i.test(line) ||
        /--?(pass(word|wd)?|token|secret)[= ]\S/i.test(line) ||
        /\bmysql(dump|admin)?\b.*\s-p\S/.test(line) ||
        /\bsshpass\b/.test(line) ||
        /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(line) ||
        /\s-u\s+\S+:\S+/.test(line) ||
        // SEC-32: what the log masks (…_KEY=, --service-token-secret, Bearer …) and a few more
        redactSecrets(line) !== line ||
        /\bdocker\s+login\b.*\s-p\s*\S/.test(line) ||
        /\bhtpasswd\b.*\s-\w*b\b/.test(line) ||
        /\|\s*sudo\b.*\s-S\b/.test(line) ||
        /\s-U\s*\S+%\S+/.test(line)
}

export interface SubmittedLine {
    line: string
    /** Typed with echo and fit to remember */
    record: boolean
}

/** How many characters `a` and `b` share at the start */
function samePrefix (a: string, b: string): number {
    let n = 0
    while (n < a.length && n < b.length && a[n] === b[n]) {
        n++
    }
    return n
}

/** Follows the command line the user is typing, from their keys and the shell's echo */
export class InputLine {
    /** The line as typed since the last Enter */
    text = ''
    /** false: the shell changed the line in a way not followed here (Tab, arrows, history …) */
    certain = true
    /** Typed letters whose echo has not come yet */
    private pendingEcho = ''
    private pendingErase = false
    /** The last output ended right after the echo of what was typed (the cursor is at the line's end) */
    private atEcho = false
    /** A line sent with Enter, recorded once its echo has come */
    private awaiting?: { line: string, pending: string, until: number }
    /** Something typed on this line was not echoed: never recorded */
    private unechoed = false

    private reset (): void {
        this.text = ''
        this.certain = true
        this.pendingEcho = ''
        this.pendingErase = false
        this.atEcho = false
        this.unechoed = false
    }

    /** The extension typed something itself (snippets, paced send): the line is not followed */
    unsure (): void {
        this.certain = false
        this.atEcho = false
    }

    /** Keys typed by the user; returns lines sent with Enter that are recorded right away */
    input (data: string, now = Date.now()): SubmittedLine[] {
        const done: SubmittedLine[] = []
        // eslint-disable-next-line no-control-regex
        const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data)
        if (paste) {
            // Pasted text: one line is typed text; several lines are not followed
            if (/[\r\n]/.test(paste[1])) {
                this.unsure()
                return done
            }
            data = paste[1]
        }
        this.atEcho = false
        for (let i = 0; i < data.length; i++) {
            const c = data[i]
            if (c === '\x1b') {
                // An escape sequence (arrows, Home, Alt+…): the shell moves or edits the line itself
                this.certain = false
                // eslint-disable-next-line no-control-regex
                const csi = /^\x1b(\[[0-?]*[ -/]*[@-~]|O.|.)?/.exec(data.slice(i))
                i += (csi?.[0].length ?? 1) - 1
                continue
            }
            if (c === '\r' || c === '\n') {
                const line = this.text
                const record = this.certain && !this.unechoed && line.trim() !== '' && !line.startsWith(' ') && !looksSecret(line)
                if (record) {
                    if (this.pendingEcho) {
                        this.awaiting = { line: line.trimEnd(), pending: this.pendingEcho, until: now + 3000 }
                    } else {
                        done.push({ line: line.trimEnd(), record: true })
                    }
                } else if (line.trim()) {
                    done.push({ line: line.trimEnd(), record: false })
                }
                this.reset()
                continue
            }
            if (c === '\x7f' || c === '\b') {
                if (this.text) {
                    this.text = [...this.text].slice(0, -1).join('')
                    this.pendingEcho = [...this.pendingEcho].slice(0, -1).join('')
                    this.pendingErase = true
                }
                continue
            }
            if (c === '\x17') {
                // Ctrl+W: the word before the cursor (and the spaces after it)
                this.text = this.text.replace(/\S*\s*$/, '')
                this.pendingEcho = ''
                this.pendingErase = true
                continue
            }
            if (c === '\x15' || c === '\x03') {
                // Ctrl+U (the cursor is at the end: the whole line) / Ctrl+C (a new line)
                const certain = this.certain || c === '\x03'
                this.reset()
                this.certain = certain
                continue
            }
            if (c < ' ') {
                // Tab, Ctrl+A/E/K/R/L … are the shell's
                this.certain = false
                continue
            }
            this.text += c
            this.pendingEcho += c
        }
        return done
    }

    /**
     * Shell output: matches the echo of what was typed. The echo has to come first and in one
     * piece (escape sequences aside); anything else first means it was not echoed, so a password
     * typed at a prompt never counts as echoed because its letters show up in later output.
     * Returns lines whose echo came now (to be recorded).
     */
    output (data: string, now = Date.now()): string[] {
        const recorded: string[] = []
        if (this.awaiting && now > this.awaiting.until) {
            this.awaiting = undefined
        }
        const visible = stripAnsi(data)
        let rest = visible
        // A line sent with Enter before its echo came
        if (this.awaiting && rest) {
            const n = samePrefix(rest, this.awaiting.pending)
            if (n === this.awaiting.pending.length) {
                recorded.push(this.awaiting.line)
                rest = rest.slice(n)
                this.awaiting = undefined
            } else if (n === rest.length) {
                this.awaiting.pending = this.awaiting.pending.slice(n)
                rest = ''
            } else {
                this.awaiting = undefined
            }
        }
        let atEcho = this.atEcho
        if (this.pendingEcho && rest) {
            const n = samePrefix(rest, this.pendingEcho)
            if (n > 0) {
                this.pendingEcho = this.pendingEcho.slice(n)
                rest = rest.slice(n)
                atEcho = this.pendingEcho === '' && rest === ''
            } else {
                // Not echoed (a password prompt) or something else printed first: not recorded
                this.unechoed = true
                this.pendingEcho = ''
                atEcho = false
            }
        } else if (rest) {
            // Backspace erases with "\b \b"; anything else moves on from the typed line
            atEcho = this.pendingErase && /^[\b ]+$/.test(rest)
        }
        // Erasing with cursor moves and ESC[K only (no visible text)
        // eslint-disable-next-line no-control-regex
        if (this.pendingErase && visible === '' && /\x1b\[[0-9]*[DK]|\x08/.test(data)) {
            atEcho = true
        }
        if (atEcho) {
            this.pendingErase = false
        }
        this.atEcho = atEcho && this.pendingEcho === ''
        return recorded
    }

    /** The cursor is at the end of a known, non-empty line right after its echo: gray text may follow */
    get readyForGhost (): boolean {
        return this.certain && this.atEcho && this.text.trim() !== ''
    }

    /** The word being typed (after the last space) */
    get word (): string {
        return /\S*$/.exec(this.text)?.[0] ?? ''
    }
}

export interface HistoryEntry {
    cmd: string
    count: number
    /** Epoch ms of the last use */
    last: number
}

/** Commands run on one host, most recent last */
export class CommandHistory {
    private readonly list: HistoryEntry[]

    constructor (entries: readonly HistoryEntry[] = [], private readonly max = 1000) {
        this.list = entries.filter(e => e && typeof e.cmd === 'string' && e.cmd.trim()).map(e => ({ cmd: e.cmd, count: Math.max(1, e.count | 0), last: e.last || 0 }))
        this.list.sort((a, b) => a.last - b.last)
        this.trim()
    }

    private trim (): void {
        if (this.list.length > this.max) {
            this.list.splice(0, this.list.length - this.max)
        }
    }

    add (cmd: string, now = Date.now()): void {
        const line = cmd.trimEnd()
        if (!line.trim()) {
            return
        }
        const i = this.list.findIndex(e => e.cmd === line)
        const entry = i >= 0 ? this.list.splice(i, 1)[0] : { cmd: line, count: 0, last: now }
        entry.count++
        entry.last = now
        this.list.push(entry)
        this.trim()
    }

    /** The most recent command that starts with `prefix` and is longer: the gray text after the cursor */
    inline (prefix: string): string | undefined {
        if (!prefix.trim()) {
            return undefined
        }
        for (let i = this.list.length - 1; i >= 0; i--) {
            const cmd = this.list[i].cmd
            if (cmd.length > prefix.length && cmd.startsWith(prefix)) {
                return cmd
            }
        }
        return undefined
    }

    /** Commands containing `text` (starting with it first), by how often and how lately they were used */
    matching (text: string, limit = 50, now = Date.now()): HistoryEntry[] {
        const score = (e: HistoryEntry): number => {
            const days = Math.max(0, (now - e.last) / 86400000)
            return e.count / (1 + days / 7) + (e.cmd.startsWith(text) ? 1000 : 0)
        }
        return this.list
            .filter(e => !text || e.cmd.includes(text))
            .map(e => ({ e, s: score(e) }))
            .sort((a, b) => b.s - a.s || b.e.last - a.e.last)
            .slice(0, limit)
            .map(x => x.e)
    }

    entries (): HistoryEntry[] {
        return this.list.map(e => ({ ...e }))
    }

    get size (): number {
        return this.list.length
    }
}

/**
 * Gray text after the cursor that leaves the cursor where it is: saved and restored, no line
 * wrap (text past the right edge is cut), any colors of the shell restored with the cursor.
 */
export function ghostSequence (rest: string): string {
    // eslint-disable-next-line no-control-regex
    const clean = rest.replace(/[\x00-\x1f\x7f]/g, '')
    return `\x1b7\x1b[?7l\x1b[90m${clean}\x1b[0m\x1b[?7h\x1b8`
}

/** Erases the gray text (from the cursor to the end of the line) */
export const GHOST_CLEAR = '\x1b[K'
