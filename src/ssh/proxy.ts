/**
 * Connecting to the SSH server through a SOCKS5 or HTTP CONNECT proxy (CONN-05/06).
 * Tabby: SshTransport.newSocksProxy / newHttpProxy. Host names are resolved by the proxy
 * (SOCKS5 "domain" address type), so internal names work like with `socks5h`.
 */
import { connect as netConnect, isIP, Socket } from 'net'
import { t } from '../core/l10n'
import { CancelledError } from '../core/util'
import { isPlainHostName } from '../config/quickConnect'

export type ProxyType = 'socks5' | 'http'

export interface ProxySpec {
    type: ProxyType
    host: string
    port: number
}

export function parseProxySetting (raw: unknown): ProxySpec | string | undefined {
    if (raw === undefined || raw === null) {
        return undefined
    }
    if (typeof raw !== 'object') {
        return t('proxy entry is not an object')
    }
    const r = raw as Record<string, unknown>
    const type = typeof r.type === 'string' ? r.type.toLowerCase() : ''
    if (type !== 'socks5' && type !== 'http') {
        return t('Invalid proxy.type value: {0} (socks5 / http)', String(r.type))
    }
    const host = typeof r.host === 'string' ? r.host.trim() : ''
    if (!host) {
        return t('proxy.host is empty')
    }
    const port = typeof r.port === 'number' ? r.port : type === 'socks5' ? 1080 : 8080
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return t('Invalid proxy.port value: {0}', String(r.port))
    }
    return { type, host, port }
}

/** SOCKS5 reply codes (RFC 1928 6). A function, not a table: translations exist only after activation. */
function socksError (code: number): string | undefined {
    switch (code) {
        case 1: return t('general proxy server failure')
        case 2: return t('not allowed by the proxy rules')
        case 3: return t('network unreachable')
        case 4: return t('host unreachable')
        case 5: return t('connection refused')
        case 6: return t('TTL expired')
        case 7: return t('command not supported')
        case 8: return t('address type not supported')
        default: return undefined
    }
}

export function socks5ConnectRequest (host: string, port: number): Buffer {
    let addr: Buffer
    const v = isIP(host)
    if (v === 4) {
        addr = Buffer.from([0x01, ...host.split('.').map(Number)])
    } else if (v === 6) {
        const full = expandIpv6(host)
        addr = Buffer.concat([Buffer.from([0x04]), Buffer.from(full.flatMap(g => [g >> 8, g & 0xff]))])
    } else {
        const name = Buffer.from(host, 'utf8')
        if (name.length > 255) {
            throw new Error(t('Host name is too long'))
        }
        addr = Buffer.concat([Buffer.from([0x03, name.length]), name])
    }
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(port)
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf])
}

function expandIpv6 (s: string): number[] {
    const [head, tail] = s.split('::')
    const parse = (part: string | undefined) => (part ? part.split(':').filter(Boolean).map(h => parseInt(h, 16)) : [])
    const a = parse(head)
    const b = parse(tail)
    const zeros = s.includes('::') ? new Array(8 - a.length - b.length).fill(0) : []
    return [...a, ...zeros, ...b]
}

/** Length of a complete SOCKS5 reply at the start of `buf`, or 0 if more bytes are needed. */
export function socks5ReplyLength (buf: Buffer): number {
    if (buf.length < 5) {
        return 0
    }
    const atyp = buf[3]
    const len = atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : atyp === 0x03 ? 7 + buf[4] : -1
    if (len < 0) {
        throw new Error(t('Invalid proxy response format (address type {0})', atyp))
    }
    return buf.length >= len ? len : 0
}

/** Parses the status line of an HTTP CONNECT response. Returns the header length when complete. */
export function httpConnectResponse (buf: Buffer): { headerLength: number, status: number, statusText: string } | undefined {
    const end = buf.indexOf('\r\n\r\n')
    if (end < 0) {
        if (buf.length > 16384) {
            throw new Error(t('Proxy response header is too long'))
        }
        return undefined
    }
    const line = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1')
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(line)
    if (!m) {
        throw new Error(t('Invalid HTTP proxy response: {0}', line.slice(0, 80)))
    }
    return { headerLength: end + 4, status: parseInt(m[1], 10), statusText: m[2] }
}

/**
 * Opens a TCP connection to `host:port` through the proxy. Resolves with a socket positioned after
 * the proxy handshake (any extra bytes already read are pushed back), ready for ssh2's `sock`.
 */
export function connectViaProxy (proxy: ProxySpec, host: string, port: number, signal?: AbortSignal): Promise<Socket> {
    if (!isPlainHostName(host)) {
        // SEC-21: a line break would end the CONNECT request and start another one
        return Promise.reject(new Error(t('Not a host name: {0}', JSON.stringify(host))))
    }
    return new Promise((resolve, reject) => {
        const sock = netConnect(proxy.port, proxy.host)
        let buf = Buffer.alloc(0)
        let stage: 'connect' | 'greeting' | 'reply' = 'connect'
        let settled = false

        const done = (err?: Error) => {
            if (settled) {
                return
            }
            settled = true
            sock.off('data', onData)
            signal?.removeEventListener('abort', onAbort)
            if (err) {
                sock.destroy()
                reject(err)
            } else {
                // Our 'data' listener put the socket in flowing mode; pause it so the SSH banner the server
                // sends right away waits for ssh2 (which attaches its listener and resumes later).
                sock.pause()
                if (buf.length) {
                    sock.unshift(buf)
                }
                resolve(sock)
            }
        }
        const onAbort = () => done(new CancelledError(t('Connection cancelled')))
        signal?.addEventListener('abort', onAbort, { once: true })

        const where = t('{0} proxy {1}:{2}', proxy.type, proxy.host, proxy.port)
        const onData = (d: Buffer) => {
            buf = Buffer.concat([buf, d])
            try {
                if (proxy.type === 'socks5') {
                    if (stage === 'greeting') {
                        if (buf.length < 2) {
                            return
                        }
                        if (buf[0] !== 0x05) {
                            throw new Error(t('{0} is not a SOCKS5 proxy', where))
                        }
                        if (buf[1] !== 0x00) {
                            throw new Error(t('{0} requires authentication (proxies with username/password authentication are not supported yet)', where))
                        }
                        buf = buf.subarray(2)
                        stage = 'reply'
                        sock.write(socks5ConnectRequest(host, port))
                    }
                    if (stage === 'reply') {
                        const len = socks5ReplyLength(buf)
                        if (!len) {
                            return
                        }
                        if (buf[1] !== 0x00) {
                            throw new Error(t('{0} could not connect to {1}:{2}: {3}', where, host, port, socksError(buf[1]) ?? t('code {0}', buf[1])))
                        }
                        buf = buf.subarray(len)
                        done()
                    }
                } else {
                    const res = httpConnectResponse(buf)
                    if (!res) {
                        return
                    }
                    if (res.status !== 200) {
                        throw new Error(t('{0} refused the connection to {1}:{2}: {3} {4}', where, host, port, res.status, res.statusText) +
                            (res.status === 407 ? ` ${t('(proxies that require authentication are not supported yet)')}` : ''))
                    }
                    buf = buf.subarray(res.headerLength)
                    done()
                }
            } catch (e) {
                done(e as Error)
            }
        }

        sock.once('connect', () => {
            sock.on('data', onData)
            if (proxy.type === 'socks5') {
                stage = 'greeting'
                sock.write(Buffer.from([0x05, 0x01, 0x00]))
            } else {
                const target = `${host.includes(':') ? `[${host}]` : host}:${port}`
                stage = 'reply'
                sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
            }
        })
        sock.once('error', e => done(new Error(t('Cannot connect to {0}: {1}', where, e.message), { cause: e })))
        sock.once('close', () => done(new Error(t('{0} closed the connection ({1})', where, stage))))
    })
}
