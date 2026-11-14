/**
 * exec channel (used by server-side search and the read-only check) against the in-process SSH server.
 */
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { isCancelled } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { startTestServer, TEST_GID, TEST_UID, TestServer } from './testServer'

let server: TestServer
let tmp: string
let conn: SshConnection

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: 'secret', remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: () => undefined,
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-b4-'))
    const p: HostProfile = {
        ...PROFILE_DEFAULTS, id: 'b4', name: 'b4', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], readyTimeout: 3000, source: 'settings', unsupported: [],
    }
    conn = new SshConnection(p, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')), logger: nullLogger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: process.platform, agentPath: () => undefined,
    })
    await conn.connect()
})

after(async () => {
    conn.dispose()
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

describe('SshConnection.exec', () => {
    it('returns stdout and the exit code', async () => {
        const r = await conn.exec('test:echo hello 한글')
        assert.equal(r.stdout.toString('utf8'), 'hello 한글')
        assert.equal(r.code, 0)
        assert.equal(r.truncated, false)
    })

    it('answers id like a real server (used by the read-only check)', async () => {
        const r = await conn.exec('id -u; id -G')
        assert.equal(r.stdout.toString(), `${TEST_UID}\n${TEST_GID} 27\n`)
    })

    it('reports stderr and non-zero exit codes', async () => {
        const r = await conn.exec('test:stderr boom')
        assert.equal(r.code, 2)
        assert.equal(r.stderr, 'boom')
        assert.equal((await conn.exec('test:exit 3')).code, 3)
        assert.equal((await conn.exec('no-such-command')).code, 127)
    })

    it('cuts stdout at maxBytes', async () => {
        const r = await conn.exec('test:big 1000000', { maxBytes: 100000 })
        assert.equal(r.stdout.length, 100000)
        assert.equal(r.truncated, true)
        const full = await conn.exec('test:big 300000')
        assert.equal(full.stdout.length, 300000)
        assert.equal(full.truncated, false)
    })

    it('closes the channel when aborted', async () => {
        const abort = new AbortController()
        const pending = conn.exec('test:hang', { signal: abort.signal })
        await new Promise(r => setTimeout(r, 100))
        abort.abort()
        await assert.rejects(pending, e => isCancelled(e))
        for (let i = 0; i < 100 && !server.events.some(e => e.startsWith('exec:hang:')); i++) {
            await new Promise(r => setTimeout(r, 10))
        }
        assert.ok(server.events.some(e => e.startsWith('exec:hang:')))
        // the connection is still usable
        assert.equal((await conn.exec('test:echo ok')).stdout.toString(), 'ok')
    })

    it('rejects right away when the signal is already aborted', async () => {
        const abort = new AbortController()
        abort.abort()
        await assert.rejects(conn.exec('test:echo x', { signal: abort.signal }), e => isCancelled(e))
    })
})
