/**
 * Terminal output as plain text for log files: escape sequences (colors, cursor movement, titles)
 * removed, CRLF turned into LF, lone CRs (progress bars redrawing a line) dropped.
 * Sequences split between chunks are carried over. No `vscode` import (unit tested).
 */
/* eslint-disable no-control-regex -- matching terminal control characters is the point here */

/** CSI, OSC (BEL or ST terminated), other two-byte ESC sequences, then other C0 controls but \n and \t */
const SEQUENCES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\x1b[()#][0-9A-Za-z]/g
const CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g
/** An escape sequence that may continue in the next chunk */
const INCOMPLETE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|[P^_][^\x1b]*|[()#])?$/

export class TerminalLogCleaner {
    private carry = ''

    feed (chunk: string): string {
        let text = this.carry + chunk
        this.carry = ''
        const tail = INCOMPLETE.exec(text)
        if (tail) {
            this.carry = tail[0]
            text = text.slice(0, tail.index)
        }
        // A trailing CR may be the first half of CRLF
        if (text.endsWith('\r')) {
            this.carry = '\r' + this.carry
            text = text.slice(0, -1)
        }
        return text
            .replace(SEQUENCES, '')
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '')
            .replace(CONTROLS, '')
    }
}

function pad (n: number): string {
    return String(n).padStart(2, '0')
}

/** "web-1_2026-11-15_15-30-05.log": host name made safe for any file system */
export function logFileName (hostName: string, when: Date): string {
    const safe = hostName.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^\.+/, '').slice(0, 60) || 'ssh'
    const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}_${pad(when.getHours())}-${pad(when.getMinutes())}-${pad(when.getSeconds())}`
    return `${safe}_${stamp}.log`
}
