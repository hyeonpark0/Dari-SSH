/**
 * Output triggers in SSH terminals (TERM-28, like Xshell's Triggers): when the shell output matches a
 * rule from `dari.terminal.triggers`, show a notification or type text into that terminal.
 *
 * Matching runs on the output without escape sequences, line by line across chunks. The line being
 * written is matched too, so prompts without a line break (`Password:`, `[y/N]`) work; each rule
 * continues after its last match on the line, so the same text never fires twice. Nothing is matched
 * while a full-screen program (alternate screen: vim, less, top) runs. TriggerGuard keeps a `send`
 * that answers itself from looping: a cooldown per rule and a cap on sends per terminal.
 * No `vscode` import (unit tested).
 */
import { t } from '../core/l10n'
import { OutputHighlighter } from './highlight'

export type TriggerAction = 'notify' | 'send'

export interface TriggerRule {
    /** Text to find; a regular expression with `regex` */
    pattern: string
    regex?: boolean
    caseSensitive?: boolean
    action: TriggerAction
    /** send: what to type (`\r`, `\n`, `\t` escapes); notify: the message (default: the matched text) */
    text?: string
    /** send: press Enter after the text (default true, unless it already ends with a line break) */
    enter?: boolean
    /** Host names, host ids or addresses (`*` and `?` work); default: every host */
    hosts?: string[]
    /** Seconds before the rule fires again in the same terminal (default 1) */
    cooldownSeconds?: number
    enabled?: boolean
}

export interface CompiledTrigger {
    /** Position in the setting, from 1 */
    index: number
    /** Identifies the rule across reloads of the setting (index and pattern) */
    key: string
    pattern: string
    regex: RegExp
    action: TriggerAction
    /** send: the exact input; notify: the message, if the rule has one */
    text?: string
    hosts?: RegExp[]
    cooldownMs: number
}

export interface CompiledTriggers {
    rules: CompiledTrigger[]
    /** Rules that were left out, with why */
    problems: string[]
}

/** The host a terminal is connected to, as far as `hosts` is concerned */
export interface TriggerHost {
    id: string
    name: string
    host: string
}

export interface TriggerMatch {
    rule: CompiledTrigger
    /** The text that matched */
    text: string
}

export const DEFAULT_COOLDOWN_SECONDS = 1
/** At most this many sends per terminal in SEND_WINDOW_MS; one more means a loop */
export const SEND_LIMIT = 5
export const SEND_WINDOW_MS = 10_000
/** Longer lines keep only their end (a line without breaks, like a progress bar, must not grow forever) */
const MAX_LINE = 4096

function escapeRegExp (s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `\r`, `\n`, `\t`, `\e` and `\\` written as text (settings UI) become the characters */
export function unescapeTriggerText (s: string): string {
    return s.replace(/\\([rnte\\])/g, (_, c: string) => ({ r: '\r', n: '\n', t: '\t', e: '\x1b', '\\': '\\' })[c]!)
}

/** A host pattern with `*` and `?`, any case */
function hostGlob (glob: string): RegExp {
    return new RegExp(`^${glob.trim().split('').map(c => c === '*' ? '.*' : c === '?' ? '.' : escapeRegExp(c)).join('')}$`, 'i')
}

/** Turns the setting into rules; bad rules are skipped and listed, turned-off rules are skipped */
export function compileTriggers (value: unknown): CompiledTriggers {
    const rules: CompiledTrigger[] = []
    const problems: string[] = []
    if (!Array.isArray(value)) {
        return { rules, problems: value === undefined || value === null ? [] : [t('the rules are not a list')] }
    }
    value.forEach((raw, n) => {
        const index = n + 1
        const r = raw as Partial<TriggerRule> | null
        if (!r || typeof r !== 'object' || typeof r.pattern !== 'string' || !r.pattern) {
            problems.push(t('rule {0}: no pattern', index))
            return
        }
        if (r.enabled === false) {
            return
        }
        if (r.action !== 'notify' && r.action !== 'send') {
            problems.push(t('rule {0}: unknown action {1} (notify or send)', index, JSON.stringify(r.action)))
            return
        }
        if (r.text !== undefined && typeof r.text !== 'string') {
            problems.push(t('rule {0}: text is not a string', index))
            return
        }
        if (r.action === 'send' && !r.text && r.enter === false) {
            problems.push(t('rule {0}: nothing to send', index))
            return
        }
        let hosts: RegExp[] | undefined
        if (r.hosts !== undefined) {
            const list = typeof r.hosts === 'string' ? [r.hosts] : r.hosts
            if (!Array.isArray(list) || list.some(h => typeof h !== 'string' || !h.trim())) {
                problems.push(t('rule {0}: hosts must be a list of host names', index))
                return
            }
            hosts = list.map(hostGlob)
        }
        const cooldown = r.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS
        if (typeof cooldown !== 'number' || !Number.isFinite(cooldown) || cooldown < 0) {
            problems.push(t('rule {0}: cooldownSeconds must be 0 or more', index))
            return
        }
        let regex: RegExp
        try {
            regex = new RegExp(r.regex === true ? r.pattern : escapeRegExp(r.pattern), r.caseSensitive === true ? 'gu' : 'giu')
        } catch (e) {
            problems.push(t('rule {0}: {1}', index, (e as Error).message))
            return
        }
        let text = r.text === undefined ? undefined : unescapeTriggerText(r.text)
        if (r.action === 'send') {
            text = text ?? ''
            if (r.enter !== false && !/[\r\n]$/.test(text)) {
                text += '\r'
            }
        }
        rules.push({ index, key: `${index}:${r.pattern}`, pattern: r.pattern, regex, action: r.action, text: text || undefined, hosts, cooldownMs: cooldown * 1000 })
    })
    return { rules, problems }
}

/** The rule is for this host (no `hosts`: every host) */
export function triggerAppliesTo (rule: CompiledTrigger, host: TriggerHost): boolean {
    return !rule.hosts || rule.hosts.some(re => re.test(host.name) || re.test(host.id) || re.test(host.host))
}

/**
 * Follows one terminal's output and finds rule matches: feed every piece of output in order (also
 * while no rule applies, so the escape sequence and alternate screen state stay right).
 */
export class TriggerMatcher {
    private readonly parser = new OutputHighlighter()
    private line = ''
    /** Per rule key: where on the current line the next match may start */
    private readonly from = new Map<string, number>()

    feed (output: string, rules: readonly CompiledTrigger[]): TriggerMatch[] {
        const found: TriggerMatch[] = []
        let plain = ''
        this.parser.feed(output, undefined, s => { plain += s })
        let start = 0
        for (let i = 0; i <= plain.length; i++) {
            const c = plain[i]
            if (i < plain.length && c !== '\r' && c !== '\n') {
                continue
            }
            this.append(plain.slice(start, i))
            this.match(rules, found)
            if (i < plain.length) {
                this.line = ''
                this.from.clear()
            }
            start = i + 1
        }
        return found
    }

    /** Forgets the current line (a new shell) */
    reset (): void {
        this.line = ''
        this.from.clear()
    }

    private append (text: string): void {
        for (const c of text) {
            if (c === '\b') {
                this.line = this.line.slice(0, -1)
            } else if (c === '\t' || c >= ' ' && c !== '\x7f') {
                this.line += c
            }
        }
        for (const [key, at] of this.from) {
            this.from.set(key, Math.min(at, this.line.length))
        }
        if (this.line.length > MAX_LINE) {
            const cut = this.line.length - MAX_LINE
            this.line = this.line.slice(cut)
            for (const [key, at] of this.from) {
                this.from.set(key, Math.max(0, at - cut))
            }
        }
    }

    private match (rules: readonly CompiledTrigger[], found: TriggerMatch[]): void {
        for (const rule of rules) {
            const re = rule.regex
            re.lastIndex = this.from.get(rule.key) ?? 0
            let m: RegExpExecArray | null
            while ((m = re.exec(this.line)) !== null) {
                if (!m[0]) {
                    re.lastIndex++
                    continue
                }
                found.push({ rule, text: m[0] })
                this.from.set(rule.key, re.lastIndex)
            }
        }
    }
}

export type TriggerVerdict = 'fire' | 'cooldown' | 'limit'

/** Loop safety for one terminal: a cooldown per rule, and at most SEND_LIMIT sends in SEND_WINDOW_MS */
export class TriggerGuard {
    private readonly last = new Map<string, number>()
    private sends: number[] = []

    constructor (private readonly limit = SEND_LIMIT, private readonly windowMs = SEND_WINDOW_MS) { }

    /** Whether the rule may act now; 'fire' is counted */
    check (rule: CompiledTrigger, now: number): TriggerVerdict {
        const last = this.last.get(rule.key)
        if (last !== undefined && now - last < rule.cooldownMs) {
            return 'cooldown'
        }
        if (rule.action === 'send') {
            this.sends = this.sends.filter(at => now - at < this.windowMs)
            if (this.sends.length >= this.limit) {
                return 'limit'
            }
            this.sends.push(now)
        }
        this.last.set(rule.key, now)
        return 'fire'
    }

    reset (): void {
        this.last.clear()
        this.sends = []
    }
}
