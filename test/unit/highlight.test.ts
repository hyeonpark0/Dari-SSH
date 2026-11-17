import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { compileHighlights, DEFAULT_HIGHLIGHT_RULES, highlightText, OutputHighlighter } from '../../src/terminal/highlight'

const RED = '\x1b[1;31m'
const YELLOW = '\x1b[33m'
const OFF = '\x1b[0m'
const defaults = compileHighlights(DEFAULT_HIGHLIGHT_RULES).rules

function show (chunks: string[], rules = defaults): string {
    const h = new OutputHighlighter()
    return chunks.map(c => h.feed(c, rules)).join('')
}

describe('keyword highlighting (TERM-27)', () => {
    it('colors whole words by the default rules, any case', () => {
        assert.equal(compileHighlights(DEFAULT_HIGHLIGHT_RULES).problems.length, 0)
        assert.equal(highlightText('Build FAILED: 2 errors, 1 warning\r\n', defaults),
            `Build ${RED}FAILED${OFF}: 2 ${RED}errors${OFF}, 1 ${YELLOW}warning${OFF}\r\n`)
        assert.equal(highlightText('errorless terror error_code error.log', defaults), `errorless terror error_code ${RED}error${OFF}.log`)
    })

    it('whole words also for Korean, and plain text is not a regex', () => {
        const { rules } = compileHighlights([{ text: '오류', color: 'magenta' }, { text: 'a.b', color: '#ff8000', underline: true }])
        assert.equal(highlightText('오류 발생, 오류가 아님', rules), '\x1b[35m오류\x1b[0m 발생, 오류가 아님')
        assert.equal(highlightText('a.b axb', rules), '\x1b[4;38;2;255;128;0ma.b\x1b[0m axb')
        const anywhere = compileHighlights([{ text: '오류', wholeWord: false, background: 'brightRed' }]).rules
        assert.equal(highlightText('오류가', anywhere), '\x1b[101m오류\x1b[0m가')
    })

    it('earlier matches win, then earlier rules; empty matches are skipped', () => {
        const { rules } = compileHighlights([
            { text: 'disk full', color: 'red' },
            { text: 'full', color: 'green' },
            { text: 'x*', regex: true, wholeWord: false },
            { text: 'Disk', caseSensitive: true, color: 'blue' },
        ])
        assert.equal(highlightText('disk full, tank full, Disk', rules), '\x1b[31mdisk full\x1b[0m, tank \x1b[32mfull\x1b[0m, \x1b[34mDisk\x1b[0m')
        assert.equal(highlightText('xx', rules), '\x1b[1mxx\x1b[0m', 'no style given: bold')
    })

    it('reports rules it cannot use and keeps the others', () => {
        const r = compileHighlights([{ text: 'ok', color: 'green' }, { text: '' }, { text: 'a', color: 'pink' }, { text: '(', regex: true }, 'x', { text: 'b', background: '#12345' }])
        assert.equal(r.rules.length, 1)
        assert.equal(r.problems.length, 5)
        assert.match(r.problems[0], /rule 2: no text/)
        assert.match(r.problems[1], /rule 3: unknown color "pink"/)
        assert.match(r.problems[2], /rule 4: .*(unterminated|Unterminated|group)/)
        assert.deepEqual(compileHighlights(undefined), { rules: [], problems: [] })
        assert.equal(compileHighlights({}).problems.length, 1)
    })

    it('leaves the escape sequences as they are and text the program colors alone', () => {
        assert.equal(show(['\x1b[31merror\x1b[0m error']), `\x1b[31merror\x1b[0m ${RED}error${OFF}`)
        assert.equal(show(['\x1b[1mfatal: \x1b[22mfatal']), `\x1b[1mfatal: \x1b[22m${RED}fatal${OFF}`)
        assert.equal(show(['\x1b[38;5;196merror\x1b[39m error']), `\x1b[38;5;196merror\x1b[39m ${RED}error${OFF}`)
        assert.equal(show(['\x1b[1;38;2;1;2;3merror\x1b[22;39m error']), `\x1b[1;38;2;1;2;3merror\x1b[22;39m ${RED}error${OFF}`)
        assert.equal(show(['\x1b[48:5:1merror\x1b[49m error']), `\x1b[48:5:1merror\x1b[49m ${RED}error${OFF}`)
        assert.equal(show(['\x1b[7merror\x1b[m error']), `\x1b[7merror\x1b[m ${RED}error${OFF}`)
        // a title, a hyperlink and a cursor move: nothing inside is colored
        assert.equal(show(['\x1b]0;error in title\x07error']), `\x1b]0;error in title\x07${RED}error${OFF}`)
        assert.equal(show(['\x1b]8;;http://x/error\x1b\\link\x1b]8;;\x1b\\ error']), `\x1b]8;;http://x/error\x1b\\link\x1b]8;;\x1b\\ ${RED}error${OFF}`)
        assert.equal(show(['err\x1b[Kor error\x1b(B']), `err\x1b[Kor ${RED}error${OFF}\x1b(B`)
    })

    it('follows sequences split across chunks', () => {
        assert.equal(show(['\x1b[3', '1merror', '\x1b[0', 'm error']), `\x1b[31merror\x1b[0m ${RED}error${OFF}`)
        assert.equal(show(['\x1b]0;err', 'or\x07error']), `\x1b]0;error\x07${RED}error${OFF}`)
        assert.equal(show(['\x1b]0;x\x1b', '\\error']), `\x1b]0;x\x1b\\${RED}error${OFF}`)
        // ESC ending a string starts the next sequence
        assert.equal(show(['\x1bPq#0\x1b[31merror']), '\x1bPq#0\x1b[31merror')
    })

    it('does nothing while a full-screen program runs, and after a reset', () => {
        assert.equal(show(['\x1b[?1049h\x1b[Herror in vim', '\x1b[?1049l error']), `\x1b[?1049h\x1b[Herror in vim\x1b[?1049l ${RED}error${OFF}`)
        assert.equal(show(['\x1b[?1h\x1b[?47h', 'error\x1b[?47l', 'error']), `\x1b[?1h\x1b[?47herror\x1b[?47l${RED}error${OFF}`)
        assert.equal(show(['\x1b[31m\x1b[?1049h', '\x1bc', 'error']), `\x1b[31m\x1b[?1049h\x1bc${RED}error${OFF}`)
    })

    it('keeps the state while off, and shows the output as it is', () => {
        const h = new OutputHighlighter()
        assert.equal(h.feed('\x1b[32merror', undefined), '\x1b[32merror')
        assert.equal(h.feed(' error', defaults), ' error', 'still green: the program colors it')
        assert.equal(h.feed('\x1b[0m error', []), '\x1b[0m error')
        assert.equal(h.feed(' error', defaults), ` ${RED}error${OFF}`)
    })
})

describe('keyword highlighting settings (TERM-27)', () => {
    it('package.json has the same default rules as the code', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pkg = require('../../../package.json') as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } }
        assert.deepEqual(pkg.contributes.configuration.properties['dari.terminal.highlight.rules'].default, DEFAULT_HIGHLIGHT_RULES)
    })
})
