/**
 * GMTerminal self API client (DARI-01/02): who am I, which assets may I open, how to reach the
 * bastion, and one-time connection tokens. Server side: GMTerminal `crates/gmt-api/src/self_api.rs`
 * and `connect.rs` (architecture §3.17, §8.2).
 *
 * - The API token goes in `Authorization: Bearer`; it never appears in a URL, a log line or an error.
 * - Redirects are not followed: the token would go to wherever the server points.
 * - Errors are sorted into kinds the UI can explain (expired token, unreachable, TLS…).
 *
 * No `vscode` import (unit tested against a local HTTP server).
 */
import * as http from 'http'
import * as https from 'https'
import { t } from '../core/l10n'

/** One step of a group path */
export interface GmtGroupStep {
    id: string
    name: string
}

/** An account the user may use on an asset */
export interface GmtAccount {
    id: string
    /** Display name (also what the SSH selector names) */
    name: string
    /** Login name on the asset */
    username: string
}

/** An asset the user may open now (`GET /api/v1/self/assets`) */
export interface GmtAsset {
    id: string
    name: string
    address: string
    /** Every group the asset is in, each as a path from the top level */
    groups: GmtGroupStep[][]
    protocols: string[]
    /** Actions the rules grant (`connect`, `upload`, `download`, `port_forward`, `remote_forward`…) */
    actions: string[]
    accounts: GmtAccount[]
}

/** Bastion SSH details (`GET /api/v1/self/connect`) */
export interface GmtConnectInfo {
    /** Undefined: the host of the server URL */
    host?: string
    port: number
    /** Bastion host keys, OpenSSH public key lines */
    hostKeys: string[]
}

/** Who the token belongs to (`GET /api/v1/self`) */
export interface GmtSelf {
    id: string
    /** GMTerminal user name (the user part of the SSH selector) */
    username: string
    displayName: string
    /** Scopes of the API token (empty with no token information) */
    scopes: string[]
    tokenExpiresAt?: string
}

/** A one-time connection token (`POST /api/v1/self/connection-tokens`) */
export interface GmtConnectionToken {
    /** `GMT-<secret>`: the SSH password for the selector */
    token: string
    expiresAt?: string
    /** `user#account#assetID`, when the server sent the SSH hint */
    selector?: string
}

export type GmtErrorKind =
    /** 401: the token is unknown, expired or revoked */
    | 'unauthorized'
    /** 403: the token lacks a scope, or the user is locked */
    | 'forbidden'
    | 'notFound'
    | 'conflict'
    | 'invalid'
    /** 5xx */
    | 'server'
    /** DNS, refused, reset, no route */
    | 'unreachable'
    | 'timeout'
    /** Certificate not trusted, expired or for another name */
    | 'tls'
    /** Not JSON, a redirect, too big */
    | 'badResponse'

/** A failed API call. `message` is user-safe (never holds the token). */
export class GmtApiError extends Error {
    constructor (
        readonly kind: GmtErrorKind,
        message: string,
        /** Stable GMTerminal error code (`auth.token_expired`…) when the server sent one */
        readonly code?: string,
        readonly status?: number,
    ) {
        super(message)
        this.name = 'GmtApiError'
    }
}

export const SCOPE_READ = 'self.read'
export const SCOPE_CONNECT = 'self.connect'

/** Longest answer read (an asset list of a few thousand entries fits easily) */
const MAX_BODY = 16 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 15000

/** Node error codes of a certificate the client does not trust */
const TLS_CODES = new Set([
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_UNTRUSTED', 'CERT_REVOKED', 'CERT_SIGNATURE_FAILURE',
    'HOSTNAME_MISMATCH', 'ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO',
])
const UNREACHABLE_CODES = new Set([
    'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED',
])

/**
 * The canonical form of a server URL: `https://host[:port][/path]` without a trailing slash,
 * credentials, query or fragment. Undefined for anything else (other schemes, `user@`, spaces).
 */
export function normalizeServerUrl (input: string): string | undefined {
    const raw = input.trim()
    if (!raw || /\s/.test(raw)) {
        return undefined
    }
    let url: URL
    try {
        url = new URL(raw)
    } catch {
        return undefined
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname || url.username || url.password) {
        return undefined
    }
    if (url.search || url.hash) {
        return undefined
    }
    const pathname = url.pathname.replace(/\/+$/, '')
    return `${url.protocol}//${url.host.toLowerCase()}${pathname}`
}

/** True for an `http:` URL to anything but this computer: the token would cross the network unencrypted */
export function isInsecureUrl (url: string): boolean {
    try {
        const u = new URL(url)
        if (u.protocol !== 'http:') {
            return false
        }
        const host = u.hostname.replace(/^\[|\]$/g, '')
        return !(host === 'localhost' || host === '::1' || /^127\./.test(host))
    } catch {
        return true
    }
}

function str (v: unknown): string {
    return typeof v === 'string' ? v : ''
}

function strList (v: unknown): string[] {
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

function parseAccount (v: unknown): GmtAccount | undefined {
    const r = v as Record<string, unknown> | null
    if (!r || typeof r !== 'object' || !str(r.id)) {
        return undefined
    }
    return { id: str(r.id), name: str(r.name) || str(r.username), username: str(r.username) }
}

/** Reads one asset; undefined when it has no id (the rest is filled with empty values) */
export function parseAsset (v: unknown): GmtAsset | undefined {
    const r = v as Record<string, unknown> | null
    if (!r || typeof r !== 'object' || !str(r.id)) {
        return undefined
    }
    const groups = Array.isArray(r.groups)
        ? r.groups.filter(Array.isArray).map(path => (path as unknown[])
            .map(s => s as Record<string, unknown> | null)
            .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && !!str(s.name))
            .map(s => ({ id: str(s.id), name: str(s.name) })))
            .filter(path => path.length > 0)
        : []
    return {
        id: str(r.id),
        name: str(r.name) || str(r.address) || str(r.id),
        address: str(r.address),
        groups,
        protocols: strList(r.protocols),
        actions: strList(r.actions),
        accounts: Array.isArray(r.accounts) ? r.accounts.map(parseAccount).filter((a): a is GmtAccount => !!a) : [],
    }
}

/** The message for an HTTP error status, from GMTerminal's error code where it says more */
function statusError (status: number, body: unknown): GmtApiError {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const code = str(b.code) || undefined
    // The server's own text is in the request's language and safe to show; keep it short
    const serverText = str(b.message).slice(0, 300)
    const withServer = (m: string) => (serverText ? t('{0} ({1})', m, serverText) : m)
    if (status === 401) {
        const m = code === 'auth.token_expired' ? t('The GMTerminal API token has expired.')
            : code === 'auth.token_revoked' ? t('The GMTerminal API token was revoked.')
                : t('GMTerminal did not accept the API token.')
        return new GmtApiError('unauthorized', m, code, status)
    }
    if (status === 403) {
        const m = code === 'auth.token_scope_missing' ? t('The GMTerminal API token does not have the scope this needs.')
            : code === 'connection_token.locked' ? t('Your GMTerminal account is locked.')
                : withServer(t('GMTerminal refused the request.'))
        return new GmtApiError('forbidden', m, code, status)
    }
    if (status === 404) {
        return new GmtApiError('notFound', withServer(t('Not found on the GMTerminal server (or not yours to open).')), code, status)
    }
    if (status === 409) {
        return new GmtApiError('conflict', withServer(t('GMTerminal refused the request.')), code, status)
    }
    if (status === 400 || status === 422) {
        return new GmtApiError('invalid', withServer(t('GMTerminal refused the request.')), code, status)
    }
    if (status >= 500) {
        return new GmtApiError('server', withServer(t('The GMTerminal server is unavailable (HTTP {0}).', status)), code, status)
    }
    return new GmtApiError('badResponse', withServer(t('Unexpected answer from the GMTerminal server (HTTP {0}).', status)), code, status)
}

/** Sorts a Node network error into a kind with a message (the URL is the server's, never the token) */
export function networkError (e: unknown, server: string): GmtApiError {
    const err = e as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }
    const code = err?.code ?? err?.cause?.code ?? ''
    const detail = err instanceof Error ? err.message : String(e)
    if (TLS_CODES.has(code) || /certificate|SSL routines|self[- ]signed/i.test(detail)) {
        return new GmtApiError('tls', t('The TLS certificate of {0} is not trusted: {1}', server, detail), code || undefined)
    }
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
        return new GmtApiError('timeout', t('{0} did not answer in time.', server), code)
    }
    if (UNREACHABLE_CODES.has(code)) {
        return new GmtApiError('unreachable', t('Cannot reach {0}: {1}', server, detail), code)
    }
    return new GmtApiError('unreachable', t('Cannot reach {0}: {1}', server, detail), code || undefined)
}

export interface GmtClientOptions {
    timeoutMs?: number
    /** Sent as `User-Agent`, e.g. `dari-ssh/0.51.0` */
    userAgent?: string
    /** Sent as `Accept-Language`, so server messages come in the UI language */
    language?: string
    /** Extra CA certificates (tests) */
    ca?: string | Buffer
}

/** Calls the self API of one GMTerminal server with one API token. */
export class GmtClient {
    constructor (
        readonly baseUrl: string,
        private readonly token: string,
        private readonly opts: GmtClientOptions = {},
    ) { }

    /** Who the token belongs to, with its scopes */
    async self (): Promise<GmtSelf> {
        const b = await this.request('GET', '/api/v1/self') as Record<string, unknown>
        const token = (b?.token && typeof b.token === 'object' ? b.token : undefined) as Record<string, unknown> | undefined
        const username = str(b?.username)
        if (!username) {
            throw new GmtApiError('badResponse', t('Unexpected answer from the GMTerminal server (HTTP {0}).', 200))
        }
        return {
            id: str(b.id),
            username,
            displayName: str(b.display_name) || username,
            scopes: strList(token?.scopes),
            ...(str(token?.expires_at) ? { tokenExpiresAt: str(token?.expires_at) } : {}),
        }
    }

    /** The assets the user may open now */
    async assets (): Promise<GmtAsset[]> {
        const b = await this.request('GET', '/api/v1/self/assets') as Record<string, unknown>
        if (!b || !Array.isArray(b.items)) {
            throw new GmtApiError('badResponse', t('Unexpected answer from the GMTerminal server (HTTP {0}).', 200))
        }
        return b.items.map(parseAsset).filter((a): a is GmtAsset => !!a)
    }

    /** One asset the user may open now (404 when they may not) */
    async asset (id: string): Promise<GmtAsset> {
        const a = parseAsset(await this.request('GET', `/api/v1/self/assets/${encodeURIComponent(id)}`))
        if (!a) {
            throw new GmtApiError('badResponse', t('Unexpected answer from the GMTerminal server (HTTP {0}).', 200))
        }
        return a
    }

    /** How to reach the bastion's SSH listener; the host falls back to the server URL's host */
    async connectInfo (): Promise<GmtConnectInfo> {
        const b = await this.request('GET', '/api/v1/self/connect') as Record<string, unknown>
        const port = typeof b?.port === 'number' ? b.port : NaN
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new GmtApiError('badResponse', t('Unexpected answer from the GMTerminal server (HTTP {0}).', 200))
        }
        const host = str(b.host) || new URL(this.baseUrl).hostname.replace(/^\[|\]$/g, '')
        return { host, port, hostKeys: strList(b.host_keys) }
    }

    /**
     * A one-time connection token for an account of an asset (`self.connect` scope).
     * Short-lived on purpose: Dari asks for a new one for every login.
     */
    async issueConnectionToken (o: { assetId: string, accountId: string, ttlMinutes?: number, uses?: number }): Promise<GmtConnectionToken> {
        const b = await this.request('POST', '/api/v1/self/connection-tokens', {
            asset_id: o.assetId,
            account_id: o.accountId,
            uses: o.uses ?? 1,
            ttl_minutes: o.ttlMinutes ?? 1,
        }) as Record<string, unknown>
        const token = str(b?.token)
        if (!token.startsWith('GMT-')) {
            throw new GmtApiError('badResponse', t('Unexpected answer from the GMTerminal server (HTTP {0}).', 201))
        }
        const view = (b.connection_token && typeof b.connection_token === 'object' ? b.connection_token : {}) as Record<string, unknown>
        const ssh = (b.ssh && typeof b.ssh === 'object' ? b.ssh : {}) as Record<string, unknown>
        return {
            token,
            ...(str(view.expires_at) ? { expiresAt: str(view.expires_at) } : {}),
            ...(str(ssh.selector) ? { selector: str(ssh.selector) } : {}),
        }
    }

    /** Revokes the API token this client calls with (when the user removes the server) */
    async revokeToken (): Promise<void> {
        await this.request('DELETE', '/api/v1/self/token')
    }

    private request (method: 'GET' | 'POST' | 'DELETE', apiPath: string, body?: unknown): Promise<unknown> {
        const url = new URL(this.baseUrl + apiPath)
        const lib = url.protocol === 'https:' ? https : http
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
        const headers: http.OutgoingHttpHeaders = {
            Accept: 'application/json',
            Authorization: `Bearer ${this.token}`,
        }
        if (this.opts.userAgent) {
            headers['User-Agent'] = this.opts.userAgent
        }
        if (this.opts.language) {
            headers['Accept-Language'] = this.opts.language
        }
        if (payload) {
            headers['Content-Type'] = 'application/json'
            headers['Content-Length'] = payload.length
        }
        const server = this.baseUrl
        return new Promise((resolve, reject) => {
            let settled = false
            const fail = (e: GmtApiError) => {
                if (!settled) {
                    settled = true
                    reject(e)
                }
            }
            const req = lib.request(url, {
                method,
                headers,
                timeout: this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
                ...(this.opts.ca ? { ca: this.opts.ca } : {}),
            }, res => {
                const status = res.statusCode ?? 0
                if (status >= 300 && status < 400) {
                    res.resume()
                    // Following it would hand the token to another address
                    fail(new GmtApiError('badResponse', t('{0} redirected to {1}. Register the address it points to instead.', server, String(res.headers.location ?? '?')), undefined, status))
                    return
                }
                const chunks: Buffer[] = []
                let size = 0
                res.on('data', (c: Buffer) => {
                    size += c.length
                    if (size > MAX_BODY) {
                        req.destroy()
                        fail(new GmtApiError('badResponse', t('The answer from the GMTerminal server is too large.')))
                        return
                    }
                    chunks.push(c)
                })
                res.on('error', e => fail(networkError(e, server)))
                res.on('end', () => {
                    if (settled) {
                        return
                    }
                    const text = Buffer.concat(chunks).toString('utf8')
                    let json: unknown
                    try {
                        json = text ? JSON.parse(text) : undefined
                    } catch {
                        json = undefined
                    }
                    if (status < 200 || status >= 300) {
                        fail(statusError(status, json))
                        return
                    }
                    if (json === undefined && status !== 204) {
                        fail(new GmtApiError('badResponse', t('{0} did not answer with JSON. Is this the address of a GMTerminal server?', server)))
                        return
                    }
                    settled = true
                    resolve(json)
                })
            })
            req.on('timeout', () => {
                req.destroy()
                fail(new GmtApiError('timeout', t('{0} did not answer in time.', server), 'ETIMEDOUT'))
            })
            req.on('error', e => fail(networkError(e, server)))
            req.end(payload)
        })
    }
}
