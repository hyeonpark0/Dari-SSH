import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { logFileName, TerminalLogCleaner } from '../../src/terminal/terminalLog'

describe('terminal log cleaning', () => {
    it('removes colors, titles and cursor codes, keeps text and line breaks', () => {
        const c = new TerminalLogCleaner()
        assert.equal(c.feed('\x1b]0;user@host: ~\x07\x1b[01;32muser@host\x1b[00m:\x1b[01;34m~\x1b[00m$ ls\r\n'), 'user@host:~$ ls\n')
        assert.equal(c.feed('a\tb\x1b[K\r\n'), 'a\tb\n')
    })

    it('handles sequences and CRLF split between chunks', () => {
        const c = new TerminalLogCleaner()
        assert.equal(c.feed('hello\x1b[3'), 'hello')
        assert.equal(c.feed('1mred\x1b[0m\r'), 'red')
        assert.equal(c.feed('\nnext'), '\nnext')
    })

    it('drops progress bar redraws (lone CR) and bells', () => {
        assert.equal(new TerminalLogCleaner().feed('10%\r50%\r100%\x07\r\n'), '10%50%100%\n')
    })

    it('names log files after the host and time', () => {
        assert.equal(logFileName('web/1: prod', new Date(2026, 10, 15, 9, 5, 7)), 'web_1_prod_2026-11-15_09-05-07.log')
        assert.equal(logFileName('...', new Date(2026, 0, 1, 0, 0, 0)), 'ssh_2026-01-01_00-00-00.log')
    })
})
