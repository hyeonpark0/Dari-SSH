/**
 * Watches terminal output for OSC sequences (TERM-14, TERM-16):
 *   OSC 7 ; file://host/path      — current directory (bash/zsh/fish "cwd reporting")
 *   OSC 1337 ; CurrentDir=/path   — iTerm2 style current directory
 *   OSC 0 / OSC 2 ; title         — window title
 * Like Tabby's OSCProcessor, but on decoded text and tolerant of sequences split across chunks.
 * The output itself is passed through unchanged.
 */
import { hasControlChars } from '../core/util'

export interface OscEvents {
    cwd?: string
    title?: string
}

const MAX_PENDING = 4096
// ESC ] <payload> terminated by BEL or ESC \
// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/g

/** SEC-16: a cwd with control characters is ignored (it may be typed into a shell later) */
function cwdEvent (cwd: string): OscEvents {
    return hasControlChars(cwd) ? {} : { cwd }
}

export function parseOscPayload (payload: string): OscEvents {
    const sep = payload.indexOf(';')
    if (sep < 0) {
        return {}
    }
    const code = payload.slice(0, sep)
    const value = payload.slice(sep + 1)
    if (code === '7') {
        const m = /^file:\/\/[^/]*(\/.*)$/.exec(value)
        if (m) {
            try {
                return cwdEvent(decodeURIComponent(m[1]))
            } catch {
                return cwdEvent(m[1])
            }
        }
        return {}
    }
    if (code === '1337' && value.startsWith('CurrentDir=')) {
        return cwdEvent(value.slice('CurrentDir='.length))
    }
    if (code === '0' || code === '2') {
        return { title: value }
    }
    return {}
}

export class OscScanner {
    private pending = ''

    /** Returns the latest cwd/title found in this chunk (plus any sequence completed from the previous one). */
    feed (text: string): OscEvents {
        const data = this.pending + text
        this.pending = ''
        const events: OscEvents = {}
        let lastEnd = 0
        OSC_RE.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = OSC_RE.exec(data))) {
            Object.assign(events, parseOscPayload(m[1]))
            lastEnd = m.index + m[0].length
        }
        // Keep an unterminated OSC start for the next chunk
        const start = data.lastIndexOf('\x1b]')
        if (start >= lastEnd && start >= 0) {
            const tail = data.slice(start)
            if (tail.length <= MAX_PENDING) {
                this.pending = tail
            }
        } else if (data.endsWith('\x1b')) {
            this.pending = '\x1b'
        }
        return events
    }
}
