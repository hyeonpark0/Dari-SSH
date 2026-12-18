import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as https from 'https'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { AddressInfo } from 'net'
import { nullLogger } from '../../src/core/log'
import { HostProfile } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, HostKeyDecision, HostKeyQuestion, SecretAnswer } from '../../src/ssh/connection'
import { ConnectionManager } from '../../src/ssh/connectionManager'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { describeHostKey } from '../../src/ssh/hostKey'
import { GmtApiError, GmtClient } from '../../src/gmt/api'
import { GmtConnector, hostKeyFingerprints } from '../../src/gmt/connector'
import { GmtServer } from '../../src/gmt/model'
import { StateStore } from '../../src/gmt/servers'
import { makeCert } from './testCert'
import { ACCOUNT_ID, ASSET_ID, FakeGmt, GMT_PASSWORD, GMT_USER, startFakeGmt } from './gmtFake'

class MemoryState implements StateStore {
    readonly values = new Map<string, unknown>()
    get<T> (key: string, fallback: T): T {
        return (this.values.has(key) ? structuredClone(this.values.get(key)) : fallback) as T
    }

    async update (key: string, value: unknown): Promise<void> {
        this.values.set(key, structuredClone(value))
    }
}

class Ui implements ConnectionUi {
    calls: string[] = []
    passwords: (SecretAnswer | undefined)[] = []
    kiAnswers: (string[] | undefined)[] = []
    errors: string[] = []
    async askUsername (): Promise<string | undefined> {
        this.calls.push('username')
        return undefined
    }

    async askPassword (_p: HostProfile, user: string): Promise<SecretAnswer | undefined> {
        this.calls.push(`password:${user}`)
        return this.passwords.shift()
    }

    async askPassphrase (): Promise<SecretAnswer | undefined> {
        return undefined
    }

    async offerToSave (): Promise<boolean> {
        return false
    }

    async askKeyboardInteractive (_p: HostProfile, _n: string, _i: string, prompts: { prompt: string }[]): Promise<string[] | undefined> {
        this.calls.push(`ki:${prompts.map(p => p.prompt).join('|')}`)
        return this.kiAnswers.shift()
    }

    async confirmHostKey (_p: HostProfile, q: HostKeyQuestion): Promise<HostKeyDecision> {
        this.calls.push(`hostkey:${q.status}`)
        return 'once'
    }

    async confirmProxyCommand (): Promise<boolean> {
        return false
    }

    showError (message: string): void {
        this.errors.push(message)
    }

    async confirmForgetPassword (): Promise<boolean> {
        this.calls.push('forget')
        return false
    }
}

let gmt: FakeGmt
let tmp: string
const server = (): GmtServer => ({ id: 'srv1', label: 'fake', url: gmt.url })
const asset = { id: ASSET_ID, name: 'web01' }
const account = { id: ACCOUNT_ID, name: 'ops', username: 'ubuntu' }

function setup (state = new MemoryState(), lookup: (id: string) => GmtServer | undefined = id => (id === 'srv1' ? server() : undefined)) {
    const ui = new Ui()
    const connector = new GmtConnector({
        server: lookup,
        token: async () => gmt.apiToken,
        client: (s, token) => new GmtClient(s.url, token, { userAgent: 'dari-ssh/test', language: 'ko' }),
        state,
        logger: nullLogger,
    })
    const manager = new ConnectionManager({
        ui: connector.wrapUi(ui),
        secrets: connector.wrapSecrets(new MemorySecretStore()),
        knownHosts: new KnownHostsStore(path.join(tmp, `known_hosts_${Math.random()}`)),
        verifyHostKeys: () => true,
        homedir: path.join(tmp, 'home'),
        env: {},
        platform: 'linux',
        agentPath: () => undefined,
    }, nullLogger)
    return { ui, connector, manager, state }
}

before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-gmt-'))
    fs.mkdirSync(path.join(tmp, 'home'))
})

after(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
})

describe('connection UI wrapper', () => {
    it('passes isProxyCommandApproved through, only when the UI has it', () => {
        const { connector } = setup()
        assert.equal(connector.wrapUi(new Ui()).isProxyCommandApproved, undefined)
        const wrapped = connector.wrapUi(Object.assign(new Ui(), { isProxyCommandApproved: (c: string) => c === 'nc %h %p' }))
        assert.equal(wrapped.isProxyCommandApproved?.('nc %h %p'), true)
        assert.equal(wrapped.isProxyCommandApproved?.('other'), false)
    })
})

describe('GMTerminal self API client (DARI-01)', () => {
    beforeEach(async () => {
        gmt = await startFakeGmt()
    })

    it('reads who I am, my assets and the bastion with the token as a bearer', async () => {
        const c = new GmtClient(gmt.url, gmt.apiToken, { userAgent: 'dari-ssh/test', language: 'ko' })
        const me = await c.self()
        assert.equal(me.username, GMT_USER)
        assert.deepEqual(me.scopes, ['self.read', 'self.connect'])
        const assets = await c.assets()
        assert.deepEqual(assets.map(a => a.name), ['web01', 'db01', 'lab'])
        assert.deepEqual(assets[0].groups.map(p => p.map(s => s.name).join('/')), ['Prod/Web', 'Team A'])
        assert.equal((await c.asset(ASSET_ID)).accounts[0].username, 'ubuntu')
        assert.deepEqual(await c.connectInfo(), { host: '127.0.0.1', port: gmt.bastionPort, hostKeys: [gmt.bastionKey] })
        assert.ok(gmt.requests.every(r => r.auth === `Bearer ${gmt.apiToken}` && r.language === 'ko'))
        assert.ok(gmt.requests.every(r => !r.path.includes(gmt.apiToken)), 'the token never goes into a URL')
        await gmt.close()
    })

    it('issues a one-time connection token with only the fields GMTerminal accepts', async () => {
        const c = new GmtClient(gmt.url, gmt.apiToken)
        const issued = await c.issueConnectionToken({ assetId: ASSET_ID, accountId: ACCOUNT_ID })
        assert.match(issued.token, /^GMT-/)
        assert.equal(issued.selector, `${GMT_USER}#ops#${ASSET_ID}`)
        const post = gmt.requests.find(r => r.method === 'POST')
        assert.deepEqual(post?.body, { asset_id: ASSET_ID, account_id: ACCOUNT_ID, uses: 1, ttl_minutes: 1 })
        await gmt.close()
    })

    it('sorts failures into kinds the tree can explain, without repeating the token', async () => {
        const kind = async (p: Promise<unknown>) => {
            try {
                await p
                return 'ok'
            } catch (e) {
                assert.ok(e instanceof GmtApiError)
                assert.doesNotMatch(e.message, new RegExp(gmt.apiToken))
                return `${e.kind}:${e.code ?? ''}`
            }
        }
        assert.equal(await kind(new GmtClient(gmt.url, 'wrong').assets()), 'unauthorized:auth.token_invalid')
        gmt.fail['/api/v1/self/assets'] = { status: 401, code: 'auth.token_expired' }
        const expired = new GmtClient(gmt.url, gmt.apiToken).assets()
        await assert.rejects(expired, /expired/)
        gmt.fail['/api/v1/self/assets'] = { status: 503, code: 'terminal.unavailable' }
        assert.equal(await kind(new GmtClient(gmt.url, gmt.apiToken).assets()), 'server:terminal.unavailable')
        delete gmt.fail['/api/v1/self/assets']
        gmt.scopes = ['self.read']
        assert.equal(await kind(new GmtClient(gmt.url, gmt.apiToken).issueConnectionToken({ assetId: ASSET_ID, accountId: ACCOUNT_ID })), 'forbidden:auth.token_scope_missing')
        assert.equal(await kind(new GmtClient(gmt.url, gmt.apiToken).asset('nope')), 'notFound:asset.not_found')
        await gmt.close()
        assert.equal((await kind(new GmtClient(gmt.url, gmt.apiToken).assets())).split(':')[0], 'unreachable')
    })

    it('does not follow redirects (the token would go along) and refuses answers that are not JSON', async () => {
        await gmt.close()
        const seen: string[] = []
        const srv = (await import('http')).createServer((req, res) => {
            seen.push(`${req.url ?? ''} ${req.headers.authorization ?? ''}`)
            if (req.url?.startsWith('/redirect')) {
                res.writeHead(302, { Location: 'https://evil.example.com/collect' }).end()
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>login</html>')
            }
        })
        await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
        const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
        await assert.rejects(new GmtClient(`${base}/redirect`, 'tok').assets(), (e: GmtApiError) => e.kind === 'badResponse' && /evil\.example\.com/.test(e.message))
        await assert.rejects(new GmtClient(base, 'tok').assets(), (e: GmtApiError) => e.kind === 'badResponse' && /JSON/.test(e.message))
        assert.equal(seen.length, 2, 'only the two calls, no request to the redirect target')
        await new Promise<void>(r => srv.close(() => r()))
    })

    it('reports an untrusted certificate and a server that does not answer', async () => {
        await gmt.close()
        const cert = makeCert({ cn: 'localhost', altNames: ['localhost'], notAfter: Date.now() + 86400000 })
        const srv = https.createServer({ cert: cert.cert, key: cert.key }, (_req, res) => res.writeHead(200).end('{}'))
        await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
        const port = (srv.address() as AddressInfo).port
        await assert.rejects(new GmtClient(`https://localhost:${port}`, 'tok').assets(), (e: GmtApiError) => e.kind === 'tls')
        // With the CA trusted the same server works (the answer is just not an asset list)
        await assert.rejects(new GmtClient(`https://localhost:${port}`, 'tok', { ca: cert.cert }).assets(), (e: GmtApiError) => e.kind === 'badResponse')
        srv.closeAllConnections()
        await new Promise<void>(r => srv.close(() => r()))

        const held: net.Socket[] = []
        const silent = net.createServer(socket => held.push(socket))
        await new Promise<void>(r => silent.listen(0, '127.0.0.1', () => r()))
        const sp = (silent.address() as AddressInfo).port
        await assert.rejects(new GmtClient(`http://127.0.0.1:${sp}`, 'tok', { timeoutMs: 200 }).assets(), (e: GmtApiError) => e.kind === 'timeout')
        held.forEach(socket => socket.destroy())
        await new Promise<void>(r => silent.close(() => r()))
    })
})

describe('GMTerminal connections through the bastion (DARI-02)', () => {
    beforeEach(async () => {
        gmt = await startFakeGmt()
    })

    it('logs in with a fresh one-time token per login, the host key pinned by the API', async () => {
        const { ui, connector, manager } = setup()
        const profile = await connector.prepare(server(), asset, account)
        assert.equal(profile.user, `${GMT_USER}#ops#${ASSET_ID}`)
        assert.equal(profile.port, gmt.bastionPort)
        assert.equal(profile.auth, 'password')
        const conn = manager.acquire(profile)
        await conn.connect()
        assert.equal(conn.state, 'connected')
        assert.equal(gmt.issued.length, 1)
        assert.deepEqual(gmt.logins, [`${GMT_USER}#ops#${ASSET_ID}:password:ok`])
        assert.deepEqual(ui.calls, [], 'no password prompt and no host key question')
        const out = await conn.exec('hostname')
        assert.match(out.stdout.toString(), /exec:hostname/)
        conn.disconnect()
        conn.unref()

        // A reconnect gets its own token (the first one is used up)
        const again = manager.acquire(profile)
        await again.connect()
        assert.equal(gmt.issued.length, 2)
        assert.deepEqual(ui.calls, [])
        again.disconnect()
        again.unref()
        manager.dispose()
        await gmt.close()
    })

    it('rejects a bastion whose host key the API does not list', async () => {
        const { ui, connector, manager } = setup()
        gmt.hostKeys = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKl0UoYnTPyBE7kJ1N4d3hqv5MhDtqW0mJu6uoVZ1nV0']
        const profile = await connector.prepare(server(), asset, account)
        const conn = manager.acquire(profile)
        await assert.rejects(conn.connect(), /host key/i)
        assert.ok(!ui.calls.some(c => c.startsWith('hostkey')), 'the user is not asked to trust it')
        assert.match(ui.errors.join('\n'), /not one the GMTerminal server lists/)
        assert.deepEqual(gmt.logins, [], 'no secret was sent')
        conn.unref()
        manager.dispose()
        await gmt.close()
    })

    it('without self.connect, GMTerminal asks for the login (keyboard-interactive) and no token is minted', async () => {
        gmt.scopes = ['self.read']
        const { ui, connector, manager } = setup()
        const profile = await connector.prepare(server(), asset, account)
        assert.equal(profile.auth, 'auto')
        ui.kiAnswers.push([GMT_PASSWORD])
        const conn = manager.acquire(profile)
        await conn.connect()
        assert.equal(conn.state, 'connected')
        assert.deepEqual(gmt.issued, [])
        assert.ok(ui.calls.includes('ki:Password: '))
        assert.ok(!gmt.requests.some(r => r.method === 'POST'))
        conn.disconnect()
        conn.unref()
        manager.dispose()
        await gmt.close()
    })

    it('falls back to the password prompt when no token can be had, and never asks to forget it', async () => {
        const { ui, connector, manager } = setup()
        const profile = await connector.prepare(server(), asset, account)
        gmt.fail['/api/v1/self/connection-tokens'] = { status: 409, code: 'connection_token.too_many' }
        ui.passwords.push({ value: GMT_PASSWORD, remember: false })
        const conn = manager.acquire(profile)
        await conn.connect()
        assert.equal(conn.state, 'connected')
        assert.deepEqual(ui.calls, [`password:${profile.user!}`])
        conn.disconnect()
        conn.unref()
        manager.dispose()
        await gmt.close()
    })

    it('makes the host from the server it was given, even when a lookup misses it for a moment', async () => {
        const { connector } = setup(new MemoryState(), () => undefined)
        const profile = await connector.prepare(server(), asset, account)
        assert.equal(profile.user, `${GMT_USER}#ops#${ASSET_ID}`)
        assert.equal(profile.port, gmt.bastionPort)
        await gmt.close()
    })

    it('remembers targets without secrets, so their hosts come back after a reload', async () => {
        const { connector, state } = setup()
        const profile = await connector.prepare(server(), asset, account)
        assert.doesNotMatch(JSON.stringify([...state.values]), new RegExp(`${gmt.apiToken}|GMT-`))
        const reloaded = setup(state).connector
        assert.deepEqual(reloaded.restoredProfiles().map(p => [p.id, p.user, p.port]), [[profile.id, profile.user, profile.port]])
        assert.ok(reloaded.target(profile.id))
        assert.deepEqual(await reloaded.forgetServer('srv1'), [profile.id])
        assert.deepEqual(setup(state).connector.restoredProfiles(), [])
        await gmt.close()
    })
})

describe('GMTerminal bastion host keys (DARI-02)', () => {
    it('fingerprints OpenSSH key lines the way the connection reports them', () => {
        const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)])
        const line = `ssh-ed25519 ${blob.toString('base64')}`
        assert.deepEqual(hostKeyFingerprints([line, `${line} comment`, 'ssh-rsa !!!', '', `ssh-rsa ${blob.toString('base64')}`]), [
            { type: 'ssh-ed25519', fingerprint: describeHostKey(blob).fingerprint },
            { type: 'ssh-ed25519', fingerprint: describeHostKey(blob).fingerprint },
        ])
    })
})
