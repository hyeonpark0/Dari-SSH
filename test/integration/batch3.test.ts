/**
 * SOCKS5 / HTTP proxies and agent forwarding against the in-process SSH server.
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as http from 'http'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { handleSocks5Connection } from '../../src/forward/socks'
import { startTestServer, TestServer } from './testServer'

let server: TestServer
let tmp: string
let socks: net.Server
let socksPort: number
let httpProxy: http.Server
let httpPort: number
const proxyLog: string[] = []
let agentPath: string
let agentServer: net.Server
const agentLog: string[] = []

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

function connection (over: Partial<HostProfile>, agent?: string): { conn: SshConnection, messages: string[] } {
    const p: HostProfile = {
        ...PROFILE_DEFAULTS, id: `b3-${Math.random()}`, name: 'b3', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], readyTimeout: 3000, source: 'settings', unsupported: [], ...over,
    }
    const conn = new SshConnection(p, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')), logger: nullLogger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: process.platform, agentPath: () => agent,
    })
    const messages: string[] = []
    conn.onMessage(m => messages.push(m))
    return { conn, messages }
}

async function until (check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 300; i++) {
        if (check()) {
            return
        }
        await new Promise(r => setTimeout(r, 10))
    }
    throw new Error(`timed out: ${what}`)
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-b3-'))

    socks = net.createServer(sock => handleSocks5Connection(sock, (host, port) => new Promise((resolve, reject) => {
        proxyLog.push(`socks:${host}:${port}`)
        const s = net.connect(port, host === 'sshserver.internal' ? '127.0.0.1' : host)
        s.once('connect', () => resolve(s))
        s.once('error', reject)
    }), () => undefined))
    await new Promise<void>(r => socks.listen(0, '127.0.0.1', r))
    socksPort = (socks.address() as net.AddressInfo).port

    httpProxy = http.createServer((_req, res) => res.writeHead(405).end())
    httpProxy.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
        proxyLog.push(`http:${req.url}`)
        if (req.url?.startsWith('forbidden')) {
            client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
            return
        }
        const [host, port] = (req.url ?? '').split(':')
        const upstream = net.connect(+port, host, () => {
            client.write('HTTP/1.1 200 Connection established\r\n\r\n')
            upstream.write(head)
            upstream.pipe(client)
            client.pipe(upstream)
        })
        upstream.on('error', () => client.destroy())
    })
    await new Promise<void>(r => httpProxy.listen(0, '127.0.0.1', r))
    httpPort = (httpProxy.address() as net.AddressInfo).port

    // A fake SSH agent: answers PONG to anything (only the forwarding plumbing is under test)
    agentPath = process.platform === 'win32' ? `\\\\.\\pipe\\dari-test-agent-${process.pid}` : path.join(tmp, 'agent.sock')
    agentServer = net.createServer(s => s.on('data', d => {
        agentLog.push(d.toString())
        s.write('PONG')
    }))
    await new Promise<void>(r => agentServer.listen(agentPath, r))
})

after(async () => {
    await new Promise<void>(r => agentServer.close(() => r()))
    await new Promise<void>(r => socks.close(() => r()))
    await new Promise<void>(r => httpProxy.close(() => r()))
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    server.events.length = 0
    proxyLog.length = 0
    agentLog.length = 0
})

describe('proxy connections (CONN-05/06)', () => {
    it('connects through a SOCKS5 proxy (host name resolved by the proxy)', async () => {
        const { conn, messages } = connection({ host: 'sshserver.internal', proxy: { type: 'socks5', host: '127.0.0.1', port: socksPort } })
        await conn.connect()
        assert.deepEqual(proxyLog, [`socks:sshserver.internal:${server.port}`])
        assert.ok(messages.some(m => m.includes(`Through SOCKS5 proxy 127.0.0.1:${socksPort}`)))
        const ch = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString()
        })
        ch.write('via-socks\r')
        await until(() => out.includes('echo:via-socks'), 'shell through SOCKS5')
        conn.disconnect()
    })

    it('connects through an HTTP CONNECT proxy', async () => {
        const { conn } = connection({ proxy: { type: 'http', host: '127.0.0.1', port: httpPort } })
        await conn.connect()
        assert.deepEqual(proxyLog, [`http:127.0.0.1:${server.port}`])
        assert.ok(await conn.sftp())
        conn.disconnect()
    })

    it('reports proxy refusals and unreachable proxies clearly', async () => {
        await assert.rejects(connection({ host: 'forbidden', proxy: { type: 'http', host: '127.0.0.1', port: httpPort } }).conn.connect(), /403 Forbidden/)
        await assert.rejects(connection({ port: 1, proxy: { type: 'socks5', host: '127.0.0.1', port: socksPort } }).conn.connect(), /could not connect to .*: connection refused/)
        const dead = net.createServer()
        await new Promise<void>(r => dead.listen(0, '127.0.0.1', r))
        const deadPort = (dead.address() as net.AddressInfo).port
        await new Promise<void>(r => dead.close(() => r()))
        await assert.rejects(connection({ proxy: { type: 'socks5', host: '127.0.0.1', port: deadPort } }).conn.connect(), /Cannot connect to socks5 proxy 127\.0\.0\.1:\d+/)
    })
})

describe('agent forwarding (CONN-34)', () => {
    it('forwards the agent when enabled: the server reaches the local agent through the connection', async () => {
        const { conn, messages } = connection({ agentForward: true }, agentPath)
        await conn.connect()
        assert.ok(messages.some(m => m.includes('Using SSH agent forwarding')))
        const ch = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        await until(() => server.events.includes('auth-agent-req'), 'agent forwarding requested with the shell')
        await until(() => server.events.includes('agent-reply:PONG'), 'server talked to the local agent')
        assert.deepEqual(agentLog, ['PING-FROM-SERVER'])
        ch.close()
        conn.disconnect()
    })

    it('does not request forwarding when disabled', async () => {
        const { conn } = connection({ agentForward: false }, agentPath)
        await conn.connect()
        const ch = await conn.openShell({ term: 'xterm', cols: 80, rows: 24 })
        await new Promise(r => setTimeout(r, 200))
        assert.equal(server.events.includes('auth-agent-req'), false)
        assert.equal(agentLog.length, 0)
        ch.close()
        conn.disconnect()
    })

    it('warns and connects without forwarding when no agent is running', async () => {
        const { conn, messages } = connection({ agentForward: true }, undefined)
        await conn.connect()
        assert.ok(messages.some(m => m.includes('no running SSH agent was found, so the agent is not forwarded')))
        conn.disconnect()
    })
})
