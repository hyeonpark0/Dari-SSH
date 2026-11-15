/**
 * Following a remote file (`tail -F`) in a terminal tab: the command, and a filter that keeps only
 * matching lines and highlights the matches. No `vscode` import (unit tested).
 */
import { shellQuote } from '../core/util'

export const DEFAULT_FOLLOW_LINES = 200

/**
 * `tail -F` follows the name (log rotation); BusyBox builds without it get `tail -f`.
 * Run with `sh -c` (see shellFs `sh`), so it works whatever the login shell is.
 */
export function followScript (remotePath: string, lines = DEFAULT_FOLLOW_LINES): string {
    const p = shellQuote(remotePath)
    const n = Math.max(0, Math.floor(lines))
    return `tail -n ${n} -F -- ${p} 2>/dev/null || exec tail -n ${n} -f -- ${p}`
}

const HIGHLIGHT_ON = '\x1b[30;43m'
const HIGHLIGHT_OFF = '\x1b[0m'

export interface Matcher {
    /** What the user typed */
    source: string
    regex: RegExp
}

/**
 * Text → case-insensitive match of that text; `/pattern/` → regular expression (case-insensitive).
 * Empty → no filter. Throws on an invalid regular expression.
 */
export function parseFilter (input: string): Matcher | undefined {
    const text = input.trim()
    if (!text) {
        return undefined
    }
    const re = /^\/(.+)\/$/.exec(text)
    const pattern = re ? re[1] : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return { source: text, regex: new RegExp(pattern, 'gi') }
}

/**
 * Turns the output of the exec channel into terminal text: line ends as CRLF and, with a filter,
 * only matching lines (whole lines: a partial line waits for its end) with the matches highlighted.
 */
export class FollowFilter {
    private partial = ''

    constructor (private matcher?: Matcher) { }

    get filter (): Matcher | undefined {
        return this.matcher
    }

    setFilter (matcher: Matcher | undefined): void {
        this.matcher = matcher
    }

    feed (chunk: string): string {
        const text = this.partial + chunk.replace(/\r\n/g, '\n')
        const lines = text.split('\n')
        const last = lines.pop() ?? ''
        if (!this.matcher) {
            this.partial = ''
            return (lines.length ? lines.join('\r\n') + '\r\n' : '') + last
        }
        this.partial = last
        return lines.filter(line => this.matches(line)).map(line => this.highlight(line) + '\r\n').join('')
    }

    /** A remaining line without its end (the stream ended) */
    flush (): string {
        const rest = this.partial
        this.partial = ''
        return rest && (!this.matcher || this.matches(rest)) ? this.highlight(rest) : ''
    }

    private matches (line: string): boolean {
        this.matcher!.regex.lastIndex = 0
        return this.matcher!.regex.test(line)
    }

    private highlight (line: string): string {
        if (!this.matcher) {
            return line
        }
        this.matcher.regex.lastIndex = 0
        return line.replace(this.matcher.regex, m => m ? `${HIGHLIGHT_ON}${m}${HIGHLIGHT_OFF}` : m)
    }
}
