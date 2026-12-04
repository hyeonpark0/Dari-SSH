/**
 * AI-01: the local MCP server agents (Claude Code, Codex, Copilot) talk to. Streamable HTTP on
 * 127.0.0.1 only, one bearer token per start, no browser requests (DNS rebinding), every
 * `AgentTool` as an MCP tool and every call recorded with `AgentAudit`.
 *
 * No `vscode` import: the unit tests run it in node.
 */
import { createHash, randomUUID, timingSafeEqual } from 'crypto'
import { createServer, IncomingMessage, ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js'
import { CallToolRequestSchema, CallToolResult, isInitializeRequest, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { redactSecrets } from '../core/redact'
import { AgentActivity, AgentAudit, AgentAuditEntry, AgentPolicy, AgentRequest, AgentTool, limitOutput } from './contract'
import { HELLO_PATH, helloProof, validNonce } from './peer'

export const AGENT_SERVER_NAME = 'dari-ssh'
/** The only path the server answers on */
export const AGENT_PATH = '/mcp'
/** Largest request body (JSON-RPC message) */
const MAX_BODY = 4 * 1024 * 1024
/** Open MCP sessions kept at once; the oldest is closed for a new one */
const MAX_SESSIONS = 16
/** Longest error text an agent or the audit log gets */
const MAX_ERROR = 500

export interface AgentServerOptions {
    /** Read on every list and call, so tools can come and go */
    tools: () => AgentTool[]
    policy: AgentPolicy
    audit: AgentAudit
    /** Bearer token clients must send */
    token: string
    /** 0 or undefined: a random free port */
    port?: number
    /** Server version told to clients */
    version?: string
    /** AI-09: each call as it happens, for the user's screen (not a log) */
    activity?: (event: AgentActivity) => void
}

export interface AgentServer {
    /** http://127.0.0.1:<port>/mcp */
    url: string
    port: number
    close (): Promise<void>
}

interface Session {
    transport: StreamableHTTPServerTransport
    server: Server
}

/** Starts the server; resolves once it listens */
export async function startAgentServer (options: AgentServerOptions): Promise<AgentServer> {
    if (!options.token) {
        throw new Error('The agent server needs a token')
    }
    const expected = digest(options.token)
    const sessions = new Map<string, Session>()
    const stopping = new AbortController()
    const validators = new WeakMap<AgentTool, (input: unknown) => string | undefined>()
    const ajv = new AjvJsonSchemaValidator()
    let port = 0

    const validator = (tool: AgentTool) => {
        let check = validators.get(tool)
        if (!check) {
            const validate = ajv.getValidator<Record<string, unknown>>({ type: 'object', ...tool.inputSchema } as Parameters<typeof ajv.getValidator>[0])
            check = input => {
                const result = validate(input)
                return result.valid ? undefined : result.errorMessage
            }
            validators.set(tool, check)
        }
        return check
    }

    const newSession = (): Session => {
        const server = new Server(
            { name: AGENT_SERVER_NAME, title: 'Dari SSH', version: options.version ?? '0.0.0' },
            { capabilities: { tools: {} } },
        )
        server.setRequestHandler(ListToolsRequestSchema, () => ({
            tools: options.tools().map(tool => ({
                name: tool.name,
                title: tool.title,
                description: tool.description,
                inputSchema: { ...tool.inputSchema, type: 'object' as const },
            })),
        }))
        server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
            const client = clientName(server.getClientVersion()?.name)
            return callTool(options, client, request.params.name, request.params.arguments ?? {}, validator, [extra.signal, stopping.signal])
        })
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: id => {
                sessions.set(id, session)
                // Oldest first in a Map: close the oldest beyond the limit
                for (const [oldId, old] of sessions) {
                    if (sessions.size <= MAX_SESSIONS) {
                        break
                    }
                    sessions.delete(oldId)
                    void old.server.close()
                }
            },
            onsessionclosed: id => {
                sessions.delete(id)
            },
        })
        transport.onclose = () => {
            if (transport.sessionId) {
                sessions.delete(transport.sessionId)
            }
        }
        const session = { transport, server }
        return session
    }

    const handle = async (req: IncomingMessage, res: ServerResponse) => {
        // DNS rebinding: only our own loopback address, and nothing a browser sends
        const host = (req.headers.host ?? '').toLowerCase()
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
            return reply(res, 403, 'Forbidden: unexpected Host header')
        }
        if (req.headers.origin !== undefined) {
            return reply(res, 403, 'Forbidden: browser requests are not accepted')
        }
        const [path, query = ''] = (req.url ?? '').split('?')
        if (path === HELLO_PATH) {
            // Another window asks whether this server holds the same token: an HMAC of its challenge (peer.ts)
            const nonce = new URLSearchParams(query).get('nonce') ?? ''
            if (req.method !== 'GET' || !validNonce(nonce)) {
                return reply(res, 400, 'Bad request')
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ server: AGENT_SERVER_NAME, proof: helloProof(options.token, nonce) }))
            return
        }
        if (!authorized(req.headers.authorization, expected)) {
            res.setHeader('WWW-Authenticate', 'Bearer')
            return reply(res, 401, 'Unauthorized')
        }
        if (path !== AGENT_PATH) {
            return reply(res, 404, 'Not found')
        }

        const sessionId = req.headers['mcp-session-id']
        const existing = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined
        if (req.method === 'POST') {
            let body: unknown
            try {
                body = JSON.parse(await readBody(req))
            } catch (e) {
                if (e instanceof TooLarge) {
                    res.setHeader('Connection', 'close')
                    return rpcError(res, 413, -32600, 'Request too large')
                }
                return rpcError(res, 400, -32700, 'Parse error')
            }
            if (existing) {
                return existing.transport.handleRequest(req, res, body)
            }
            if (sessionId !== undefined) {
                return rpcError(res, 404, -32001, 'Session not found')
            }
            if (!isInitializeRequest(body)) {
                return rpcError(res, 400, -32000, 'Bad request: no session; send initialize first')
            }
            const session = newSession()
            await session.server.connect(session.transport)
            return session.transport.handleRequest(req, res, body)
        }
        if (req.method === 'GET' || req.method === 'DELETE') {
            if (!existing) {
                return rpcError(res, sessionId === undefined ? 400 : 404, -32001, 'Session not found')
            }
            return existing.transport.handleRequest(req, res)
        }
        res.setHeader('Allow', 'GET, POST, DELETE')
        return reply(res, 405, 'Method not allowed')
    }

    const http = createServer((req, res) => {
        handle(req, res).catch(() => {
            if (!res.headersSent) {
                reply(res, 500, 'Internal server error')
            } else {
                res.end()
            }
        })
    })
    await new Promise<void>((resolve, reject) => {
        http.once('error', reject)
        // Loopback only: nothing on the network can reach it
        http.listen(options.port ?? 0, '127.0.0.1', () => {
            http.off('error', reject)
            resolve()
        })
    })
    port = (http.address() as AddressInfo).port

    let closed: Promise<void> | undefined
    return {
        url: `http://127.0.0.1:${port}${AGENT_PATH}`,
        port,
        close: () => {
            closed ??= (async () => {
                stopping.abort()
                const open = [...sessions.values()]
                sessions.clear()
                await Promise.allSettled(open.map(s => s.server.close()))
                await new Promise<void>(resolve => {
                    http.close(() => resolve())
                    http.closeAllConnections()
                })
            })()
            return closed
        },
    }
}

/** Runs one tool call: validates, runs, records; never throws */
async function callTool (
    options: AgentServerOptions,
    client: string,
    name: string,
    input: Record<string, unknown>,
    validator: (tool: AgentTool) => (input: unknown) => string | undefined,
    signals: AbortSignal[],
): Promise<CallToolResult> {
    const entry: AgentAuditEntry = { time: Date.now(), client, tool: name, summary: name, outcome: 'ok' }
    if (typeof input.hostId === 'string') {
        entry.hostId = input.hostId
    }
    const id = ++activityIds
    const finish = (text: string, isError: boolean, outcome: AgentAuditEntry['outcome'], note?: string): CallToolResult => {
        entry.outcome = outcome
        if (note) {
            entry.note = note
        }
        record(options.audit, entry)
        const sent = limitOutput(text)
        tell(options, {
            phase: 'end', id, time: Date.now(), client, tool: name, summary: entry.summary, outcome, text: sent, ms: Date.now() - entry.time,
            ...(entry.hostId === undefined ? {} : { hostId: entry.hostId }), ...(note ? { note } : {}),
        })
        return { content: [{ type: 'text', text: sent }], ...(isError ? { isError: true } : {}) }
    }

    const tool = options.tools().find(t => t.name === name)
    if (!tool) {
        return finish(`Unknown tool: ${name}`, true, 'error', 'unknown tool')
    }
    let invalid: string | undefined
    try {
        invalid = validator(tool)(input)
    } catch (e) {
        invalid = `the tool's input schema is broken (${errorText(e)})`
    }
    if (invalid) {
        return finish(`Invalid arguments: ${invalid}`, true, 'error', `invalid arguments: ${invalid}`)
    }

    // What the tool asks the policy goes into the audit entry: host, summary, denial
    let denied: string | undefined
    const policy: AgentPolicy = {
        hosts: () => options.policy.hosts(),
        authorize: async (request: AgentRequest, signal?: AbortSignal) => {
            entry.hostId = request.hostId
            entry.summary = oneLine(request.summary)
            const decision = await options.policy.authorize(request, signal)
            if (!decision.allowed) {
                denied = decision.reason
            } else {
                tell(options, { phase: 'begin', id, time: Date.now(), client, tool: name, hostId: request.hostId, summary: entry.summary })
            }
            return decision
        },
    }
    const abort = new AbortController()
    const onAbort = () => abort.abort()
    for (const s of signals) {
        if (s.aborted) {
            abort.abort()
        }
        s.addEventListener('abort', onAbort, { once: true })
    }
    try {
        const result = await tool.run(input, { client, policy, signal: abort.signal })
        if (denied !== undefined) {
            return finish(result.text, true, 'denied', cut(redactSecrets(denied)))
        }
        return finish(result.text, result.isError === true, result.isError ? 'error' : 'ok')
    } catch (e) {
        const message = cut(errorText(e))
        if (denied !== undefined) {
            return finish(`Refused: ${cut(redactSecrets(denied))}`, true, 'denied', cut(redactSecrets(denied)))
        }
        return finish(`Error: ${message}`, true, 'error', message)
    } finally {
        for (const s of signals) {
            s.removeEventListener('abort', onAbort)
        }
    }
}

/** Numbers calls so a begin and its end go together */
let activityIds = 0

function tell (options: AgentServerOptions, event: AgentActivity): void {
    try {
        options.activity?.(event)
    } catch {
        // A broken screen must not break the call
    }
}

function record (audit: AgentAudit, entry: AgentAuditEntry): void {
    try {
        audit.record({ ...entry })
    } catch {
        // A broken audit sink must not break the call
    }
}

/** The message of an error, secrets masked; never the stack */
function errorText (e: unknown): string {
    const message = e instanceof Error ? e.message : String(e)
    return redactSecrets(oneLine(message)) || 'unknown error'
}

function oneLine (s: string): string {
    // eslint-disable-next-line no-control-regex
    return s.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
}

function cut (s: string): string {
    return s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR)}…` : s
}

/** The client name from initialize, safe for a log line */
export function clientName (name: unknown): string {
    if (typeof name !== 'string') {
        return 'unknown'
    }
    return oneLine(name).slice(0, 64) || 'unknown'
}

function digest (s: string): Buffer {
    return createHash('sha256').update(s, 'utf8').digest()
}

/** `Authorization: Bearer <token>`, compared in constant time */
function authorized (header: string | undefined, expected: Buffer): boolean {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '')
    return !!m && timingSafeEqual(digest(m[1]), expected)
}

class TooLarge extends Error {}

function readBody (req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        let size = 0
        req.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY) {
                // The rest is read and dropped; the answer closes the connection
                chunks.length = 0
                reject(new TooLarge())
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
    })
}

function reply (res: ServerResponse, status: number, text: string): void {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(text)
}

function rpcError (res: ServerResponse, status: number, code: number, message: string): void {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }))
}
