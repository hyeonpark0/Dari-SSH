/**
 * AI-09: a few lines of our own shown in an SSH terminal, above the line the shell is on. They are
 * written to the screen only: nothing reaches the shell, its history or the session log.
 *
 * The shell's current line (its prompt and what was typed, as the screen shows it) is kept from
 * the output, so the note can take its place and the line is drawn again below it. When that line
 * is not known (too long, or the output was cut), the note goes on a new line instead.
 *
 * No `vscode` import.
 */
import { displayWidth } from '../ssh/fleet'
import { stripAnsi } from './suggest'

/** Longest current line kept to draw again */
const MAX_TAIL = 4096

/** The text written to the screen since the last line break */
export class ScreenTail {
    private tail: string | undefined = ''

    /** Output exactly as written to the screen */
    feed (out: string): void {
        const end = out.lastIndexOf('\n')
        if (end >= 0) {
            this.tail = out.slice(end + 1)
        } else if (this.tail !== undefined) {
            this.tail += out
        }
        if (this.tail !== undefined && this.tail.length > MAX_TAIL) {
            this.tail = undefined
        }
    }

    /** The current line, or undefined when it is not known */
    get line (): string | undefined {
        return this.tail
    }
}

/**
 * What to write so `lines` show above the current line: the line is cleared, the note written,
 * and the line drawn again (the cursor ends where it was, at the end of the line). A line that
 * wraps past `columns` (or redraws itself with a carriage return) can't be cleared in one go: it
 * stays, and the note and a fresh copy of it follow. Without a known current line the note starts
 * on a new line and the cursor is left after it.
 */
export function noteSequence (lines: string[], current: string | undefined, columns: number): string {
    const body = lines.map(l => `\x1b[2m${l}\x1b[0m`).join('\r\n')
    if (current === undefined) {
        return `\r\n${body}\r\n`
    }
    if (current.includes('\r') || displayWidth(stripAnsi(current)) >= columns) {
        return `\r\n${body}\r\n${current}`
    }
    return `\r\x1b[2K${body}\r\n${current}`
}
