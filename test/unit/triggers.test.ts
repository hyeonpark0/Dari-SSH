import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { compileTriggers, CompiledTrigger, SEND_LIMIT, triggerAppliesTo, TriggerGuard, TriggerMatcher, unescapeTriggerText } from '../../src/terminal/triggers'
import { OutputHighlighter } from '../../src/terminal/highlight'

function rules (value: unknown): CompiledTrigger[] {
    const compiled = compileTriggers(value)
    assert.deepEqual(compiled.problems, [])
    return compiled.rules
}

/** Matched texts, chunk by chunk */
function run (chunks: string[], list: CompiledTrigger[]): string[][] {
    const m = new TriggerMatcher()
    return chunks.map(c => m.feed(c, list).map(f => `${f.rule.index}:${f.text}`))
}

describe('output triggers (TERM-28)', () => {
    it('compiles rules: send text with escapes and Enter, notify message, hosts, cooldown', () => {
        const [send, raw, noEnter, notify] = rules([
            { pattern: '[y/N]', action: 'send', text: 'y' },
            { pattern: 'Continue\\?', regex: true, action: 'send', text: 'yes\\r' },
            { pattern: 'More', action: 'send', text: ' ', enter: false, hosts: ['web-*'], cooldownSeconds: 0 },
            { pattern: 'done', action: 'notify', text: 'Build finished', caseSensitive: true },
            { pattern: 'off', action: 'notify', enabled: false },
        ])
        assert.equal(send.text, 'y\r')
        assert.ok(send.regex.test('Overwrite? [y/N] '), 'plain text is not a regex')
        assert.equal(raw.text, 'yes\r', 'no second Enter after an escaped one')
        assert.equal(noEnter.text, ' ')
        assert.equal(noEnter.cooldownMs, 0)
        assert.equal(notify.text, 'Build finished')
        assert.equal(send.cooldownMs, 1000)
        assert.equal(compileTriggers([{ pattern: 'x', action: 'send' }]).rules[0].text, '\r', 'just Enter')
        assert.equal(unescapeTriggerText('a\\tb\\nc\\\\r\\e'), 'a\tb\nc\\r\x1b')
    })

    it('skips bad rules with a reason and keeps the good ones', () => {
        const compiled = compileTriggers([
            { pattern: 'ok', action: 'notify' },
            { action: 'notify' },
            { pattern: 'x', action: 'beep' },
            { pattern: '(', regex: true, action: 'notify' },
            { pattern: 'x', action: 'send', enter: false },
            { pattern: 'x', action: 'notify', hosts: [1] },
            { pattern: 'x', action: 'notify', cooldownSeconds: -1 },
            { pattern: 'x', action: 'notify', text: 3 },
        ])
        assert.equal(compiled.rules.length, 1)
        assert.equal(compiled.problems.length, 7)
        assert.match(compiled.problems[0], /^rule 2: no pattern/)
        assert.match(compiled.problems[1], /^rule 3: unknown action "beep"/)
        assert.match(compiled.problems[2], /^rule 4: /)
        assert.match(compiled.problems[3], /^rule 5: nothing to send/)
        assert.match(compiled.problems[4], /^rule 6: hosts/)
        assert.match(compiled.problems[5], /^rule 7: cooldownSeconds/)
        assert.match(compiled.problems[6], /^rule 8: text/)
        assert.deepEqual(compileTriggers(undefined), { rules: [], problems: [] })
        assert.equal(compileTriggers({}).problems.length, 1)
    })

    it('limits a rule to hosts by name, id or address, with * and ?', () => {
        const [rule] = rules([{ pattern: 'x', action: 'notify', hosts: ['web-*', 'db?.internal', 'id-42'] }])
        const host = (name: string, id = 'h', address = 'example.com') => ({ name, id, host: address })
        assert.ok(triggerAppliesTo(rule, host('WEB-1')))
        assert.ok(triggerAppliesTo(rule, host('x', 'h', 'db1.internal')))
        assert.ok(triggerAppliesTo(rule, host('x', 'id-42')))
        assert.ok(!triggerAppliesTo(rule, host('db12.internal')))
        assert.ok(!triggerAppliesTo(rule, host('my-web-1')))
        assert.ok(triggerAppliesTo(rules([{ pattern: 'x', action: 'notify' }])[0], host('any')))
    })

    it('matches a prompt without a line break, split over chunks and escape sequences', () => {
        const list = rules([{ pattern: 'Password:', action: 'notify' }, { pattern: '[y/N]', action: 'send', text: 'y' }])
        assert.deepEqual(run(['[sudo] Pass', 'word: '], list), [[], ['1:Password:']])
        assert.deepEqual(run(['Overwrite? \x1b[1m[y/', 'N]\x1b[0m '], list), [[], ['2:[y/N]']])
        assert.deepEqual(run(['Pass\x1b[0', 'mword:'], list), [[], ['1:Password:']])
    })

    it('never matches the same text twice, but again on a new line', () => {
        const list = rules([{ pattern: 'ready', action: 'notify' }])
        assert.deepEqual(run(['ready', ' and', ' ready\r\n', 'ready\r', 'still ready'], list),
            [['1:ready'], [], ['1:ready'], ['1:ready'], ['1:ready']])
        // The answer echoed after the prompt is on the same line: no second match
        const prompt = rules([{ pattern: '[y/N]', action: 'send', text: 'y' }])
        assert.deepEqual(run(['Delete? [y/N] ', 'y', '\r\n'], prompt), [['1:[y/N]'], [], []])
    })

    it('several matches in one line, and two rules on the same text', () => {
        const list = rules([{ pattern: 'err\\w*', regex: true, action: 'notify' }, { pattern: 'error', action: 'notify' }])
        assert.deepEqual(run(['error: errno 2\r\n'], list), [['1:error', '1:errno', '2:error']])
    })

    it('ignores the alternate screen (vim, less, top) and starts a new line after it', () => {
        const list = rules([{ pattern: 'Password:', action: 'notify' }])
        assert.deepEqual(run(['Pass', '\x1b[?1049hPassword: in vim', 'word:', '\x1b[?1049l', 'Password:'], list),
            [[], [], [], [], ['1:Password:']])
    })

    it('handles backspace and long lines', () => {
        const list = rules([{ pattern: 'abc', action: 'notify' }])
        assert.deepEqual(run(['abx\bc'], list), [['1:abc']])
        assert.deepEqual(run(['x'.repeat(10000), 'abc'], list), [[], ['1:abc']])
    })

    it('the guard: cooldown per rule, sends capped per terminal', () => {
        const [send, other, notify] = rules([
            { pattern: 'a', action: 'send', text: 'a' },
            { pattern: 'b', action: 'send', text: 'b', cooldownSeconds: 0 },
            { pattern: 'c', action: 'notify' },
        ])
        const guard = new TriggerGuard()
        assert.equal(guard.check(send, 0), 'fire')
        assert.equal(guard.check(send, 500), 'cooldown')
        assert.equal(guard.check(notify, 500), 'fire')
        assert.equal(guard.check(send, 1000), 'fire')
        let verdict = ''
        let n = 2
        for (let at = 1001; verdict !== 'limit'; at++) {
            verdict = guard.check(other, at)
            n += verdict === 'fire' ? 1 : 0
        }
        assert.equal(n, SEND_LIMIT)
        assert.equal(guard.check(notify, 2000), 'fire', 'notifications are not capped')
        assert.equal(guard.check(other, 20_000), 'fire', 'the window moves on')
    })

    it('the highlighter passes plain text outside the alternate screen (and output is unchanged)', () => {
        const h = new OutputHighlighter()
        let plain = ''
        const shown = ['a\x1b[31mb\x1b[0m', '\x1b[?1049hvim\x1b[?1049l', 'c'].map(c => h.feed(c, undefined, s => { plain += s })).join('')
        assert.equal(shown, 'a\x1b[31mb\x1b[0m\x1b[?1049hvim\x1b[?1049lc')
        assert.equal(plain, 'ab\n\nc')
    })
})
