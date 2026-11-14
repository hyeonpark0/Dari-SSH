/**
 * Connecting to the SSH server through a SOCKS5 or HTTP CONNECT proxy (CONN-05/06).
 * Tabby: SshTransport.newSocksProxy / newHttpProxy. Host names are resolved by the proxy
 * (SOCKS5 "domain" address type), so internal names work like with `socks5h`.
 */
import { connect as netConnect, isIP, Socket } from 'net'
import { CancelledError } from '../core/util'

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
        return 'proxy 항목이 객체가 아닙니다'
    }
    const r = raw as Record<string, unknown>
    const type = typeof r.type === 'string' ? r.type.toLowerCase() : ''
    if (type !== 'socks5' && type !== 'http') {
        return `proxy.type 값이 올바르지 않습니다: ${String(r.type)} (socks5 / http)`
    }
    const host = typeof r.host === 'string' ? r.host.trim() : ''
    if (!host) {
        return 'proxy.host 가 비어 있습니다'
    }
    const port = typeof r.port === 'number' ? r.port : type === 'socks5' ? 1080 : 8080
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return `proxy.port 값이 올바르지 않습니다: ${String(r.port)}`
    }
    return { type, host, port }
}

const SOCKS_ERRORS: Record<number, string> = {
    1: '프록시 서버 오류',
    2: '프록시 규칙상 허용되지 않음',
    3: '네트워크에 도달할 수 없음',
    4: '호스트에 도달할 수 없음',
    5: '연결 거부',
    6: 'TTL 만료',
    7: '지원하지 않는 명령',
    8: '지원하지 않는 주소 형식',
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
            throw new Error('호스트 이름이 너무 깁니다')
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
        throw new Error(`프록시 응답 형식이 올바르지 않습니다 (주소 형식 ${atyp})`)
    }
    return buf.length >= len ? len : 0
}

/** Parses the status line of an HTTP CONNECT response. Returns the header length when complete. */
export function httpConnectResponse (buf: Buffer): { headerLength: number, status: number, statusText: string } | undefined {
    const end = buf.indexOf('\r\n\r\n')
    if (end < 0) {
        if (buf.length > 16384) {
            throw new Error('프록시 응답 헤더가 너무 깁니다')
        }
        return undefined
    }
    const line = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1')
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(line)
    if (!m) {
        throw new Error(`HTTP 프록시 응답이 올바르지 않습니다: ${line.slice(0, 80)}`)
    }
    return { headerLength: end + 4, status: parseInt(m[1], 10), statusText: m[2] }
}

/**
 * Opens a TCP connection to `host:port` through the proxy. Resolves with a socket positioned after
 * the proxy handshake (any extra bytes already read are pushed back), ready for ssh2's `sock`.
 */
export function connectViaProxy (proxy: ProxySpec, host: string, port: number, signal?: AbortSignal): Promise<Socket> {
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
        const onAbort = () => done(new CancelledError('연결이 취소되었습니다'))
        signal?.addEventListener('abort', onAbort, { once: true })

        const where = `${proxy.type} 프록시 ${proxy.host}:${proxy.port}`
        const onData = (d: Buffer) => {
            buf = Buffer.concat([buf, d])
            try {
                if (proxy.type === 'socks5') {
                    if (stage === 'greeting') {
                        if (buf.length < 2) {
                            return
                        }
                        if (buf[0] !== 0x05) {
                            throw new Error(`${where} 가 SOCKS5 프록시가 아닙니다`)
                        }
                        if (buf[1] !== 0x00) {
                            throw new Error(`${where} 가 인증을 요구합니다 (아이디/비밀번호 인증 프록시는 아직 지원하지 않습니다)`)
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
                            throw new Error(`${where} 에서 ${host}:${port} 로 연결 실패: ${SOCKS_ERRORS[buf[1]] ?? `코드 ${buf[1]}`}`)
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
                        throw new Error(`${where} 가 ${host}:${port} 연결을 거부했습니다: ${res.status} ${res.statusText}` +
                            (res.status === 407 ? ' (인증이 필요한 프록시는 아직 지원하지 않습니다)' : ''))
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
        sock.once('error', e => done(new Error(`${where} 에 연결할 수 없습니다: ${e.message}`, { cause: e })))
        sock.once('close', () => done(new Error(`${where} 가 연결을 닫았습니다 (${stage})`)))
    })
}
