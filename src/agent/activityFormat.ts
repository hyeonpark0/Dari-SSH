/**
 * AI-09: how agent activity looks on screen: the full record in the "Dari Agent Activity" terminal
 * and the one-line note in the SSH terminal the user works in. No `vscode` import.
 *
 * Server output is shown, but never its escape sequences: a file or a command could otherwise
 * move the cursor, change the title, or write to the clipboard (OSC 52) of the user's terminal.
 */
import { t } from '../core/l10n'
import { stripAnsi } from '../terminal/suggest'
import { AgentActivity } from './contract'

/** Longest summary in the one-line note */
const NOTE_SUMMARY = 120

const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const CYAN = '\x1b[36m'
const RESET = '\x1b[0m'

/** Text from a server or an agent, safe to write to a terminal: no escapes or control characters */
export function screenSafe (text: string): string {
    // eslint-disable-next-line no-control-regex
    return stripAnsi(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

function oneLine (text: string, max: number): string {
    const flat = screenSafe(text).replace(/\s+/g, ' ').trim()
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function clock (time: number): string {
    const d = new Date(time)
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

function seconds (ms: number): string {
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

/** Lines of the text the agent got */
function lineCount (text: string): number {
    const body = text.replace(/\n+$/, '')
    return body ? body.split('\n').length : 0
}

function outcomeWord (outcome: 'ok' | 'denied' | 'error'): string {
    return outcome === 'ok' ? `${GREEN}✓ ${t('done')}${RESET}` : outcome === 'denied' ? `${RED}✗ ${t('denied')}${RESET}` : `${YELLOW}! ${t('error')}${RESET}`
}

/** The heading of a call in the activity terminal */
function heading (ev: AgentActivity, host: string | undefined): string {
    const where = host ? ` → ${host}` : ''
    return `${DIM}[${clock(ev.time)}]${RESET} ${CYAN}${oneLine(ev.client, 60)}${where}${RESET}  ${BOLD}${oneLine(ev.summary, 400)}${RESET}`
}

/**
 * What the activity terminal shows for an event, with \r\n line ends. `headed` says the call's
 * heading was already written (its begin); the end then adds only the output and the outcome.
 */
export function activityText (ev: AgentActivity, host: string | undefined, headed: boolean): string {
    const out: string[] = []
    if (ev.phase === 'begin') {
        out.push(heading(ev, host), `${DIM}  … ${t('running')}${RESET}`)
        return `${out.join('\r\n')}\r\n`
    }
    if (!headed) {
        out.push(heading(ev, host))
    }
    const text = screenSafe(ev.text).replace(/\n+$/, '')
    if (ev.outcome === 'ok' && ev.tool === 'read_file') {
        // The file went to the agent; the screen says how much, not what (it may be long or secret)
        out.push(`${DIM}  ${t('{0} lines ({1} characters) sent to the agent', lineCount(text), text.length)}${RESET}`)
    } else if (text) {
        out.push(...text.split('\n').map(l => `  ${l}`))
    }
    const note = ev.outcome !== 'ok' && ev.note ? `: ${oneLine(ev.note, 300)}` : ''
    out.push(`  ${outcomeWord(ev.outcome)}${note} ${DIM}(${seconds(ev.ms)})${RESET}`, '')
    return `${out.join('\r\n')}\r\n`
}

/** The one-line note in the user's SSH terminal for a finished call; `link` is the text that opens the activity terminal */
export function activityNote (ev: AgentActivity & { phase: 'end' }, link: string): string {
    const parts = [`[${t('agent')}] ${oneLine(ev.client, 40)}`, oneLine(ev.summary, NOTE_SUMMARY)]
    const mark = ev.outcome === 'ok' ? `✓ ${t('done')}` : ev.outcome === 'denied' ? `✗ ${t('denied')}` : `! ${t('error')}`
    parts.push(mark)
    const lines = lineCount(screenSafe(ev.text))
    if (ev.outcome === 'ok' && lines > 0) {
        parts.push(t('{0} lines of output', lines))
    }
    return `${parts.join(' · ')}  (${link})`
}
