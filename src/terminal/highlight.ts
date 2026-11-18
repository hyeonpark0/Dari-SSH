/**
 * Keyword highlighting in SSH terminals (TERM-27, like Xshell's highlight sets): words or regular
 * expressions in the shell output get a color, by rules from `dari.terminal.highlight.rules`.
 *
 * Only what is shown changes (session logs keep the plain output), and only plain text: the
 * highlighter follows the escape sequences in the stream and leaves alone text the program already
 * colors or styles, and everything while a full-screen program (alternate screen: vim, less, top)
 * runs. A match that a chunk boundary splits is not colored (the output is never held back).
 * No `vscode` import (unit tested).
 */
import { t } from '../core/l10n'

export interface HighlightRule {
    /** Word(s) to find; a regular expression with `regex` */
    text: string
    regex?: boolean
    caseSensitive?: boolean
    /** Only whole words (default true): `error` not in `errorless` */
    wholeWord?: boolean
    /** Terminal color name (follows the color theme) or #rrggbb */
    color?: string
    background?: string
    bold?: boolean
    italic?: boolean
    underline?: boolean
}

export interface CompiledRule {
    regex: RegExp
    /** SGR sequence that turns the style on */
    style: string
}

export interface CompiledHighlights {
    rules: CompiledRule[]
    /** Rules that were left out, with why */
    problems: string[]
}

export const DEFAULT_HIGHLIGHT_RULES: HighlightRule[] = [
    { text: 'error|errors|failed|failure|fatal|critical|panic|denied|refused|exception', regex: true, color: 'red', bold: true },
    { text: 'warn|warning|warnings|deprecated', regex: true, color: 'yellow' },
]

const COLOR_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']

export const HIGHLIGHT_COLORS = [...COLOR_NAMES, ...COLOR_NAMES.map(c => `bright${c[0].toUpperCase()}${c.slice(1)}`)]

/** SGR parameters for a color, or undefined when it is not one */
function colorCode (color: string, background: boolean): string | undefined {
    const hex = /^#([0-9a-f]{6})$/i.exec(color.trim())
    if (hex) {
        const n = parseInt(hex[1], 16)
        return `${background ? 48 : 38};2;${n >> 16};${(n >> 8) & 255};${n & 255}`
    }
    const i = HIGHLIGHT_COLORS.findIndex(c => c.toLowerCase() === color.trim().toLowerCase())
    if (i < 0) {
        return undefined
    }
    const base = i < 8 ? (background ? 40 : 30) : (background ? 100 : 90)
    return String(base + (i % 8))
}

function escapeRegExp (s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Turns the setting into regular expressions and styles; bad rules are skipped and listed */
export function compileHighlights (value: unknown): CompiledHighlights {
    const rules: CompiledRule[] = []
    const problems: string[] = []
    if (!Array.isArray(value)) {
        return { rules, problems: value === undefined ? [] : [t('the rules are not a list')] }
    }
    value.forEach((raw, n) => {
        const r = raw as Partial<HighlightRule> | null
        if (!r || typeof r !== 'object' || typeof r.text !== 'string' || !r.text) {
            problems.push(t('rule {0}: no text', n + 1))
            return
        }
        const params: string[] = []
        for (const [on, code] of [[r.bold, '1'], [r.italic, '3'], [r.underline, '4']] as const) {
            if (on === true) {
                params.push(code)
            }
        }
        for (const [color, background] of [[r.color, false], [r.background, true]] as const) {
            if (color === undefined || color === '') {
                continue
            }
            const code = typeof color === 'string' ? colorCode(color, background) : undefined
            if (!code) {
                problems.push(t('rule {0}: unknown color {1}', n + 1, JSON.stringify(color)))
                return
            }
            params.push(code)
        }
        if (!params.length) {
            params.push('1')
        }
        const body = r.regex === true ? r.text : escapeRegExp(r.text)
        const source = r.wholeWord === false ? body : `(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`
        try {
            rules.push({ regex: new RegExp(source, r.caseSensitive === true ? 'gu' : 'giu'), style: `\x1b[${params.join(';')}m` })
        } catch (e) {
            problems.push(t('rule {0}: {1}', n + 1, (e as Error).message))
        }
    })
    return { rules, problems }
}

/** Colors the matches in plain text; earlier matches win, then earlier rules */
export function highlightText (text: string, rules: CompiledRule[]): string {
    const found: { start: number, end: number, style: string }[] = []
    for (const rule of rules) {
        rule.regex.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = rule.regex.exec(text)) !== null) {
            if (!m[0]) {
                rule.regex.lastIndex++
                continue
            }
            found.push({ start: m.index, end: m.index + m[0].length, style: rule.style })
        }
    }
    if (!found.length) {
        return text
    }
    found.sort((a, b) => a.start - b.start)
    let out = ''
    let at = 0
    for (const f of found) {
        if (f.start < at) {
            continue
        }
        out += text.slice(at, f.start) + f.style + text.slice(f.start, f.end) + '\x1b[0m'
        at = f.end
    }
    return out + text.slice(at)
}

const enum State { Ground, Esc, EscInter, Csi, Str, StrEsc }

const ESC = '\x1b'
const ALT_SCREEN_MODES = new Set(['47', '1047', '1049'])

/**
 * Follows one terminal's output stream (escape sequences, text attributes, alternate screen) and
 * colors the plain text in it. Feed every piece of output in order, also while highlighting is off,
 * so turning it on mid-session knows the state.
 */
export class OutputHighlighter {
    private state = State.Ground
    private csi = ''
    /** Non-default text attributes now on (SGR), by kind */
    private readonly styled = new Set<string>()
    private altScreen = false

    /** A full-screen program (vim, less, top) has the screen now (TERM-31: no gray text then) */
    get alternateScreen (): boolean {
        return this.altScreen
    }

    /** Where plain text goes during feed() */
    private plain?: (text: string) => void

    /**
     * The text to show; unchanged when `rules` is empty. `plain` gets the text without escape
     * sequences, except what is written on the alternate screen; a switch of screens comes as a
     * line break (output triggers, TERM-28).
     */
    feed (text: string, rules: CompiledRule[] | undefined, plain?: (text: string) => void): string {
        const on = !!rules?.length
        let out = ''
        let run = ''
        const flush = (): void => {
            if (run) {
                if (plain && !this.altScreen) {
                    plain(run)
                }
                out += on && !this.altScreen && !this.styled.size ? highlightText(run, rules!) : run
                run = ''
            }
        }
        this.plain = plain
        for (let i = 0; i < text.length; i++) {
            const c = text[i]
            switch (this.state) {
                case State.Ground:
                    if (c === ESC || c === '\x9b' || c === '\x9d' || c === '\x90' || c === '\x98' || c === '\x9e' || c === '\x9f') {
                        flush()
                        this.state = c === ESC ? State.Esc : c === '\x9b' ? State.Csi : State.Str
                        this.csi = ''
                        out += c
                    } else {
                        run += c
                    }
                    continue
                case State.Esc:
                    if (c === '[') {
                        this.state = State.Csi
                        this.csi = ''
                    } else if (c === ']' || c === 'P' || c === 'X' || c === '^' || c === '_') {
                        this.state = State.Str
                    } else if (c >= ' ' && c <= '/') {
                        this.state = State.EscInter
                    } else if (c === ESC) {
                        // stays: a new sequence starts
                    } else {
                        if (c === 'c') {
                            this.reset()
                        }
                        this.state = State.Ground
                    }
                    break
                case State.EscInter:
                    if (c === ESC) {
                        this.state = State.Esc
                    } else if (c < ' ' || c > '/') {
                        this.state = State.Ground
                    }
                    break
                case State.Csi:
                    if (c === ESC) {
                        this.state = State.Esc
                    } else if (c >= '@' && c <= '~') {
                        this.onCsi(this.csi, c)
                        this.state = State.Ground
                    } else if (c >= ' ' && c <= '?') {
                        this.csi += c
                    }
                    break
                case State.Str:
                    if (c === '\x07' || c === '\x9c') {
                        this.state = State.Ground
                    } else if (c === ESC) {
                        this.state = State.StrEsc
                    }
                    break
                case State.StrEsc:
                    if (c === '\\') {
                        this.state = State.Ground
                    } else if (c !== ESC) {
                        // ESC ended the string and started another sequence
                        this.state = State.Esc
                        i--
                        continue
                    }
                    break
            }
            out += c
        }
        flush()
        this.plain = undefined
        return out
    }

    private reset (): void {
        this.styled.clear()
        this.setAltScreen(false)
    }

    private setAltScreen (on: boolean): void {
        if (on !== this.altScreen) {
            this.altScreen = on
            this.plain?.('\n')
        }
    }

    private onCsi (params: string, final: string): void {
        if (final === 'm' && /^[\d;:]*$/.test(params)) {
            this.onSgr(params)
        } else if ((final === 'h' || final === 'l') && params.startsWith('?')) {
            if (params.slice(1).split(';').some(p => ALT_SCREEN_MODES.has(p))) {
                this.setAltScreen(final === 'h')
            }
        }
    }

    private onSgr (params: string): void {
        const list = params === '' ? ['0'] : params.split(';')
        for (let i = 0; i < list.length; i++) {
            const p = list[i]
            const n = Number(p.split(':')[0] || '0')
            if (n === 0) {
                this.styled.clear()
            } else if ((n >= 1 && n <= 9) || n === 21 || n === 51 || n === 52 || n === 53) {
                this.styled.add(n === 21 ? '4' : String(n))
            } else if (n === 22) {
                this.styled.delete('1')
                this.styled.delete('2')
            } else if (n === 23 || n === 25 || n === 27 || n === 28 || n === 29) {
                this.styled.delete(String(n - 20))
            } else if (n === 24) {
                this.styled.delete('4')
            } else if (n === 54) {
                this.styled.delete('51')
                this.styled.delete('52')
            } else if (n === 55) {
                this.styled.delete('53')
            } else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) {
                this.styled.add('fg')
            } else if (n === 39) {
                this.styled.delete('fg')
            } else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) {
                this.styled.add('bg')
            } else if (n === 49) {
                this.styled.delete('bg')
            } else if (n === 38 || n === 48 || n === 58) {
                if (n !== 58) {
                    this.styled.add(n === 38 ? 'fg' : 'bg')
                }
                if (!p.includes(':')) {
                    // 38;5;n or 38;2;r;g;b: skip the color's own parameters
                    i += list[i + 1] === '5' ? 2 : list[i + 1] === '2' ? 4 : 0
                }
            }
        }
    }
}
