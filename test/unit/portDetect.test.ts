import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { PortDetector } from '../../src/terminal/portDetect'

describe('port detection in terminal output', () => {
    it('finds local web addresses with their path, once per port', () => {
        const d = new PortDetector()
        assert.deepEqual(d.feed('  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n'), [{ port: 5173, path: '/', https: false }])
        assert.deepEqual(d.feed('Listening on http://0.0.0.0:8080/app?x=1.\r\n'), [{ port: 8080, path: '/app?x=1', https: false }])
        assert.deepEqual(d.feed('again http://localhost:5173/\r\n'), [], 'already offered')
        assert.deepEqual(d.feed('https://127.0.0.1:8443 and http://[::1]:9000'), [{ port: 8443, path: '', https: true }, { port: 9000, path: '', https: false }])
    })

    it('ignores other hosts, SSH and X11 ports, and finds addresses split across chunks', () => {
        const d = new PortDetector()
        assert.deepEqual(d.feed('see http://example.com:8080 and http://localhost:22 and localhost:3000 without scheme'), [])
        assert.deepEqual(d.feed('Server at http://local'), [])
        assert.deepEqual(d.feed('host:3001/ ready'), [{ port: 3001, path: '/', https: false }])
    })

    it('offers a port again after forget()', () => {
        const d = new PortDetector()
        d.feed('http://localhost:4000')
        d.forget(4000)
        assert.equal(d.feed('http://localhost:4000').length, 1)
    })
})
