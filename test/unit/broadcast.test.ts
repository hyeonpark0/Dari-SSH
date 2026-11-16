import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { asTypedInput, BroadcastEvent, BroadcastGroup, BroadcastMember, isTerminalReport, shouldMirror } from '../../src/terminal/broadcast'

class Fake implements BroadcastMember {
    received: string[] = []
    constructor (readonly name: string, public isOpen = true) { }
    mirrorInput (data: string): void {
        this.received.push(data)
    }
}

function group () {
    const g = new BroadcastGroup<Fake>()
    const events: string[] = []
    g.onEvent((e: BroadcastEvent<Fake>) => {
        events.push(e.kind === 'left' ? `left:${e.member.name}:${e.reason}` : e.kind === 'stopped' ? `stopped:${e.reason}:${e.members.map(m => m.name)}` : `started:${e.members.map(m => m.name)}`)
    })
    return { g, events }
}

describe('broadcast input: group membership', () => {
    it('starts with the connected terminals only, and needs at least two of them', () => {
        const { g, events } = group()
        const a = new Fake('a')
        const b = new Fake('b')
        const off = new Fake('off', false)
        assert.deepEqual(g.start([a, off]), [], 'one connected terminal is not enough')
        assert.equal(g.active, false)
        assert.deepEqual(g.start([a, b, off, a]).map(m => m.name), ['a', 'b'])
        assert.equal(g.active, true)
        assert.equal(g.has(off), false)
        assert.deepEqual(events, ['started:a,b'])
    })

    it('a new group replaces the running one', () => {
        const { g, events } = group()
        const [a, b, c] = [new Fake('a'), new Fake('b'), new Fake('c')]
        g.start([a, b])
        g.start([b, c])
        assert.deepEqual(g.list().map(m => m.name), ['b', 'c'])
        assert.deepEqual(events, ['started:a,b', 'stopped:replaced:a,b', 'started:b,c'])
    })

    it('a closed or disconnected terminal leaves; with one left the group stops', () => {
        const { g, events } = group()
        const [a, b, c] = [new Fake('a'), new Fake('b'), new Fake('c')]
        g.start([a, b, c])
        g.leave(c, 'closed')
        assert.equal(g.active, true)
        g.leave(c, 'closed') // twice: no-op
        g.leave(b, 'disconnected')
        assert.equal(g.active, false)
        assert.equal(g.size, 0)
        assert.deepEqual(events, ['started:a,b,c', 'left:c:closed', 'left:b:disconnected', 'stopped:tooFew:a'])
    })

    it('stop by the user, and stopping an idle group does nothing', () => {
        const { g, events } = group()
        g.stop()
        g.start([new Fake('a'), new Fake('b')])
        g.stop('user')
        assert.deepEqual(events, ['started:a,b', 'stopped:user:a,b'])
    })

    it('listeners can be removed', () => {
        const g = new BroadcastGroup<Fake>()
        let n = 0
        const sub = g.onEvent(() => n++)
        g.start([new Fake('a'), new Fake('b')])
        sub.dispose()
        g.stop()
        assert.equal(n, 1)
    })
})

describe('broadcast input: mirroring', () => {
    it('input in one member is typed into all the others, not back into itself', () => {
        const { g } = group()
        const [a, b, c] = [new Fake('a'), new Fake('b'), new Fake('c')]
        g.start([a, b, c])
        assert.deepEqual(g.input(b, 'ls -la\r').map(m => m.name), ['a', 'c'])
        assert.deepEqual([a.received, b.received, c.received], [['ls -la\r'], [], ['ls -la\r']])
        g.input(a, '\x03')
        assert.deepEqual(c.received, ['ls -la\r', '\x03'], 'Ctrl+C too')
    })

    it('a terminal outside the group, or after stopping, mirrors nothing', () => {
        const { g } = group()
        const [a, b, outside] = [new Fake('a'), new Fake('b'), new Fake('x')]
        g.start([a, b])
        assert.deepEqual(g.input(outside, 'x'), [])
        g.stop()
        assert.deepEqual(g.input(a, 'y'), [])
        assert.deepEqual(b.received, [])
    })

    it('never types into a terminal that is no longer connected: it leaves instead', () => {
        const { g, events } = group()
        const [a, b, c] = [new Fake('a'), new Fake('b'), new Fake('c')]
        g.start([a, b, c])
        c.isOpen = false
        assert.deepEqual(g.input(a, 'pwd\r').map(m => m.name), ['b'])
        assert.deepEqual(c.received, [])
        assert.ok(events.includes('left:c:disconnected'))
        b.isOpen = false
        assert.deepEqual(g.input(a, 'id\r'), [], 'the last other one went away: group stopped')
        assert.deepEqual(b.received, ['pwd\r'])
        assert.equal(g.active, false)
    })

    it('pastes (bracketed or not) and key sequences are mirrored unchanged', () => {
        for (const data of ['\x1b[200~echo a\recho b\x1b[201~', 'multi\rline\r', '\x1b[A', '\x1b[1;5C', '\x1bOP', '\x1b[15~', '\x1b', '\t', '\x7f', '한글', '\x04']) {
            assert.equal(shouldMirror(data), true, JSON.stringify(data))
        }
        assert.equal(shouldMirror(''), false)
    })

    it('replies of the terminal emulator to one shell are not mirrored', () => {
        for (const data of [
            '\x1b[12;40R', // cursor position
            '\x1b[0n',
            '\x1b[?1;2c', '\x1b[>0;276;0c',
            '\x1b[?2004;1$y',
            '\x1b[8;24;80t',
            '\x1b[?1u',
            '\x1b[I', '\x1b[O',
            '\x1b]11;rgb:1e1e/1e1e/1e1e\x07', '\x1b]10;rgb:cccc/cccc/cccc\x1b\\',
            '\x1bP1$r0m\x1b\\',
            '\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[M !!',
            '\x1b[I\x1b[12;40R', // several at once
        ]) {
            assert.equal(isTerminalReport(data), true, JSON.stringify(data))
            assert.equal(shouldMirror(data), false, JSON.stringify(data))
        }
        const { g } = group()
        const [a, b] = [new Fake('a'), new Fake('b')]
        g.start([a, b])
        assert.deepEqual(g.input(a, '\x1b[5;1R'), [])
        assert.deepEqual(b.received, [])
    })

    it('a report mixed with typed text is mirrored as a whole (typed text is never altered)', () => {
        assert.equal(shouldMirror('a\x1b[I'), true)
        assert.equal(shouldMirror('\x1b[12;40Rls'), true)
    })
})

describe('broadcast input: the extension\'s own input', () => {
    it('asTypedInput gives what Terminal.sendText would type', () => {
        assert.equal(asTypedInput('echo a', true), 'echo a\r')
        assert.equal(asTypedInput('echo a', false), 'echo a')
        assert.equal(asTypedInput('a\nb\r\nc\n', true), 'a\rb\rc\r')
        assert.equal(asTypedInput('a\n', false), 'a\r')
    })
})
