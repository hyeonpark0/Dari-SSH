/**
 * Agent tools (AI-03, AI-04) against the in-process SSH server, with a fake policy that records
 * every request and allows or refuses it.
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { AgentDecision, AgentHost, AgentPolicy, AgentRequest, AgentTool, AgentToolResult } from '../../src/agent/contract'
import { buildAgentTools } from '../../src/agent/toolset'
import { startTestServer, TestServer } from './testServer'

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

class FakePolicy implements AgentPolicy {
    requests: AgentRequest[] = []
    decide: (r: AgentRequest) => AgentDecision = () => ({ allowed: true })
    /** Runs while the request waits for approval (e.g. someone changes the file) */
    whileAsking?: () => void
    list: AgentHost[] = [
        { id: 'h1', name: 'box', address: '127.0.0.1:22', user: 'pw', connected: true, mode: 'ask' },
        { id: 'h2', name: 'ro', address: '127.0.0.1:22', connected: true, mode: 'readOnly' },
    ]

    hosts (): AgentHost[] {
        return this.list
    }

    async authorize (request: AgentRequest): Promise<AgentDecision> {
        this.requests.push(request)
        this.whileAsking?.()
        return this.decide(request)
    }
}

let policy: FakePolicy
let connections: string[]
let written: string[]
let tools: Map<string, AgentTool>

function run (name: string, input: Record<string, unknown>, signal = new AbortController().signal): Promise<AgentToolResult> {
    return tools.get(name)!.run(input, { client: 'test-client', policy, signal })
}

const local = (p: string): string => path.join(server.root, ...p.split('/').filter(Boolean))

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-agent-'))
    const p: HostProfile = {
        ...PROFILE_DEFAULTS, id: 'h1', name: 'box', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], readyTimeout: 3000, source: 'settings', unsupported: [],
    }
    conn = new SshConnection(p, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')), logger: nullLogger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: process.platform, agentPath: () => undefined,
    })
    await conn.connect()
    tools = new Map(buildAgentTools({
        withConnection: async (hostId, _signal, fn) => {
            connections.push(hostId)
            return fn(conn)
        },
        fileWritten: (hostId, p, created) => written.push(`${hostId}:${p}:${created}`),
    }).map(t => [t.name, t]))
})

after(async () => {
    conn.dispose()
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    policy = new FakePolicy()
    connections = []
    written = []
    server.events.length = 0
    fs.mkdirSync(local('/srv/agent'), { recursive: true })
})

describe('agent tools: definitions', () => {
    it('have unique snake_case names, object schemas and the right access', () => {
        const access = Object.fromEntries([...tools.values()].map(t => [t.name, t.access]))
        assert.deepEqual(access, {
            list_hosts: 'read', server_status: 'read', list_dir: 'read', read_file: 'read', tail_log: 'read', run_command: 'exec', write_file: 'write',
        })
        for (const t of tools.values()) {
            assert.match(t.name, /^[a-z]+(_[a-z]+)*$/)
            assert.equal(t.inputSchema.type, 'object')
            assert.ok(t.description.length > 40, t.name)
        }
    })
})

describe('agent tools: reads', () => {
    it('list_hosts returns the allowlist only', async () => {
        const r = await run('list_hosts', {})
        assert.equal(r.isError, undefined)
        assert.deepEqual(JSON.parse(r.text).map((h: AgentHost) => h.id), ['h1', 'h2'])
        policy.list = []
        assert.match((await run('list_hosts', {})).text, /No hosts are available/)
    })

    it('list_dir lists a folder after asking for read access', async () => {
        fs.writeFileSync(local('/srv/agent/a.txt'), 'hello')
        fs.mkdirSync(local('/srv/agent/sub'), { recursive: true })
        const r = await run('list_dir', { host: 'box', path: '/srv/agent/' })
        assert.equal(r.isError, undefined, r.text)
        const lines = r.text.split('\n')
        assert.match(lines[0], /^\/srv\/agent: 2 entries/)
        assert.match(lines[1], /^dir\t-\t.*\tsub\/$/)
        assert.match(lines[2], /^file\t5\t.*\ta\.txt$/)
        assert.deepEqual(policy.requests.map(q => [q.client, q.tool, q.access, q.hostId, q.summary]), [['test-client', 'list_dir', 'read', 'h1', 'list /srv/agent']])
    })

    it('read_file reads text, cuts long files and refuses binary ones', async () => {
        fs.writeFileSync(local('/srv/agent/conf.ini'), 'key=value\n')
        assert.equal((await run('read_file', { host: 'h1', path: '/srv/agent/conf.ini' })).text, 'key=value\n')

        fs.writeFileSync(local('/srv/agent/long.txt'), 'x'.repeat(100))
        const cut = await run('read_file', { host: 'h1', path: '/srv/agent/long.txt', maxBytes: 10 })
        assert.ok(cut.text.startsWith('xxxxxxxxxx\n… (cut: the file is 100 bytes, only the first 10 are shown'), cut.text)

        fs.writeFileSync(local('/srv/agent/bin'), Buffer.from([0x7f, 0x45, 0, 1]))
        const bin = await run('read_file', { host: 'h1', path: '/srv/agent/bin' })
        assert.equal(bin.isError, true)
        assert.match(bin.text, /binary file/)

        assert.match((await run('read_file', { host: 'h1', path: '/srv/agent' })).text, /is a folder; use list_dir/)
        const missing = await run('read_file', { host: 'h1', path: '/srv/agent/nope' })
        assert.equal(missing.isError, true)
        assert.match(missing.text, /^Error: /)
    })

    it('server_status summarizes the status script', async () => {
        const r = await run('server_status', { host: 'box' })
        assert.equal(r.isError, undefined, r.text)
        assert.match(r.text, /^host: e2e-box/)
        assert.match(r.text, /^cpu: \d/m)
        assert.match(r.text, /^memory: /m)
        assert.equal(policy.requests[0].access, 'read')
    })

    it('tail_log sends a quoted tail command', async () => {
        const r = await run('tail_log', { host: 'box', path: "/var/log/it's.log", lines: 5 })
        assert.ok(server.events.includes("exec:tail -n 5 -- '/var/log/it'\\''s.log'"), server.events.join('\n'))
        assert.equal(policy.requests[0].detail, "tail -n 5 -- '/var/log/it'\\''s.log'")
        // the fake server has no tail
        assert.equal(r.isError, true)
        assert.match(r.text, /not found/)
    })
})

describe('agent tools: actions', () => {
    it('run_command returns the exit code and the output', async () => {
        const ok = await run('run_command', { host: 'box', command: 'test:echo hello agent' })
        assert.equal(ok.isError, undefined)
        assert.equal(ok.text, 'exit code: 0\n--- stdout ---\nhello agent')
        assert.deepEqual(policy.requests.map(q => [q.tool, q.access, q.summary, q.detail]), [['run_command', 'exec', 'run "test:echo hello agent"', 'test:echo hello agent']])

        const bad = await run('run_command', { host: 'box', command: 'test:stderr boom' })
        assert.equal(bad.isError, undefined, 'a non-zero exit code is a result')
        assert.equal(bad.text, 'exit code: 2\n--- stderr ---\nboom')
        assert.match((await run('run_command', { host: 'box', command: 'test:exit 7' })).text, /^exit code: 7/)
    })

    it('run_command stops at the timeout', async () => {
        const r = await run('run_command', { host: 'box', command: 'test:hang', timeoutSeconds: 1 })
        assert.equal(r.isError, true)
        assert.match(r.text, /Timed out after 1 seconds/)
    })

    it('write_file shows the diff in the request and writes when allowed', async () => {
        fs.writeFileSync(local('/srv/agent/app.conf'), 'port=80\nhost=a\n')
        const r = await run('write_file', { host: 'box', path: '/srv/agent/app.conf', content: 'port=8080\nhost=a\n' })
        assert.equal(r.isError, undefined, r.text)
        assert.match(r.text, /^Replaced \/srv\/agent\/app\.conf/)
        const req = policy.requests[0]
        assert.equal(req.access, 'write')
        assert.equal(req.summary, 'write /srv/agent/app.conf (+1 -1 lines)')
        assert.equal(req.detail, '--- a/srv/agent/app.conf\n+++ b/srv/agent/app.conf\n@@ -1,2 +1,2 @@\n-port=80\n+port=8080\n host=a')
        assert.equal(fs.readFileSync(local('/srv/agent/app.conf'), 'utf8'), 'port=8080\nhost=a\n')
        assert.deepEqual(written, ['h1:/srv/agent/app.conf:false'])
    })

    it('write_file creates files, and createOnly keeps existing ones', async () => {
        const r = await run('write_file', { host: 'box', path: '/srv/agent/new.txt', content: 'one\n', createOnly: true })
        assert.equal(r.isError, undefined, r.text)
        assert.equal(fs.readFileSync(local('/srv/agent/new.txt'), 'utf8'), 'one\n')
        assert.match(policy.requests[0].detail!, /^--- \/dev\/null\n\+\+\+ b\/srv\/agent\/new\.txt\n@@ -0,0 \+1 @@\n\+one$/)
        assert.deepEqual(written, ['h1:/srv/agent/new.txt:true'])

        const again = await run('write_file', { host: 'box', path: '/srv/agent/new.txt', content: 'two\n', createOnly: true })
        assert.equal(again.isError, true)
        assert.match(again.text, /already exists/)
        assert.equal(fs.readFileSync(local('/srv/agent/new.txt'), 'utf8'), 'one\n')
        assert.equal(policy.requests.length, 1, 'no request for a write that cannot happen')
    })

    it('write_file does not write when the file changed during the approval', async () => {
        fs.writeFileSync(local('/srv/agent/race.txt'), 'v1\n')
        policy.whileAsking = () => fs.writeFileSync(local('/srv/agent/race.txt'), 'v2 by someone else\n')
        const r = await run('write_file', { host: 'box', path: '/srv/agent/race.txt', content: 'agent\n' })
        assert.equal(r.isError, true)
        assert.match(r.text, /changed on the server while waiting for approval/)
        assert.equal(fs.readFileSync(local('/srv/agent/race.txt'), 'utf8'), 'v2 by someone else\n')
    })

    it('write_file refuses binary content and too large files', async () => {
        assert.match((await run('write_file', { host: 'box', path: '/srv/agent/b', content: 'a\0b' })).text, /must be text/)
        assert.match((await run('write_file', { host: 'box', path: '/srv/agent/b', content: 'x'.repeat(1024 * 1024 + 1) })).text, /at most 1048576 bytes/)
        assert.deepEqual(connections, [])
    })
})

describe('agent tools: refusals', () => {
    it('a denied call never reaches the server', async () => {
        policy.decide = () => ({ allowed: false, reason: 'The user declined.' })
        fs.writeFileSync(local('/srv/agent/keep.txt'), 'original\n')

        const cmd = await run('run_command', { host: 'box', command: 'test:echo must-not-run' })
        assert.deepEqual(cmd, { text: 'The user declined.', isError: true })
        for (const [name, input] of [
            ['read_file', { host: 'box', path: '/srv/agent/keep.txt' }],
            ['list_dir', { host: 'box', path: '/srv/agent' }],
            ['tail_log', { host: 'box', unit: 'nginx' }],
            ['server_status', { host: 'box' }],
        ] as const) {
            assert.deepEqual(await run(name, input), { text: 'The user declined.', isError: true }, name)
        }
        assert.deepEqual(connections, [], 'no connection was used')
        assert.ok(!server.events.some(e => e.startsWith('exec:')), server.events.join('\n'))

        // write_file reads the current file for the diff, but never writes
        const write = await run('write_file', { host: 'box', path: '/srv/agent/keep.txt', content: 'changed\n' })
        assert.deepEqual(write, { text: 'The user declined.', isError: true })
        assert.equal(fs.readFileSync(local('/srv/agent/keep.txt'), 'utf8'), 'original\n')
        assert.deepEqual(written, [])
        assert.equal(policy.requests.length, 6)
    })

    it('a write to a read-only host is refused before connecting', async () => {
        policy.decide = r => (r.hostId === 'h2' && r.access !== 'read' ? { allowed: false, reason: 'read-only host' } : { allowed: true })
        const r = await run('write_file', { host: 'ro', path: '/srv/agent/x', content: 'x' })
        assert.deepEqual(r, { text: 'read-only host', isError: true })
        assert.deepEqual(connections, [])
        assert.equal(policy.requests[0].detail, undefined)
    })

    it('hosts outside the allowlist and bad arguments are refused without a request', async () => {
        const unknown = await run('run_command', { host: 'other', command: 'id' })
        assert.equal(unknown.isError, true)
        assert.match(unknown.text, /No host "other" is available to agents/)
        assert.match((await run('read_file', { host: 'box', path: 'relative.txt' })).text, /^Invalid arguments: "path" must be an absolute path/)
        assert.match((await run('tail_log', { host: 'box', unit: 'x; reboot' })).text, /not a systemd unit/)
        assert.match((await run('run_command', { host: 'box', command: '   ' })).text, /empty/)
        assert.match((await run('list_dir', {})).text, /"host" is required/)
        assert.deepEqual(policy.requests, [])
        assert.deepEqual(connections, [])
    })

    it('a cancelled call says so', async () => {
        const abort = new AbortController()
        abort.abort()
        policy.decide = () => {
            throw new Error('aborted')
        }
        assert.deepEqual(await run('run_command', { host: 'box', command: 'id' }, abort.signal), { text: 'Cancelled', isError: true })
    })
})
