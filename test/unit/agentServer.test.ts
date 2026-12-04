/**
 * AI-01: the local MCP server, driven by the MCP SDK's own client over real HTTP on 127.0.0.1.
 */
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as http from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AgentServer, clientName, startAgentServer } from '../../src/agent/mcpServer'
import { agentPortPlan, claudeCodeCommand, codexConfig, portUnavailable } from '../../src/agent/setup'
import { HELLO_PATH, helloProof, isOurServer } from '../../src/agent/peer'
import { AgentAuditEntry, AgentDecision, AgentPolicy, AgentRequest, AgentTool, AGENT_OUTPUT_LIMIT } from '../../src/agent/contract'

const TOKEN = 'test-token-0123456789abcdef'

const requests: AgentRequest[] = []
const policy: AgentPolicy = {
    hosts: () => [{ id: 'h1', name: 'One', address: 'one:22', connected: false, mode: 'ask' }],
    authorize: async (request): Promise<AgentDecision> => {
        requests.push(request)
        return request.hostId === 'denied' ? { allowed: false, reason: 'not on the allowlist' } : { allowed: true }
    },
}

const tools: AgentTool[] = [{
    name: 'echo',
    title: 'Echo',
    description: 'Says the text back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    access: 'read',
    run: async (input, ctx) => ({ text: `${ctx.client}: ${String(input.text)}` }),
}, {
    name: 'boom',
    title: 'Boom',
    description: 'Always throws',
    inputSchema: { type: 'object', properties: {} },
    access: 'read',
    run: async () => {
        throw new Error('it broke: sshpass -p hunter2 ssh root@x')
    },
}, {
    name: 'guarded',
    title: 'Guarded',
    description: 'Asks the policy first',
    inputSchema: { type: 'object', properties: { hostId: { type: 'string' } }, required: ['hostId'] },
    access: 'exec',
    run: async (input, ctx) => {
        const decision = await ctx.policy.authorize({
            client: ctx.client, tool: 'guarded', access: 'exec', hostId: String(input.hostId), summary: 'run "uptime"', detail: 'uptime',
        }, ctx.signal)
        if (!decision.allowed) {
            return { text: `Refused: ${decision.reason}`, isError: true }
        }
        return { text: 'up 3 days' }
    },
}, {
    name: 'big',
    title: 'Big',
    description: 'Too much output',
    inputSchema: { type: 'object', properties: {} },
    access: 'read',
    run: async () => ({ text: 'x'.repeat(AGENT_OUTPUT_LIMIT + 10) }),
}]

const audit: AgentAuditEntry[] = []
let server: AgentServer

async function connect (token: string | undefined, name = 'test-client'): Promise<Client> {
    const client = new Client({ name, version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } },
    })
    await client.connect(transport)
    return client
}

/** A raw POST with any headers (fetch cannot set Host) */
function post (headers: Record<string, string>, body = '{}'): Promise<{ status: number, body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: server.port, path: '/mcp', method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        }, res => {
            let data = ''
            res.on('data', c => data += c)
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }))
        })
        req.on('error', reject)
        req.end(body)
    })
}

const initialize = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
})

describe('agent MCP server (AI-01)', () => {
    before(async () => {
        server = await startAgentServer({ tools: () => tools, policy, audit: { record: e => audit.push(e) }, token: TOKEN, version: '9.9.9' })
    })
    after(async () => {
        await server.close()
    })

    it('listens on 127.0.0.1 with a random port', () => {
        assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
        assert.ok(server.port > 0)
    })

    it('lists the tools with their schema', async () => {
        const client = await connect(TOKEN)
        try {
            assert.equal(client.getServerVersion()?.name, 'dari-ssh')
            assert.equal(client.getServerVersion()?.version, '9.9.9')
            const { tools: listed } = await client.listTools()
            assert.deepEqual(listed.map(t => t.name), ['echo', 'boom', 'guarded', 'big'])
            assert.equal(listed[0].title, 'Echo')
            assert.equal(listed[0].description, 'Says the text back')
            assert.deepEqual(listed[0].inputSchema, tools[0].inputSchema)
        } finally {
            await client.close()
        }
    })

    it('runs a tool with the client name from initialize and records it', async () => {
        audit.length = 0
        const client = await connect(TOKEN, 'claude-code')
        try {
            const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } })
            assert.deepEqual(result.content, [{ type: 'text', text: 'claude-code: hi' }])
            assert.notEqual(result.isError, true)
            assert.equal(audit.length, 1)
            assert.equal(audit[0].client, 'claude-code')
            assert.equal(audit[0].tool, 'echo')
            assert.equal(audit[0].outcome, 'ok')
            assert.equal(typeof audit[0].time, 'number')
            // No output in the audit
            assert.ok(!JSON.stringify(audit[0]).includes('hi'))
        } finally {
            await client.close()
        }
    })

    it('turns a thrown error into a tool error, secrets masked, and keeps serving', async () => {
        audit.length = 0
        const client = await connect(TOKEN)
        try {
            const result = await client.callTool({ name: 'boom', arguments: {} })
            assert.equal(result.isError, true)
            const text = (result.content as { text: string }[])[0].text
            assert.match(text, /^Error: it broke/)
            assert.ok(!text.includes('hunter2'), text)
            assert.ok(!text.includes('    at '), 'no stack')
            assert.equal(audit[0].outcome, 'error')
            assert.ok(!audit[0].note?.includes('hunter2'))
            // Still alive
            const again = await client.callTool({ name: 'echo', arguments: { text: 'ok' } })
            assert.notEqual(again.isError, true)
        } finally {
            await client.close()
        }
    })

    it('records the policy request and a denial', async () => {
        audit.length = 0
        requests.length = 0
        const client = await connect(TOKEN, 'codex')
        try {
            const ok = await client.callTool({ name: 'guarded', arguments: { hostId: 'h1' } })
            assert.notEqual(ok.isError, true)
            const refused = await client.callTool({ name: 'guarded', arguments: { hostId: 'denied' } })
            assert.equal(refused.isError, true)
            assert.equal(requests[0].client, 'codex')
            assert.deepEqual(audit.map(a => [a.hostId, a.summary, a.outcome, a.note]), [
                ['h1', 'run "uptime"', 'ok', undefined],
                ['denied', 'run "uptime"', 'denied', 'not on the allowlist'],
            ])
            // The full command (detail) stays out of the audit
            assert.ok(!audit.some(a => 'detail' in a))
        } finally {
            await client.close()
        }
    })

    it('refuses unknown tools and arguments that do not match the schema', async () => {
        audit.length = 0
        const client = await connect(TOKEN)
        try {
            const unknown = await client.callTool({ name: 'nope', arguments: {} })
            assert.equal(unknown.isError, true)
            const invalid = await client.callTool({ name: 'echo', arguments: { text: 5 } })
            assert.equal(invalid.isError, true)
            assert.match((invalid.content as { text: string }[])[0].text, /Invalid arguments/)
            assert.deepEqual(audit.map(a => a.outcome), ['error', 'error'])
        } finally {
            await client.close()
        }
    })

    it('cuts long output to the limit', async () => {
        const client = await connect(TOKEN)
        try {
            const result = await client.callTool({ name: 'big', arguments: {} })
            const text = (result.content as { text: string }[])[0].text
            assert.ok(text.length < AGENT_OUTPUT_LIMIT + 100)
            assert.match(text, /10 more characters cut/)
        } finally {
            await client.close()
        }
    })

    it('refuses a wrong token and no token (401)', async () => {
        await assert.rejects(connect('wrong-token'))
        await assert.rejects(connect(undefined))
        assert.equal((await post({ Authorization: 'Bearer wrong' }, initialize)).status, 401)
        assert.equal((await post({}, initialize)).status, 401)
        assert.equal((await post({ Authorization: `Basic ${TOKEN}` }, initialize)).status, 401)
    })

    it('refuses a foreign Host header and a browser Origin (403), even with the token', async () => {
        const auth = { Authorization: `Bearer ${TOKEN}` }
        assert.equal((await post({ ...auth, Host: `evil.example:${server.port}` }, initialize)).status, 403)
        assert.equal((await post({ ...auth, Host: '127.0.0.1:1' }, initialize)).status, 403)
        assert.equal((await post({ ...auth, Origin: 'http://evil.example' }, initialize)).status, 403)
        assert.equal((await post({ ...auth, Origin: `http://127.0.0.1:${server.port}` }, initialize)).status, 403)
        // Without the token a foreign host learns nothing more than 403 either
        assert.equal((await post({ Host: 'evil.example' }, initialize)).status, 403)
        // localhost:<port> is the same server
        assert.equal((await post({ ...auth, Host: `localhost:${server.port}` }, initialize)).status, 200)
    })

    it('answers bad requests without crashing', async () => {
        const auth = { Authorization: `Bearer ${TOKEN}` }
        assert.equal((await post(auth, 'not json')).status, 400)
        assert.equal((await post(auth, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).status, 400)
        assert.equal((await post({ ...auth, 'mcp-session-id': 'unknown' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).status, 404)
    })

    it('keeps client names to one short line', () => {
        assert.equal(clientName('a\nb'), 'a b')
        assert.equal(clientName(undefined), 'unknown')
        assert.equal(clientName('x'.repeat(100)).length, 64)
    })

    it('stops answering once closed', async () => {
        const other = await startAgentServer({ tools: () => [], policy, audit: { record: () => undefined }, token: TOKEN })
        const client = new Client({ name: 'c', version: '1' })
        await client.connect(new StreamableHTTPClientTransport(new URL(other.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }))
        assert.deepEqual((await client.listTools()).tools, [])
        await other.close()
        await assert.rejects(client.listTools())
        await client.close()
    })

    it('needs a token', async () => {
        await assert.rejects(startAgentServer({ tools: () => [], policy, audit: { record: () => undefined }, token: '' }))
    })
})

describe('agent setups (AI-01)', () => {
    const url = 'http://127.0.0.1:4711/mcp'
    it('Claude Code: replaces the user-scope entry, over HTTP with the header', () => {
        assert.equal(claudeCodeCommand(url, 'abc_-1'), 'claude mcp remove dari --scope user; '
            + 'claude mcp add --scope user --transport http dari http://127.0.0.1:4711/mcp --header "Authorization: Bearer abc_-1"')
    })
    it('Codex: an [mcp_servers.dari] section with url and http_headers', () => {
        assert.equal(codexConfig(url, 'abc_-1'), [
            '[mcp_servers.dari]',
            'url = "http://127.0.0.1:4711/mcp"',
            'http_headers = { "Authorization" = "Bearer abc_-1" }',
            '',
        ].join('\n'))
    })
})

describe('agent server port (AI-10)', () => {
    it('a fixed dari.agent.port is used as set, with no fallback', () => {
        assert.deepEqual(agentPortPlan(4711, 5000), { port: 4711, fallback: false })
    })
    it('otherwise the port of the last start, falling back to a free one if taken', () => {
        assert.deepEqual(agentPortPlan(0, 5000), { port: 5000, fallback: true })
    })
    it('a free port the first time, and for a bad remembered value', () => {
        assert.deepEqual(agentPortPlan(0, undefined), { port: 0, fallback: false })
        assert.deepEqual(agentPortPlan(0, 70000), { port: 0, fallback: false })
        assert.deepEqual(agentPortPlan(-1, 1.5), { port: 0, fallback: false })
    })
})

describe('agent server port that can no longer be used', () => {
    it('another program has it, or Windows reserved it: use a free port', () => {
        for (const code of ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL']) {
            assert.equal(portUnavailable(code), true, code)
        }
        for (const code of [undefined, 'ENOTFOUND', 'EPERM']) {
            assert.equal(portUnavailable(code), false, String(code))
        }
    })
})

describe('agent server of another window', () => {
    const policy: AgentPolicy = { hosts: () => [], authorize: async () => ({ allowed: false, reason: 'test' }) }
    const token = 'a'.repeat(43)

    it('is recognized by a challenge only a server with the same token answers', async () => {
        const server = await startAgentServer({ tools: () => [], policy, audit: { record: () => undefined }, token })
        try {
            assert.equal(await isOurServer(server.port, token), true)
            assert.equal(await isOurServer(server.port, 'b'.repeat(43)), false, 'another token')
        } finally {
            await server.close()
        }
        assert.equal(await isOurServer(server.port, token), false, 'nothing listens')
    })

    it('another program on the port is not ours, and the token is never sent', async () => {
        const seen: string[] = []
        const other = http.createServer((req, res) => {
            seen.push(`${req.url} ${req.headers.authorization ?? ''}`)
            res.end(JSON.stringify({ proof: '0'.repeat(64) }))
        })
        await new Promise<void>(resolve => other.listen(0, '127.0.0.1', () => resolve()))
        const port = (other.address() as { port: number }).port
        try {
            assert.equal(await isOurServer(port, token), false)
            assert.equal(seen.length, 1)
            assert.ok(seen[0].startsWith(`${HELLO_PATH}?nonce=`) && !seen[0].includes(token), seen[0])
        } finally {
            await new Promise(resolve => other.close(resolve))
        }
    })

    it('the challenge answer keeps the Host check and needs a proper nonce', async () => {
        const server = await startAgentServer({ tools: () => [], policy, audit: { record: () => undefined }, token })
        const get = (path: string, host: string) => new Promise<{ status: number, body: string }>((resolve, reject) => {
            http.get({ host: '127.0.0.1', port: server.port, path, headers: { Host: host } }, res => {
                let body = ''
                res.on('data', (c: Buffer) => { body += c.toString() })
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
            }).on('error', reject)
        })
        try {
            const nonce = 'n'.repeat(24)
            const ok = await get(`${HELLO_PATH}?nonce=${nonce}`, `127.0.0.1:${server.port}`)
            assert.equal(ok.status, 200)
            assert.equal((JSON.parse(ok.body) as { proof: string }).proof, helloProof(token, nonce))
            assert.equal((await get(`${HELLO_PATH}?nonce=${nonce}`, 'evil.example')).status, 403)
            assert.equal((await get(`${HELLO_PATH}?nonce=short`, `127.0.0.1:${server.port}`)).status, 400)
        } finally {
            await server.close()
        }
    })
})
