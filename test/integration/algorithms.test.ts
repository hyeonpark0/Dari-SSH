/**
 * CONN-09: the host's algorithm settings reach the handshake (in-process SSH server).
 */
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Logger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { AlgorithmSettings } from '../../src/ssh/algorithms'
import { startTestServer, TestServer } from './testServer'

let server: TestServer
let tmp: string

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

async function connect (algorithms: AlgorithmSettings): Promise<{ log: string[], messages: string[] }> {
    const log: string[] = []
    const logger: Logger = { debug: m => log.push(m), info: m => log.push(m), warn: m => log.push(m), error: m => log.push(m) }
    const p: HostProfile = {
        ...PROFILE_DEFAULTS, id: `alg-${Math.random()}`, name: 'alg', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], readyTimeout: 3000, source: 'settings', unsupported: [], algorithms,
    }
    const conn = new SshConnection(p, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')), logger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: process.platform,
    })
    const messages: string[] = []
    conn.onMessage(m => messages.push(m))
    try {
        await conn.connect()
    } finally {
        conn.dispose()
    }
    return { log, messages }
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-alg-'))
})

after(async () => {
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

describe('algorithm settings in the handshake', () => {
    it('uses the configured lists', async () => {
        const { log } = await connect({ kex: 'ecdh-sha2-nistp384', cipher: ['aes256-ctr'], hmac: 'hmac-sha2-512' })
        const line = log.find(l => l.startsWith('negotiated'))
        assert.ok(line, 'negotiation logged')
        assert.match(line!, /kex=ecdh-sha2-nistp384/)
        assert.match(line!, /cipher=aes256-ctr/)
        assert.match(line!, /mac=hmac-sha2-512/)
    })

    it('removes algorithms with -name', async () => {
        const { log } = await connect({ kex: '-curve25519-sha256,curve25519-sha256@libssh.org' })
        assert.doesNotMatch(log.find(l => l.startsWith('negotiated'))!, /kex=curve25519/)
    })

    it('warns about names it does not know and still connects', async () => {
        const { messages } = await connect({ cipher: '+arcfour256' })
        assert.ok(messages.some(m => m.includes('arcfour256')))
    })
})
