/**
 * Jump hosts, ProxyCommand and port forwarding against the in-process SSH server.
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { CancelledError } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi } from '../../src/ssh/connection'
import { ConnectionManager, ConnectionManagerDeps } from '../../src/ssh/connectionManager'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { resolveJumpChain } from '../../src/ssh/transport'
import { ForwardSpec } from '../../src/forward/spec'
import { BLACKHOLE_HOST, startTestServer, TestServer } from './testServer'

let server: TestServer
let tmp: string
let keyFile: string
let echo: net.Server
let echoPort: number

function makeUi (over: Partial<ConnectionUi> = {}): ConnectionUi & { errors: string[], proxyAsked: string[] } {
    const errors: string[] = []
    const proxyAsked: string[] = []
    return {
        askUsername: async () => undefined,
        askPassword: async () => ({ value: 'secret', remember: false }),
        askPassphrase: async () => undefined,
        askKeyboardInteractive: async () => undefined,
        confirmHostKey: async () => 'once',
        offerToSave: async () => false,
        confirmProxyCommand: async (_p, c) => {
            proxyAsked.push(c)
            return true
        },
        showError: m => {
            errors.push(m)
        },
        ...over,
        errors,
        proxyAsked,
    }
}

function profile (id: string, over: Partial<HostProfile> = {}): HostProfile {
    return {
        ...PROFILE_DEFAULTS,
        id,
        name: id,
        host: '127.0.0.1',
        port: server.port,
        user: 'pw',
        auth: 'password',
        privateKeys: [],
        readyTimeout: 5000,
        source: 'settings',
        unsupported: [],
        ...over,
    }
}

function manager (hosts: HostProfile[], ui = makeUi()): ConnectionManager {
    const deps: ConnectionManagerDeps = {
        ui,
        secrets: new MemorySecretStore(),
        knownHosts: new KnownHostsStore(path.join(tmp, `kh_${Math.random()}`)),
        verifyHostKeys: () => true,
        homedir: path.join(tmp, 'nohome'),
        env: {},
        platform: 'linux',
        agentPath: () => undefined,
        resolveJumpChain: p => resolveJumpChain(p, ref => hosts.find(h => h.id === ref || h.name === ref)),
    }
    return new ConnectionManager(deps, nullLogger)
}

/** Sends data through a TCP port and resolves with what comes back from the echo server. */
function roundTrip (port: number, data: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1')
        let got = ''
        s.on('data', d => {
            got += d.toString()
            if (got.length >= data.length) {
                s.end()
                resolve(got)
            }
        })
        s.on('error', reject)
        s.write(data)
    })
}

/** Minimal SOCKS5 client: no-auth greeting + CONNECT to 127.0.0.1:port, then echo round trip. */
function socksRoundTrip (proxyPort: number, targetPort: number, data: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const s = net.connect(proxyPort, '127.0.0.1')
        let stage = 0
        let got = ''
        s.on('data', d => {
            if (stage === 0) {
                assert.deepEqual([...d], [5, 0])
                const req = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 0])
                req.writeUInt16BE(targetPort, 8)
                s.write(req)
                stage = 1
            } else if (stage === 1) {
                if (d[1] !== 0) {
                    reject(new Error(`SOCKS reply ${d[1]}`))
                    return
                }
                stage = 2
                const rest = d.subarray(10)
                got += rest.toString()
                s.write(data)
            } else {
                got += d.toString()
                if (got.length >= data.length) {
                    s.end()
                    resolve(got)
                }
            }
        })
        s.on('error', reject)
        s.write(Buffer.from([5, 1, 0]))
    })
}

async function until (check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (check()) {
            return
        }
        await new Promise(r => setTimeout(r, 10))
    }
    throw new Error(`timed out: ${what}`)
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-feat-'))
    keyFile = path.join(tmp, 'id_jump')
    fs.writeFileSync(keyFile, server.clientKey.private)
    echo = net.createServer(s => s.pipe(s))
    await new Promise<void>(r => echo.listen(0, '127.0.0.1', r))
    echoPort = (echo.address() as net.AddressInfo).port
})

after(async () => {
    await new Promise<void>(r => echo.close(() => r()))
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    server.events.length = 0
})

describe('jump hosts (CONN-02/03)', () => {
    it('connects through a bastion and opens a shell', async () => {
        const bastion = profile('bastion', { user: 'key', auth: 'publicKey', privateKeys: [keyFile] })
        const target = profile('target', { jumpHosts: ['bastion'] })
        const m = manager([bastion, target])
        const conn = m.acquire(target)
        const messages: string[] = []
        conn.onMessage(msg => messages.push(msg))
        await conn.connect()
        assert.ok(server.events.includes('auth:key:publickey'), 'bastion authenticated')
        assert.ok(server.events.includes(`tcpip:127.0.0.1:${server.port}`), 'tunnel opened through the bastion')
        assert.ok(server.events.includes('auth:pw:password'), 'target authenticated through the tunnel')
        assert.ok(messages.some(x => x.includes('[bastion]')), 'bastion messages are relayed')
        assert.ok(messages.some(x => x.includes(`Connecting to 127.0.0.1:${server.port} through jump host bastion`)))

        const ch = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString()
        })
        ch.write('hello\r')
        await until(() => out.includes('echo:hello'), 'shell echo through the jump host')
        ch.close()

        const hop = m.connections().find(c => c.profile.id === 'bastion')!
        assert.equal(hop.state, 'connected')
        conn.unref()
        assert.equal(conn.state, 'disconnected')
        assert.equal(hop.state, 'disconnected', 'bastion closes with its last user')
    })

    it('two hosts behind the same bastion share one bastion connection', async () => {
        const bastion = profile('bastion', { user: 'key', auth: 'publicKey', privateKeys: [keyFile] })
        const a = profile('a', { jumpHosts: ['bastion'] })
        const b = profile('b', { jumpHosts: ['bastion'] })
        const m = manager([bastion, a, b])
        const ca = m.acquire(a)
        const cb = m.acquire(b)
        await Promise.all([ca.connect(), cb.connect()])
        assert.equal(server.events.filter(e => e === 'ready:key').length, 1, 'bastion logged in once')
        const hop = m.connections().find(c => c.profile.id === 'bastion')!
        ca.unref()
        assert.equal(hop.state, 'connected', 'still used by b')
        cb.unref()
        assert.equal(hop.state, 'disconnected')
    })

    it('gives up with guidance when the bastion never answers for the target', async () => {
        const bastion = profile('bastion', { user: 'key', auth: 'publicKey', privateKeys: [keyFile] })
        const target = profile('unreachable', { host: BLACKHOLE_HOST, jumpHosts: ['bastion'], readyTimeout: 400 })
        const m = manager([bastion, target])
        const conn = m.acquire(target)
        const started = Date.now()
        await assert.rejects(conn.connect(), (e: unknown) => {
            const msg = (e as Error).message
            assert.match(msg, /cannot connect to blackhole\.invalid:\d+/)
            assert.match(msg, /no response for/)
            assert.match(msg, /nc -vz/)
            return true
        })
        assert.ok(Date.now() - started < 3000, 'bounded by readyTimeout')
        assert.equal(m.connections().length, 0, 'target and bastion both released')
    })

    it('Ctrl+C (abort) cancels while waiting for the bastion tunnel', async () => {
        const bastion = profile('bastion', { user: 'key', auth: 'publicKey', privateKeys: [keyFile] })
        const target = profile('unreachable2', { host: BLACKHOLE_HOST, jumpHosts: ['bastion'], readyTimeout: 60000 })
        const conn = manager([bastion, target]).acquire(target)
        const abort = new AbortController()
        const pending = conn.connect(abort.signal)
        await until(() => server.events.some(e => e.startsWith(`tcpip:${BLACKHOLE_HOST}`)), 'tunnel requested')
        abort.abort()
        await assert.rejects(pending, (e: unknown) => e instanceof CancelledError)
    })

    it('logs bastion lines once (not again for each host behind it)', async () => {
        const lines: string[] = []
        const logger = { debug: () => undefined, info: (m: string) => lines.push(m), warn: () => undefined, error: () => undefined }
        const bastion = profile('bastion', { user: 'key', auth: 'publicKey', privateKeys: [keyFile] })
        const target = profile('t-log', { jumpHosts: ['bastion'] })
        const deps: ConnectionManagerDeps = {
            ui: makeUi(), secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh_log')),
            verifyHostKeys: () => true, homedir: tmp, env: {}, platform: 'linux', agentPath: () => undefined,
            resolveJumpChain: p => resolveJumpChain(p, ref => (ref === 'bastion' ? bastion : undefined)),
        }
        const conn = new ConnectionManager(deps, logger).acquire(target)
        const shown: string[] = []
        conn.onMessage(m => shown.push(m))
        await conn.connect()
        assert.equal(lines.filter(l => l.includes('Authenticated (key)')).length, 1, 'logged once')
        assert.ok(shown.some(m => m.includes('[bastion] Authenticated (key)')), 'still shown in the terminal')
        conn.unref()
    })

    it('fails clearly when the jump host is unknown', async () => {
        const m = manager([])
        assert.throws(() => m.acquire(profile('t', { jumpHosts: ['not a host!'] })), /not found/)
    })
})

describe('ProxyCommand (CONN-04)', () => {
    let script: string
    before(() => {
        script = path.join(tmp, 'proxy.js')
        fs.writeFileSync(script, "const s=require('net').connect(+process.argv[3],process.argv[2]);process.stdin.pipe(s);s.pipe(process.stdout);s.on('close',()=>process.exit(0))")
    })

    it('tunnels the connection through the command (after confirmation)', async () => {
        const ui = makeUi()
        const p = profile('proxied', { proxyCommand: `"${process.execPath}" "${script}" %h %p` })
        const m = manager([p], ui)
        const conn = m.acquire(p)
        await conn.connect()
        assert.equal(ui.proxyAsked.length, 1)
        assert.ok(ui.proxyAsked[0].endsWith(`127.0.0.1 ${server.port}`), ui.proxyAsked[0])
        const sftp = await conn.sftp()
        assert.ok(sftp)
        conn.unref()
    })

    it('does not run the command when the user declines', async () => {
        const ui = makeUi({ confirmProxyCommand: async () => false })
        const p = profile('proxied2', { proxyCommand: `"${process.execPath}" "${script}" %h %p` })
        const conn = manager([p], ui).acquire(p)
        await assert.rejects(conn.connect(), (e: unknown) => e instanceof CancelledError)
        assert.equal(server.events.length, 0)
    })

    it('refuses shell operators', async () => {
        const p = profile('proxied3', { proxyCommand: 'nc %h %p | tee log' })
        await assert.rejects(manager([p]).acquire(p).connect(), /shell operators/)
    })
})

describe('port forwarding (FWD-01…05)', () => {
    async function connected (forwards: ForwardSpec[] = [], ui = makeUi()) {
        const p = profile(`fw${Math.random()}`, { forwards })
        const conn = manager([p], ui).acquire(p)
        await conn.connect()
        return { conn, ui }
    }

    it('local forward relays through the server', async () => {
        const { conn } = await connected()
        const f = await conn.forwards.start({ type: 'local', bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: echoPort })
        assert.equal(f.state, 'active')
        assert.ok(f.actualPort)
        assert.equal(await roundTrip(f.actualPort!, 'ping-local'), 'ping-local')
        assert.ok(server.events.includes(`tcpip:127.0.0.1:${echoPort}`))
        await conn.forwards.stop(f.id)
        await assert.rejects(roundTrip(f.actualPort!, 'x'), 'port closed after stop')
        conn.unref()
    })

    it('remote forward: the server port reaches a service on this PC', async () => {
        const { conn } = await connected()
        const f = await conn.forwards.start({ type: 'remote', bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: echoPort })
        assert.ok(f.actualPort && f.actualPort > 0, 'server picked a port')
        assert.equal(await roundTrip(f.actualPort!, 'ping-remote'), 'ping-remote')
        await until(() => conn.forwards.list()[0]?.connections === 0, 'connection count back to 0')
        await conn.forwards.stop(f.id)
        await until(() => server.events.includes(`cancel-tcpip-forward:${f.actualPort}`), 'remote forward cancelled')
        conn.unref()
    })

    it('dynamic forward is a working SOCKS5 proxy', async () => {
        const { conn } = await connected()
        const f = await conn.forwards.start({ type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0, targetHost: '', targetPort: 0 })
        assert.equal(await socksRoundTrip(f.actualPort!, echoPort, 'ping-socks'), 'ping-socks')
        conn.unref()
    })

    it('starts the host\'s configured forwards on connect and reports failures without throwing', async () => {
        const busy = net.createServer()
        await new Promise<void>(r => busy.listen(0, '127.0.0.1', r))
        const busyPort = (busy.address() as net.AddressInfo).port
        const { conn, ui } = await connected([
            { type: 'local', bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: echoPort },
            { type: 'local', bindHost: '127.0.0.1', bindPort: busyPort, targetHost: '127.0.0.1', targetPort: echoPort },
        ])
        await until(() => ui.errors.length === 1, 'error for the busy port')
        assert.match(ui.errors[0], /already in use by another program/)
        const list = conn.forwards.list()
        assert.equal(list.length, 1)
        assert.equal(list[0].fromProfile, true)
        assert.equal(await roundTrip(list[0].actualPort!, 'auto'), 'auto')
        conn.unref()
        await new Promise<void>(r => busy.close(() => r()))
    })

    it('offers the next free port when a forward\'s port is taken (FWD-09)', async () => {
        const busy = net.createServer()
        await new Promise<void>(r => busy.listen(0, '127.0.0.1', r))
        const busyPort = (busy.address() as net.AddressInfo).port
        const asked: string[] = []
        const ui = makeUi({ confirmAlternativePort: async (_p, forward, port) => {
            asked.push(`${forward}→${port}`)
            return true
        } })
        const { conn } = await connected([
            { type: 'local', bindHost: '127.0.0.1', bindPort: busyPort, targetHost: '127.0.0.1', targetPort: echoPort },
        ], ui)
        await until(() => conn.forwards.list().some(f => f.state === 'active'), 'forward on another port')
        const f = conn.forwards.list()[0]
        assert.notEqual(f.actualPort, busyPort)
        assert.equal(asked.length, 1)
        assert.equal(ui.errors.length, 0)
        assert.equal(await roundTrip(f.actualPort!, 'moved'), 'moved')

        // Declining keeps the error
        const declined = makeUi({ confirmAlternativePort: async () => false })
        const other = await connected([], declined)
        await assert.rejects(other.conn.forwards.startWithFallback({ type: 'local', bindHost: '127.0.0.1', bindPort: busyPort, targetHost: '127.0.0.1', targetPort: echoPort }), /already in use/)
        other.conn.unref()
        conn.unref()
        await new Promise<void>(r => busy.close(() => r()))
    })

    it('closes local listeners when the connection ends', async () => {
        const { conn } = await connected()
        const f = await conn.forwards.start({ type: 'local', bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: echoPort })
        conn.unref()
        assert.equal(conn.forwards.list().length, 0)
        await assert.rejects(roundTrip(f.actualPort!, 'x'))
    })
})
