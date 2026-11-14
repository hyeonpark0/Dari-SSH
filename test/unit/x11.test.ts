import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { defaultDisplay, MIT_COOKIE, parseDisplay, parseXauthList, X11SetupRewriter } from '../../src/ssh/x11'

function setup (cookie: Buffer, order: 'l' | 'B' = 'l', name = MIT_COOKIE, extra = Buffer.alloc(0)): Buffer {
    const n = Buffer.from(name, 'latin1')
    const head = Buffer.alloc(12)
    head.write(order, 0, 'latin1')
    const w = (at: number, v: number) => (order === 'B' ? head.writeUInt16BE(v, at) : head.writeUInt16LE(v, at))
    w(2, 11)
    w(6, n.length)
    w(8, cookie.length)
    const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)])
    return Buffer.concat([head, pad(n), pad(cookie), extra])
}

describe('X11 display (TERM-24)', () => {
    it('parses the usual DISPLAY forms', () => {
        assert.deepEqual(parseDisplay(':0', 'linux')!.target, { kind: 'unix', path: '/tmp/.X11-unix/X0' })
        assert.deepEqual(parseDisplay('unix:1.2', 'linux'), { text: 'unix:1.2', display: 1, screen: 2, target: { kind: 'unix', path: '/tmp/.X11-unix/X1' } })
        assert.deepEqual(parseDisplay('localhost:10.0', 'linux')!.target, { kind: 'tcp', host: 'localhost', port: 6010 })
        assert.deepEqual(parseDisplay('[::1]:0', 'darwin')!.target, { kind: 'tcp', host: '::1', port: 6000 })
        assert.deepEqual(parseDisplay(':0', 'win32')!.target, { kind: 'tcp', host: 'localhost', port: 6000 })
        const xquartz = '/private/tmp/com.apple.launchd.AbC/org.xquartz:0'
        assert.deepEqual(parseDisplay(xquartz, 'darwin')!.target, { kind: 'unix', path: xquartz })
        assert.equal(parseDisplay('nonsense', 'linux'), undefined)
        assert.equal(parseDisplay('host:99999', 'linux'), undefined)
    })

    it('defaults to $DISPLAY, or localhost:0.0 on Windows', () => {
        assert.equal(defaultDisplay({ DISPLAY: ':1' }, 'linux'), ':1')
        assert.equal(defaultDisplay({}, 'win32'), 'localhost:0.0')
        assert.equal(defaultDisplay({}, 'linux'), ':0')
    })

    it('reads the cookie from xauth list', () => {
        const out = 'myhost/unix:0  MIT-MAGIC-COOKIE-1  00112233445566778899aabbccddeeff\nother/unix:1  XDM-AUTHORIZATION-1  abcd\n'
        assert.equal(parseXauthList(out)!.toString('hex'), '00112233445566778899aabbccddeeff')
        assert.equal(parseXauthList('xauth: file not found\n'), undefined)
    })
})

describe('X11 setup cookie swap (TERM-24)', () => {
    const fake = Buffer.alloc(16, 1)
    const real = Buffer.alloc(16, 2)

    it('swaps the fake cookie for the real one and keeps the following bytes', () => {
        const r = new X11SetupRewriter(fake, real).feed(setup(fake, 'l', MIT_COOKIE, Buffer.from('MORE')))
        assert.equal(r.kind, 'ok')
        assert.deepEqual((r as { data: Buffer }).data, setup(real, 'l', MIT_COOKIE, Buffer.from('MORE')))
    })

    it('handles big-endian clients and packets split into small chunks', () => {
        const rw = new X11SetupRewriter(fake, real)
        const packet = setup(fake, 'B')
        let result
        for (const byte of packet) {
            result = rw.feed(Buffer.from([byte]))
            if (result.kind !== 'more') {
                break
            }
        }
        assert.equal(result!.kind, 'ok')
        assert.deepEqual((result as { data: Buffer }).data, setup(real, 'B'))
    })

    it('sends no auth when the real cookie is unknown (X servers with access control off)', () => {
        const r = new X11SetupRewriter(fake, undefined).feed(setup(fake))
        assert.equal(r.kind, 'ok')
        const data = (r as { data: Buffer }).data
        assert.equal(data.length, 12)
        assert.equal(data.readUInt16LE(6), 0)
        assert.equal(data.readUInt16LE(8), 0)
    })

    it('refuses clients without the session cookie', () => {
        assert.equal(new X11SetupRewriter(fake, real).feed(setup(Buffer.alloc(16, 9))).kind, 'reject')
        assert.equal(new X11SetupRewriter(fake, real).feed(setup(fake, 'l', 'XDM-AUTHORIZATION-1')).kind, 'reject')
        assert.equal(new X11SetupRewriter(fake, real).feed(Buffer.from('GET / HTTP/1.1\r\n')).kind, 'reject')
    })
})
