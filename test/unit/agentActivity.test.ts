import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { activityNote, activityText, screenSafe } from '../../src/agent/activityFormat'
import { AgentActivity } from '../../src/agent/contract'
import { noteSequence, ScreenTail } from '../../src/terminal/screenNote'
import { stripAnsi } from '../../src/terminal/suggest'

describe('agent notes in an SSH terminal (AI-09)', () => {
    it('keeps the line the shell is on, as written to the screen', () => {
        const tail = new ScreenTail()
        assert.equal(tail.line, '')
        tail.feed('Last login: today\r\n\x1b[32muser@web\x1b[0m:~$ ')
        assert.equal(tail.line, '\x1b[32muser@web\x1b[0m:~$ ')
        tail.feed('ls -')
        assert.equal(tail.line, '\x1b[32muser@web\x1b[0m:~$ ls -')
        tail.feed('l\r\n')
        assert.equal(tail.line, '')
    })

    it('forgets a line too long to draw again, until the next line break', () => {
        const tail = new ScreenTail()
        tail.feed('x'.repeat(5000))
        assert.equal(tail.line, undefined)
        tail.feed('more')
        assert.equal(tail.line, undefined)
        tail.feed('\n$ ')
        assert.equal(tail.line, '$ ')
    })

    it('writes the note in place of the current line and draws the line again below it', () => {
        assert.equal(noteSequence(['one', 'two'], '$ ls', 80), '\r\x1b[2K\x1b[2mone\x1b[0m\r\n\x1b[2mtwo\x1b[0m\r\n$ ls')
    })

    it('leaves a wrapped or redrawn line and writes the note and a copy below it', () => {
        const long = `$ ${'a'.repeat(90)}`
        assert.equal(noteSequence(['n'], long, 80), `\r\n\x1b[2mn\x1b[0m\r\n${long}`)
        assert.equal(noteSequence(['n'], '50%\r60%', 80), '\r\n\x1b[2mn\x1b[0m\r\n50%\r60%')
        // Hangul is two columns wide
        assert.ok(noteSequence(['n'], `$ ${'가'.repeat(40)}`, 80).startsWith('\r\n'))
    })

    it('without a known line: the note on a line of its own', () => {
        assert.equal(noteSequence(['n'], undefined, 80), '\r\n\x1b[2mn\x1b[0m\r\n')
    })
})

describe('agent activity on screen (AI-09)', () => {
    const end = (over: Partial<AgentActivity & { phase: 'end' }> = {}): AgentActivity & { phase: 'end' } => ({
        phase: 'end', id: 1, time: new Date(2026, 10, 28, 14, 2, 15).getTime(), client: 'claude-code', tool: 'run_command', hostId: 'web',
        summary: 'run "uptime"', outcome: 'ok', text: 'exit code: 0\n 14:02:15 up 3 days\n', ms: 820, ...over,
    })

    it('never writes escape sequences or control characters from a server', () => {
        assert.equal(screenSafe('a\x1b]52;c;ZXZpbA==\x07b\x1b[2Jc\x07d\r\ne\x9bf\tg'), 'abcd\nef\tg')
    })

    it('the activity terminal: heading, the output the agent got, the outcome', () => {
        const text = stripAnsi(activityText(end(), 'Web', false))
        assert.match(text, /^\[14:02:15\] claude-code → Web {2}run "uptime"\r\n/)
        assert.ok(text.includes('  exit code: 0\r\n   14:02:15 up 3 days\r\n'))
        assert.ok(text.includes('✓ done (820 ms)'))
    })

    it('an end after its begin adds only the output and the outcome', () => {
        const begin: AgentActivity = { phase: 'begin', id: 1, time: 0, client: 'claude-code', tool: 'run_command', hostId: 'web', summary: 'run "uptime"' }
        assert.ok(stripAnsi(activityText(begin, 'Web', false)).includes('run "uptime"\r\n  … running'))
        assert.ok(!stripAnsi(activityText(end(), 'Web', true)).includes('run "uptime"'))
    })

    it('a file read shows how much went to the agent, not what', () => {
        const text = stripAnsi(activityText(end({ tool: 'read_file', summary: 'read /srv/.env', text: 'API_KEY=secret\nB=2\n' }), 'Web', false))
        assert.ok(!text.includes('secret'))
        assert.ok(text.includes('2 lines (18 characters) sent to the agent'))
    })

    it('a denial and an error say why', () => {
        assert.ok(stripAnsi(activityText(end({ outcome: 'denied', note: 'The user denied it.', text: 'Refused: The user denied it.' }), 'Web', false)).includes('✗ denied: The user denied it.'))
        assert.ok(stripAnsi(activityText(end({ outcome: 'error', note: 'timed out', text: 'Error: timed out' }), 'Web', false)).includes('! error: timed out'))
    })

    it('the one-line note: client, summary, outcome, output lines and the link', () => {
        assert.equal(activityNote(end(), 'see Agent Activity'), '[agent] claude-code · run "uptime" · ✓ done · 2 lines of output  (see Agent Activity)')
        assert.equal(activityNote(end({ outcome: 'denied', text: 'Refused' }), 'L'), '[agent] claude-code · run "uptime" · ✗ denied  (L)')
        const long = activityNote(end({ summary: `run "${'x'.repeat(300)}\x1b[31m"` }), 'L')
        assert.ok(long.length < 200 && !long.includes('\x1b'))
    })
})
