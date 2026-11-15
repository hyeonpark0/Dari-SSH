/**
 * Host key manager "re-check": the probe reaches the in-process server (directly and through a jump
 * host), returns its key without logging in, and the catalog replaces a changed key.
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { ParsedKey, utils } from 'ssh2'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi } from '../../src/ssh/connection'
import { ConnectionManager } from '../../src/ssh/connectionManager'
import { describeHostKey } from '../../src/ssh/hostKey'
import { HostKeyCatalog } from '../../src/ssh/hostKeyCatalog'
import { formatKnownHostsLine, KnownHostsStore } from '../../src/ssh/knownHosts'
import { resolveJumpChain } from '../../src/ssh/transport'
import { keyPair, startTestServer, TestServer } from './testServer'

let server: TestServer
let tmp: string
let keyFile: string
const asked: string[] = []

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: 'secret', remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async (p, q) => {
        asked.push(`${p.id}:${q.status}`)
        return 'once'
    },
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: () => undefined,
}

function profile (id: string, over: Partial<HostProfile> = {}): HostProfile {
    return {
        ...PROFILE_DEFAULTS, id, name: id, host: '127.0.0.1', port: server.port, user: 'pw', auth: 'password',
        privateKeys: [], readyTimeout: 5000, source: 'settings', unsupported: [], ...over,
    }
}

function setup (hosts: HostProfile[]): { manager: ConnectionManager, store: KnownHostsStore } {
    const store = new KnownHostsStore(path.join(tmp, `kh_${Math.random()}`))
    const manager = new ConnectionManager({
        ui, secrets: new MemorySecretStore(), knownHosts: store, verifyHostKeys: () => true,
        homedir: path.join(tmp, 'nohome'), env: {}, platform: 'linux', agentPath: () => undefined,
        resolveJumpChain: p => resolveJumpChain(p, ref => hosts.find(h => h.id === ref)),
    }, nullLogger)
    return { manager, store }
}

function serverKey (): { type: string, base64: string, fingerprint: string } {
    return describeHostKey((utils.parseKey(server.hostKeyPublic) as ParsedKey).getPublicSSH())
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-hk-it-'))
    keyFile = path.join(tmp, 'id_hop')
    fs.writeFileSync(keyFile, server.clientKey.private)
})

after(async () => {
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    server.events.length = 0
    asked.length = 0
})

describe('host key re-check (probe)', () => {
    it('returns the server key without logging in or asking anything', async () => {
        const { manager } = setup([])
        const key = await manager.probeHostKey(profile('direct'), ['ssh-ed25519'])
        assert.deepEqual(key, serverKey())
        assert.ok(!server.events.some(e => e.startsWith('auth:')), `no authentication: ${server.events.join(', ')}`)
        assert.deepEqual(asked, [])
        assert.equal(manager.connections().length, 0)
    })

    it('goes through a jump host (verified as usual) and releases it', async () => {
        const hop = profile('hop', { user: 'key', auth: 'publicKey', privateKeys: [keyFile] })
        const target = profile('target', { jumpHosts: ['hop'] })
        const { manager } = setup([hop, target])
        const key = await manager.probeHostKey(target)
        assert.equal(key.fingerprint, serverKey().fingerprint)
        assert.ok(server.events.includes('auth:key:publickey'), 'the hop logged in')
        assert.ok(server.events.includes(`tcpip:127.0.0.1:${server.port}`), 'tunnel through the hop')
        assert.ok(!server.events.includes('auth:pw:password'), 'the target did not log in')
        assert.deepEqual(asked, ['hop:unknown'], 'only the hop\'s own key was asked about')
        assert.equal(manager.connections().filter(c => c.state !== 'disconnected').length, 0, 'hop released')
    })

    it('fails cleanly when nothing listens', async () => {
        const { manager } = setup([])
        const free = await new Promise<number>(resolve => {
            const s = net.createServer().listen(0, '127.0.0.1', () => {
                const port = (s.address() as net.AddressInfo).port
                s.close(() => resolve(port))
            })
        })
        await assert.rejects(manager.probeHostKey(profile('nobody', { port: free, readyTimeout: 2000 })), /ECONNREFUSED|closed/)
    })

    it('a changed key is reported, replaced, and then known; the connection accepts it', async () => {
        const target = profile('reinstalled')
        const { manager, store } = setup([target])
        const old = describeHostKey((utils.parseKey(keyPair().public) as ParsedKey).getPublicSSH())
        fs.writeFileSync(store.filePath, formatKnownHostsLine('127.0.0.1', server.port, old.type, old.base64) + '\n')
        const catalog = new HostKeyCatalog(store)

        // The normal connection refuses it
        const conn = manager.acquire(target)
        await assert.rejects(conn.connect(), /does not match/)
        conn.unref()
        assert.deepEqual(asked, ['reinstalled:changed'])

        const check = await catalog.compare(target.host, target.port, await manager.probeHostKey(target, ['ssh-ed25519']))
        assert.equal(check.status, 'changed')
        assert.equal(check.stored[0].fingerprint, old.fingerprint)
        assert.equal(check.current.fingerprint, serverKey().fingerprint)

        const r = await catalog.replace(target.host, target.port, check.current.type, check.current.base64)
        assert.equal(r.removed, 1)
        assert.equal(fs.readFileSync(`${store.filePath}.old`, 'utf8'), formatKnownHostsLine('127.0.0.1', server.port, old.type, old.base64) + '\n')

        asked.length = 0
        const again = manager.acquire(target)
        await again.connect()
        again.unref()
        assert.deepEqual(asked, [], 'no prompt: the replaced key is trusted')
    })
})
