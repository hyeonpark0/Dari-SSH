/**
 * A fake GMTerminal for tests (DARI-01/02/04): the self API over HTTP and a small SSH "bastion".
 *
 * API: `GET /api/v1/self`, `/self/assets`, `/self/assets/{id}`, `/self/connect`,
 * `POST /self/connection-tokens`, `DELETE /self/token` — answers shaped like GMTerminal's
 * (`crates/gmt-api/src/self_api.rs`, `connect.rs`), errors as `{ code, kind, message }`.
 *
 * Bastion: accepts the selector user `alice#<account>#<assetId>` of a listed asset with
 * - a connection token minted by the API as the password (each works once), or
 * - the password `gmt-password` (password or keyboard-interactive "Password:"): GMTerminal's own login.
 * Its shell prints `GMT <user>` and echoes what it gets (`echo:<data>`), `exit` closes it.
 */
import * as http from 'http'
import { AddressInfo } from 'net'
import { Connection, Server } from 'ssh2'
import { keyPair } from './testServer'

export const GMT_USER = 'alice'
export const GMT_PASSWORD = 'gmt-password'
export const ASSET_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
export const ACCOUNT_ID = '0190a1b2-c3d4-7e5f-8a9b-000000000001'

export interface FakeGmt {
    url: string
    /** The API token the API accepts */
    apiToken: string
    scopes: string[]
    /** Raw asset JSON the API lists */
    assets: Record<string, unknown>[]
    /** Host keys `/self/connect` reports (default: the bastion's real key) */
    hostKeys: string[]
    bastionPort: number
    /** The bastion's real public key line */
    bastionKey: string
    /** Every API request (the Authorization header kept so tests can check it) */
    requests: { method: string, path: string, auth?: string, language?: string, body?: unknown }[]
    /** Connection tokens minted, in order */
    issued: string[]
    /** Bastion logins: `<user>:<method>:<ok|fail>` */
    logins: string[]
    /** Makes the next calls of a path fail with this status / code */
    fail: Record<string, { status: number, code: string }>
    close(): Promise<void>
}

export function sampleAssets (): Record<string, unknown>[] {
    return [
        {
            id: ASSET_ID,
            name: 'web01',
            address: '10.0.0.11',
            groups: [[{ id: 'g-prod', name: 'Prod' }, { id: 'g-web', name: 'Web' }], [{ id: 'g-team', name: 'Team A' }]],
            protocols: ['ssh'],
            actions: ['connect', 'download', 'upload', 'port_forward'],
            accounts: [{ id: ACCOUNT_ID, name: 'ops', username: 'ubuntu' }],
        },
        {
            id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
            name: 'db01',
            address: '10.0.0.21',
            groups: [[{ id: 'g-prod', name: 'Prod' }]],
            protocols: ['ssh'],
            actions: ['connect'],
            accounts: [
                { id: '0190a1b2-c3d4-7e5f-8a9b-000000000002', name: 'dba', username: 'postgres' },
                { id: '0190a1b2-c3d4-7e5f-8a9b-000000000003', name: 'root', username: 'root' },
            ],
        },
        {
            id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d',
            name: 'lab',
            address: 'lab.internal',
            groups: [],
            protocols: ['ssh'],
            actions: ['connect'],
            accounts: [{ id: '0190a1b2-c3d4-7e5f-8a9b-000000000004', name: 'me', username: 'me' }],
        },
    ]
}

function selectorsOf (gmt: FakeGmt): Set<string> {
    const out = new Set<string>()
    for (const a of gmt.assets) {
        for (const acc of a.accounts as { id: string, name: string }[]) {
            out.add(`${GMT_USER}#${acc.name}#${String(a.id)}`)
            out.add(`${GMT_USER}#${acc.id}#${String(a.id)}`)
        }
    }
    return out
}

export async function startFakeGmt (opts: { scopes?: string[] } = {}): Promise<FakeGmt> {
    const hostKey = keyPair()
    const used = new Set<string>()
    const connections = new Set<Connection>()
    const gmt: FakeGmt = {
        url: '',
        apiToken: 'gmt_api_test_token_0123456789',
        scopes: opts.scopes ?? ['self.read', 'self.connect'],
        assets: sampleAssets(),
        hostKeys: [],
        bastionPort: 0,
        bastionKey: hostKey.public.trim().split(/\s+/).slice(0, 2).join(' '),
        requests: [],
        issued: [],
        logins: [],
        fail: {},
        close: async () => undefined,
    }
    gmt.hostKeys = [gmt.bastionKey]

    const bastion = new Server({ hostKeys: [hostKey.private] }, client => {
        connections.add(client)
        client.on('close', () => connections.delete(client))
        let user = ''
        client.on('authentication', ctx => {
            user = ctx.username
            const known = selectorsOf(gmt).has(ctx.username)
            const log = (ok: boolean) => gmt.logins.push(`${ctx.username}:${ctx.method}:${ok ? 'ok' : 'fail'}`)
            if (known && ctx.method === 'password') {
                const token = ctx.password
                const ok = (gmt.issued.includes(token) && !used.has(token)) || token === GMT_PASSWORD
                if (gmt.issued.includes(token)) {
                    used.add(token)
                }
                log(ok)
                return ok ? ctx.accept() : ctx.reject(['password', 'keyboard-interactive'])
            }
            if (known && ctx.method === 'keyboard-interactive') {
                return ctx.prompt([{ prompt: 'Password: ', echo: false }], 'GMTerminal', '', answers => {
                    const ok = answers[0] === GMT_PASSWORD
                    log(ok)
                    return ok ? ctx.accept() : ctx.reject()
                })
            }
            if (ctx.method !== 'none') {
                log(false)
            }
            ctx.reject(['password', 'keyboard-interactive'])
        })
        client.on('ready', () => {
            client.on('session', accept => {
                const session = accept()
                session.on('pty', a => a?.())
                session.on('env', a => a?.())
                session.on('window-change', a => a?.())
                session.on('shell', a => {
                    const ch = a()
                    ch.write(`GMT ${user}\r\n`)
                    ch.on('data', (d: Buffer) => {
                        const s = d.toString()
                        if (s.includes('exit')) {
                            ch.exit(0)
                            ch.end()
                            return
                        }
                        ch.write(`echo:${s}`)
                    })
                })
                session.on('exec', (a, _r, info) => {
                    const ch = a()
                    ch.write(`exec:${info.command}\n`)
                    ch.exit(0)
                    ch.end()
                })
            })
        })
        client.on('error', () => undefined)
    })
    await new Promise<void>(resolve => bastion.listen(0, '127.0.0.1', () => resolve()))
    gmt.bastionPort = (bastion.address() as AddressInfo).port

    const send = (res: http.ServerResponse, status: number, body?: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    const api = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
            const path = (req.url ?? '').split('?')[0]
            const text = Buffer.concat(chunks).toString()
            const body = text ? JSON.parse(text) as unknown : undefined
            gmt.requests.push({ method: req.method ?? '', path, auth: req.headers.authorization, language: req.headers['accept-language'], body })
            const failure = gmt.fail[path]
            if (failure) {
                return send(res, failure.status, { code: failure.code, kind: 'x', message: `fake ${failure.code}` })
            }
            if (req.headers.authorization !== `Bearer ${gmt.apiToken}`) {
                return send(res, 401, { code: 'auth.token_invalid', kind: 'unauthenticated', message: 'invalid token' })
            }
            const needs = (scope: string) => {
                if (!gmt.scopes.includes(scope)) {
                    send(res, 403, { code: 'auth.token_scope_missing', kind: 'permission_denied', message: 'scope missing' })
                    return false
                }
                return true
            }
            if (req.method === 'GET' && path === '/api/v1/self') {
                return needs('self.read') && send(res, 200, {
                    id: 'u-1', username: GMT_USER, display_name: 'Alice',
                    token: { id: 't-1', name: 'dari', scopes: gmt.scopes, expires_at: '2027-12-31T00:00:00Z' },
                })
            }
            if (req.method === 'GET' && path === '/api/v1/self/assets') {
                return needs('self.read') && send(res, 200, { items: gmt.assets })
            }
            const one = /^\/api\/v1\/self\/assets\/([^/]+)$/.exec(path)
            if (req.method === 'GET' && one) {
                const a = gmt.assets.find(x => x.id === decodeURIComponent(one[1]))
                return needs('self.read') && (a ? send(res, 200, a) : send(res, 404, { code: 'asset.not_found', kind: 'not_found', message: 'not found' }))
            }
            if (req.method === 'GET' && path === '/api/v1/self/connect') {
                return needs('self.read') && send(res, 200, { host: '127.0.0.1', port: gmt.bastionPort, host_keys: gmt.hostKeys })
            }
            if (req.method === 'POST' && path === '/api/v1/self/connection-tokens') {
                if (!needs('self.connect')) {
                    return
                }
                const b = body as { asset_id?: string, account_id?: string }
                const allowed = Object.keys(b ?? {}).every(k => ['protocol', 'asset_id', 'account_id', 'uses', 'ttl_minutes', 'bind_ip', 'reason'].includes(k))
                const asset = gmt.assets.find(x => x.id === b?.asset_id)
                const account = (asset?.accounts as { id: string, name: string }[] | undefined)?.find(x => x.id === b?.account_id)
                if (!allowed) {
                    return send(res, 400, { code: 'request.invalid_json', kind: 'invalid_input', message: 'unknown field' })
                }
                if (!asset || !account) {
                    return send(res, 404, { code: 'connection_token.target_not_found', kind: 'not_found', message: 'no target' })
                }
                const token = `GMT-${'x'.repeat(30)}${String(gmt.issued.length).padStart(13, '0')}`
                gmt.issued.push(token)
                return send(res, 201, {
                    token,
                    connection_token: { id: `ct-${gmt.issued.length}`, asset_id: asset.id, uses_total: 1, uses_left: 1, expires_at: '2026-12-17T00:01:00Z' },
                    ssh: { host: '127.0.0.1', port: gmt.bastionPort, selector: `${GMT_USER}#${account.name}#${String(asset.id)}` },
                    db: null,
                })
            }
            if (req.method === 'DELETE' && path === '/api/v1/self/token') {
                return send(res, 204)
            }
            send(res, 404, { code: 'not_found', kind: 'not_found', message: 'no route' })
        })
    })
    await new Promise<void>(resolve => api.listen(0, '127.0.0.1', () => resolve()))
    gmt.url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
    gmt.close = async () => {
        for (const c of connections) {
            c.end()
        }
        await new Promise<void>(resolve => api.close(() => resolve()))
        await new Promise<void>(resolve => bastion.close(() => resolve()))
    }
    return gmt
}
