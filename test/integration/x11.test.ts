/**
 * X11 forwarding end to end (TERM-24): in-process SSH server ↔ SshConnection ↔ a fake X server on
 * TCP 6000+N. The fake X server must receive the real cookie, never the fake one the server saw.
 */
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { startTestServer, TestServer } from './testServer'

const REAL_COOKIE = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')

let server: TestServer
let tmp: string
let xServer: net.Server
let xDisplay = 0
const xReceived: Buffer[] = []
const errors: string[] = []

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: 'secret', remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: m => errors.push(m),
}

function connection (user: string, display: () => string): { conn: SshConnection, messages: string[] } {
    const p: HostProfile = {
        ...PROFILE_DEFAULTS, id: `x11-${Math.random()}`, name: 'x11', host: '127.0.0.1', port: server.port, user,
        auth: 'password', privateKeys: [], readyTimeout: 3000, source: 'settings', unsupported: [], x11: true,
    }
    const conn = new SshConnection(p, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')), logger: nullLogger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: process.platform,
        x11Display: display, x11Cookie: async () => REAL_COOKIE,
    })
    const messages: string[] = []
    conn.onMessage(m => messages.push(m))
    return { conn, messages }
}

async function until (check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 300 && !check(); i++) {
        await new Promise(r => setTimeout(r, 10))
    }
    if (!check()) {
        throw new Error(`timed out: ${what}`)
    }
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-x11-'))
    xServer = net.createServer(sock => sock.on('data', d => {
        xReceived.push(d)
        sock.write('X-OK')
    }))
    for (let n = 50; n < 100; n++) {
        const ok = await new Promise<boolean>(resolve => {
            xServer.once('error', () => resolve(false))
            xServer.listen(6000 + n, '127.0.0.1', () => resolve(true))
        })
        if (ok) {
            xDisplay = n
            break
        }
    }
    assert.ok(xDisplay, 'a free port for the fake X server')
})

after(async () => {
    await new Promise<void>(r => xServer.close(() => r()))
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

describe('X11 forwarding', () => {
    it('requests X11 and relays remote X clients with the real cookie', async () => {
        const { conn, messages } = connection('pw', () => `127.0.0.1:${xDisplay}.0`)
        await conn.connect()
        const shell = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        shell.resume()
        assert.ok(server.events.includes('x11-req:MIT-MAGIC-COOKIE-1:0'))
        assert.ok(messages.some(m => m.includes(`127.0.0.1:${xDisplay}.0`)))

        shell.write('xclient\r')
        await until(() => server.events.includes('x11:reply:X-OK'), 'X server reply back on the server')
        const got = Buffer.concat(xReceived)
        assert.ok(got.includes(REAL_COOKIE), 'the X server sees the real cookie')
        assert.ok(got.toString('latin1').endsWith('REQUEST'), 'bytes after the setup packet are relayed')

        // A client with another cookie is refused before anything reaches the X server
        xReceived.length = 0
        shell.write('xclient-bad\r')
        await until(() => server.events.filter(e => e === 'x11:closed').length >= 1, 'bad client closed')
        await new Promise(r => setTimeout(r, 100))
        assert.equal(Buffer.concat(xReceived).length, 0)
        conn.dispose()
    })

    it('opens the shell without X11 when the server refuses it', async () => {
        const { conn, messages } = connection('nox11', () => `127.0.0.1:${xDisplay}`)
        await conn.connect()
        const shell = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        shell.resume()
        assert.ok(shell)
        assert.ok(messages.some(m => m.includes('refused X11 forwarding')))
        conn.dispose()
    })

    it('reports a missing X server once', async () => {
        errors.length = 0
        const { conn } = connection('pw', () => '127.0.0.1:49')   // TCP 6049: nothing listens there
        await conn.connect()
        const shell = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        shell.resume()
        shell.write('xclient\r')
        await until(() => errors.length === 1, 'error shown')
        assert.match(errors[0], /cannot connect to the X server at 127\.0\.0\.1:49/)
        shell.write('xclient\r')
        await new Promise(r => setTimeout(r, 300))
        assert.equal(errors.length, 1, 'not repeated')
        conn.dispose()
    })
})
