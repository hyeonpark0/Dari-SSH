import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { compilePrompt, estimateMs, PacedSender, PacedSendSettings, splitLines, stripEscapes, Timers } from '../../src/terminal/pacedSend'

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/** Timers that only run when the test moves the clock */
class FakeClock implements Timers {
    now = 0
    private seq = 0
    private queue: { id: number, at: number, fn: () => void }[] = []

    setTimeout (fn: () => void, ms: number): unknown {
        const id = ++this.seq
        this.queue.push({ id, at: this.now + ms, fn })
        return id
    }

    clearTimeout (handle: unknown): void {
        this.queue = this.queue.filter(q => q.id !== handle)
    }

    get pending (): number {
        return this.queue.length
    }

    async advance (ms: number): Promise<void> {
        const end = this.now + ms
        await flush()
        for (;;) {
            const next = this.queue.filter(q => q.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]
            if (!next) {
                break
            }
            this.queue = this.queue.filter(q => q !== next)
            this.now = next.at
            next.fn()
            await flush()
        }
        this.now = end
    }
}

function setup (lines: string[], settings: Partial<PacedSendSettings> = {}, open = true) {
    const clock = new FakeClock()
    const writes: string[] = []
    const target = { open, write: (d: string) => writes.push(`${clock.now}:${d}`), isOpen: () => target.open }
    const progress: string[] = []
    const sender = new PacedSender(lines, { lineDelayMs: 50, charDelayMs: 0, promptTimeoutMs: 1000, ...settings }, target, clock)
    sender.onProgress = (sent, total) => progress.push(`${sent}/${total}`)
    let result: Awaited<ReturnType<PacedSender['run']>> | undefined
    const done = sender.run().then(r => (result = r))
    return { clock, writes, target, progress, sender, done, get result () { return result } }
}

describe('paced send (TERM-29)', () => {
    it('splits text into lines ending in \\r, whatever the line endings', () => {
        assert.deepEqual(splitLines('a\nb\r\nc\rd\n'), ['a\r', 'b\r', 'c\r', 'd\r'])
        assert.deepEqual(splitLines('\n\nx'), ['\r', '\r', 'x'], 'blank lines are Enter; the last line without a break gets none')
        assert.deepEqual(splitLines('\uFEFFls -l\r\n'), ['ls -l\r'], 'byte order mark dropped')
        assert.deepEqual(splitLines('\tif x:\n\t\tpass\n'), ['\tif x:\r', '\t\tpass\r'], 'tabs are kept')
        assert.deepEqual(splitLines(''), [])
        assert.deepEqual(splitLines('\uFEFF'), [])
    })

    it('estimates the time and compiles the prompt setting', () => {
        assert.equal(estimateMs(['ab\r', 'c\r', 'd'], { lineDelayMs: 100, charDelayMs: 10 }), 2 * 100 + 3 * 10)
        assert.equal(estimateMs([], { lineDelayMs: 100, charDelayMs: 10 }), 0)
        assert.equal(compilePrompt(''), undefined)
        assert.equal(compilePrompt('  '), undefined)
        assert.equal(compilePrompt(undefined), undefined)
        assert.ok(compilePrompt('[$#>] $')?.test('root@box:~# '))
        assert.throws(() => compilePrompt('(['), SyntaxError)
        assert.equal(stripEscapes('\x1b[01;32muser@h\x1b[0m:\x1b]0;title\x07~$ \x1b(B'), 'user@h:~$ ')
    })

    it('writes one line, then waits the line delay before the next', async () => {
        const s = setup(['echo 1\r', 'echo 2\r', 'echo 3'])
        await s.clock.advance(0)
        assert.deepEqual(s.writes, ['0:echo 1\r'])
        await s.clock.advance(49)
        assert.equal(s.writes.length, 1)
        await s.clock.advance(1)
        await s.clock.advance(50)
        await s.done
        assert.deepEqual(s.writes, ['0:echo 1\r', '50:echo 2\r', '100:echo 3'])
        assert.deepEqual(s.progress, ['1/3', '2/3', '3/3'])
        assert.deepEqual(s.result, { status: 'done', sent: 3, total: 3 })
        assert.equal(s.clock.pending, 0, 'no pause after the last line')
    })

    it('types character by character with a character delay', async () => {
        const s = setup(['ab\r', '한\r'], { lineDelayMs: 100, charDelayMs: 10 })
        await s.clock.advance(1000)
        await s.done
        assert.deepEqual(s.writes, ['0:a', '10:b', '20:\r', '120:한', '130:\r'])
        assert.equal(s.result?.status, 'done')
    })

    it('waits for the prompt after each line, ignoring escape sequences in the output', async () => {
        const s = setup(['cat > f <<EOF\r', 'hello\r', 'EOF\r', 'partial'], { lineDelayMs: 0, prompt: /[$#>] $/ })
        await s.clock.advance(500)
        assert.equal(s.writes.length, 1, 'no prompt yet')
        s.sender.feedOutput('cat > f <<EOF\r\n')
        await s.clock.advance(0)
        assert.equal(s.writes.length, 1, 'the echo is not a prompt')
        s.sender.feedOutput('> ')
        await s.clock.advance(0)
        assert.equal(s.writes.length, 2)
        s.sender.feedOutput('hello\r\n\x1b[1m>\x1b[0m ')
        await s.clock.advance(0)
        assert.equal(s.writes.length, 3)
        // Output from before the line was written does not count
        s.sender.feedOutput('EOF\r\n\x1b[01;32muser@h\x1b[0m:~')
        await s.clock.advance(0)
        assert.equal(s.writes.length, 3)
        s.sender.feedOutput('$ ')
        await s.clock.advance(0)
        await s.done
        assert.deepEqual(s.writes.map(w => w.slice(w.indexOf(':') + 1)), ['cat > f <<EOF\r', 'hello\r', 'EOF\r', 'partial'])
        assert.deepEqual(s.result, { status: 'done', sent: 4, total: 4 }, 'no wait after a last line without Enter')
        assert.equal(s.clock.pending, 0)
    })

    it('stops when the prompt does not appear in time', async () => {
        const s = setup(['reboot\r', 'show version\r'], { prompt: /# $/, promptTimeoutMs: 1000 })
        await s.clock.advance(999)
        assert.equal(s.result, undefined)
        await s.clock.advance(1)
        await s.done
        assert.deepEqual(s.result, { status: 'timeout', sent: 1, total: 2 })
        assert.equal(s.writes.length, 1)
        assert.equal(s.clock.pending, 0)
    })

    it('cancel stops during the pause, the prompt wait and between characters', async () => {
        const pause = setup(['1\r', '2\r', '3\r'])
        await pause.clock.advance(60)
        pause.sender.cancel()
        await pause.done
        assert.deepEqual(pause.result, { status: 'cancelled', sent: 2, total: 3 })
        assert.equal(pause.clock.pending, 0, 'the pause timer is cleared')

        const waiting = setup(['1\r', '2\r'], { prompt: /\$ $/ })
        await waiting.clock.advance(10)
        waiting.sender.cancel()
        await waiting.done
        assert.deepEqual(waiting.result, { status: 'cancelled', sent: 1, total: 2 })
        assert.equal(waiting.clock.pending, 0, 'the prompt timer is cleared')

        const chars = setup(['abcdef\r'], { charDelayMs: 10 })
        await chars.clock.advance(25)
        chars.sender.cancel()
        chars.sender.cancel('closed')
        await chars.done
        assert.deepEqual(chars.writes, ['0:a', '10:b', '20:c'])
        assert.deepEqual(chars.result, { status: 'cancelled', sent: 0, total: 1 }, 'a half typed line does not count; the first reason wins')
    })

    it('stops when the terminal closes or disconnects', async () => {
        const s = setup(['1\r', '2\r', '3\r'])
        await s.clock.advance(0)
        s.target.open = false
        await s.clock.advance(200)
        await s.done
        assert.deepEqual(s.result, { status: 'closed', sent: 1, total: 3 })
        assert.equal(s.writes.length, 1)

        const before = setup(['1\r'], {}, false)
        await before.done
        assert.equal(before.writes.length, 0, 'nothing is written into a closed terminal')
        assert.deepEqual(before.result, { status: 'closed', sent: 0, total: 1 })

        const told = setup(['1\r', '2\r'], { prompt: /\$ $/ })
        await told.clock.advance(0)
        told.sender.cancel('closed')
        await told.done
        assert.deepEqual(told.result, { status: 'closed', sent: 1, total: 2 })
    })

    it('runs only once', async () => {
        const s = setup([])
        await s.done
        assert.deepEqual(s.result, { status: 'done', sent: 0, total: 0 })
        await assert.rejects(s.sender.run())
    })
})
