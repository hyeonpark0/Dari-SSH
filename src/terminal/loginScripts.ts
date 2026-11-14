/**
 * Login scripts: "when the output shows X, type Y" (TERM-17).
 * Ported from Tabby (tabby-terminal/src/middleware/loginScriptProcessing.ts),
 * Copyright (c) 2017 Tabby Developers, MIT License — see THIRD_PARTY_NOTICES.md.
 *
 * Difference from Tabby: the expected text may span several output chunks
 * (Tabby matched each chunk separately).
 */

export interface LoginScript {
    /** Text (or regex) to wait for. Empty = send immediately after the shell opens. */
    expect: string
    send: string
    isRegex?: boolean
    /** If the next output doesn't match, skip this script instead of waiting */
    optional?: boolean
}

const ESCAPES: Record<string, string> = {
    a: '\x07', b: '\x08', e: '\x1b', f: '\x0c', n: '\x0a', r: '\x0d', t: '\x09', v: '\x0b',
}

/** `\n`, `\e`, `\x1b`, `A` … like Tabby */
export function unescapeScript (line: string): string {
    return line
        .replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/g, (_m, x?: string, u?: string) => String.fromCharCode(parseInt((x ?? u)!, 16)))
        .replace(/\\(.)/g, (_m, c: string) => ESCAPES[c] ?? c)
}

export function parseLoginScripts (raw: unknown): LoginScript[] {
    if (!Array.isArray(raw)) {
        return []
    }
    return raw
        .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null && typeof (s as { send?: unknown }).send === 'string')
        .map(s => ({
            expect: typeof s.expect === 'string' ? s.expect : '',
            send: s.send as string,
            isRegex: s.isRegex === true,
            optional: s.optional === true,
        }))
}

const MAX_BUFFER = 8192

export class LoginScriptRunner {
    private remaining: LoginScript[]
    private buffer = ''

    constructor (scripts: LoginScript[]) {
        this.remaining = scripts.map(s => ({
            ...s,
            expect: s.isRegex ? s.expect : unescapeScript(s.expect),
            send: unescapeScript(s.send),
        }))
    }

    get done (): boolean {
        return this.remaining.length === 0
    }

    /** Scripts without `expect` at the head of the list; call once the shell is open. */
    start (): string[] {
        const out: string[] = []
        while (this.remaining.length && !this.remaining[0].expect) {
            out.push(this.remaining.shift()!.send + '\n')
        }
        return out
    }

    /** Feed decoded terminal output; returns input to send to the shell. */
    feed (text: string): string[] {
        if (!this.remaining.length) {
            return []
        }
        this.buffer = (this.buffer + text).slice(-MAX_BUFFER)
        const out: string[] = []
        while (this.remaining.length) {
            const script = this.remaining[0]
            if (!script.expect) {
                out.push(this.remaining.shift()!.send + '\n')
                continue
            }
            let end: number
            if (script.isRegex) {
                try {
                    const m = new RegExp(script.expect).exec(this.buffer)
                    end = m ? m.index + m[0].length : -1
                } catch {
                    this.remaining.shift() // invalid regex: drop it rather than block the rest
                    continue
                }
            } else {
                const i = this.buffer.indexOf(script.expect)
                end = i >= 0 ? i + script.expect.length : -1
            }
            if (end >= 0) {
                out.push(script.send + '\n')
                this.remaining.shift()
                this.buffer = this.buffer.slice(end) // later scripts only see output after this match
                continue
            }
            if (script.optional) {
                this.remaining.shift()
                continue
            }
            break
        }
        return out
    }
}
