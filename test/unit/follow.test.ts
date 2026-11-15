import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { FollowFilter, followScript, parseFilter } from '../../src/terminal/follow'

const ON = '\x1b[30;43m'
const OFF = '\x1b[0m'

describe('follow a remote file', () => {
    it('tail -F with a -f fallback, path quoted', () => {
        assert.equal(followScript("/var/log/it's.log", 50), "tail -n 50 -F -- '/var/log/it'\\''s.log' 2>/dev/null || exec tail -n 50 -f -- '/var/log/it'\\''s.log'")
        assert.match(followScript('/a'), /^tail -n 200 /)
    })

    it('without a filter: everything at once, line ends as CRLF, partial lines right away', () => {
        const f = new FollowFilter()
        assert.equal(f.feed('one\ntwo\r\nthr'), 'one\r\ntwo\r\nthr')
        assert.equal(f.feed('ee\n'), 'ee\r\n')
        assert.equal(f.flush(), '')
    })

    it('with a filter: only matching whole lines, matches highlighted', () => {
        const f = new FollowFilter(parseFilter('error'))
        assert.equal(f.feed('ok 1\nERROR disk full\nok 2\nan err'), `${ON}ERROR${OFF} disk full\r\n`)
        assert.equal(f.feed('or again and Error\nok 3\n'), `an ${ON}error${OFF} again and ${ON}Error${OFF}\r\n`)
        assert.equal(f.feed('last error'), '')
        assert.equal(f.flush(), `last ${ON}error${OFF}`)
    })

    it('a filter can be changed or removed while following', () => {
        const f = new FollowFilter()
        f.setFilter(parseFilter('/5\\d{2}/'))
        assert.equal(f.feed('GET / 200\nGET /x 503\nGET /y 404\n'), `GET /x ${ON}503${OFF}\r\n`)
        f.setFilter(undefined)
        assert.equal(f.feed('a\n'), 'a\r\n')
    })

    it('text is literal, /…/ is a regular expression, empty is no filter', () => {
        assert.equal(parseFilter('  '), undefined)
        assert.ok(parseFilter('a.b')!.regex.test('xa.by'))
        assert.ok(!parseFilter('a.b')!.regex.test('axb'))
        assert.ok(parseFilter('/a.b/')!.regex.test('axb'))
        assert.throws(() => parseFilter('/(/'))
    })
})
