import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import * as assert from 'node:assert/strict'
import { hasVisibleOutput, NotifyKind, TerminalActivityWatch } from '../../src/terminal/activity'

function watch (quietMs = 5000) {
    const fired: NotifyKind[] = []
    let quiet = quietMs
    const w = new TerminalActivityWatch(kind => fired.push(kind), { quietMs: () => quiet, graceMs: 1000 })
    return { w, fired, setQuiet: (ms: number) => { quiet = ms } }
}

describe('terminal notifications: visible output', () => {
    it('counts text, not escape sequences, bells or bare line breaks', () => {
        assert.equal(hasVisibleOutput('done\r\n'), true)
        assert.equal(hasVisibleOutput('\x1b[32m$\x1b[0m '), true)
        assert.equal(hasVisibleOutput('안녕'), true)
        for (const s of ['', '\r\n', '\x07', '\x1b[0m', '\x1b[?25l\x1b[2;5H', '\x1b]0;user@host: ~\x07', '\x1b]2;title\x1b\\',
            '\x1b]7;file://host/home', '\x1bP+q544e\x1b\\', '\x1b=\x1b>', '\x1b(B', ' \t ​']) {
            assert.equal(hasVisibleOutput(s), false, JSON.stringify(s))
        }
    })
})

describe('terminal notifications: watch', () => {
    beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 }))
    afterEach(() => mock.timers.reset())

    it('does nothing while no notification is on', () => {
        const { w, fired } = watch()
        w.setWatched(false)
        mock.timers.tick(2000)
        w.output('hello')
        mock.timers.tick(10000)
        assert.deepEqual(fired, [])
        assert.equal(w.active, false)
    })

    it('activity: fires once for output while not watched, and again only after the user looked', () => {
        const { w, fired } = watch()
        w.setEnabled('activity', true)
        w.output('typed while watching')
        assert.deepEqual(fired, [], 'watched: no notification')
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('line 1')
        w.output('line 2')
        assert.deepEqual(fired, ['activity'])
        mock.timers.tick(60000)
        w.output('line 3')
        assert.deepEqual(fired, ['activity'], 'one-shot until looked at')
        w.setWatched(true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('line 4')
        assert.deepEqual(fired, ['activity', 'activity'], 're-armed after looking')
    })

    it('ignores output right after the user stopped watching (focus-out redraws) and invisible output', () => {
        const { w, fired } = watch()
        w.setEnabled('activity', true)
        w.setWatched(false)
        mock.timers.tick(200)
        w.output('\x1b[?1049h\x1b[Hredraw of vim')
        assert.deepEqual(fired, [], 'within the grace period')
        mock.timers.tick(1000)
        w.output('\x1b]0;title\x07\r\n')
        assert.deepEqual(fired, [], 'nothing visible')
        w.output('real output')
        assert.deepEqual(fired, ['activity'])
    })

    it('a watch turned on while the terminal is not watched fires on the next output (no grace)', () => {
        const { w, fired } = watch()
        w.setWatched(false)
        mock.timers.tick(5000)
        w.setEnabled('activity', true)
        w.output('x')
        assert.deepEqual(fired, ['activity'])
    })

    it('quiet: fires when output stops for the delay, each new output restarts it', () => {
        const { w, fired } = watch(5000)
        w.setEnabled('quiet', true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('building 1')
        mock.timers.tick(4000)
        w.output('building 2')
        mock.timers.tick(4999)
        assert.deepEqual(fired, [])
        w.output('\x1b[0m') // invisible output does not keep it busy
        mock.timers.tick(1)
        assert.deepEqual(fired, ['quiet'])
        w.output('more')
        mock.timers.tick(10000)
        assert.deepEqual(fired, ['quiet'], 'one-shot until looked at')
        w.setWatched(true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('next command')
        mock.timers.tick(5000)
        assert.deepEqual(fired, ['quiet', 'quiet'])
    })

    it('quiet: nothing when the user looks at the terminal before it is quiet, or sees the output', () => {
        const { w, fired } = watch(5000)
        w.setEnabled('quiet', true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('working')
        mock.timers.tick(2000)
        w.setWatched(true)
        mock.timers.tick(10000)
        assert.deepEqual(fired, [], 'looked before it went quiet')
        w.output('seen output')
        mock.timers.tick(10000)
        assert.deepEqual(fired, [], 'output while watched')
        w.setWatched(false)
        mock.timers.tick(10000)
        assert.deepEqual(fired, [], 'leaving alone does not start it')
    })

    it('quiet: reads the delay each time, and turning it off cancels a pending notification', () => {
        const { w, fired, setQuiet } = watch(5000)
        w.setEnabled('quiet', true)
        w.setWatched(false)
        mock.timers.tick(1500)
        setQuiet(1000)
        w.output('a')
        mock.timers.tick(1000)
        assert.deepEqual(fired, ['quiet'])
        w.setWatched(true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('b')
        w.setEnabled('quiet', false)
        mock.timers.tick(5000)
        assert.deepEqual(fired, ['quiet'])
        assert.equal(w.isEnabled('quiet'), false)
    })

    it('both at once: activity right away, quiet after the delay', () => {
        const { w, fired } = watch(3000)
        w.setEnabled('activity', true)
        w.setEnabled('quiet', true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('start')
        assert.deepEqual(fired, ['activity'])
        mock.timers.tick(3000)
        assert.deepEqual(fired, ['activity', 'quiet'])
        w.setEnabled('activity', false)
        assert.equal(w.isEnabled('activity'), false)
        assert.equal(w.active, true)
    })

    it('a watch that starts unwatched has no grace period', () => {
        const fired: NotifyKind[] = []
        const w = new TerminalActivityWatch(kind => fired.push(kind), { quietMs: () => 1000, watched: false })
        w.setEnabled('activity', true)
        w.output('x')
        assert.deepEqual(fired, ['activity'])
    })

    it('dispose cancels the timer and turns everything off', () => {
        const { w, fired } = watch(3000)
        w.setEnabled('quiet', true)
        w.setWatched(false)
        mock.timers.tick(1500)
        w.output('x')
        w.dispose()
        mock.timers.tick(5000)
        assert.deepEqual(fired, [])
        assert.equal(w.active, false)
    })
})
