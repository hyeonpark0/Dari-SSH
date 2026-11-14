/**
 * Minimal SOCKS5 server side for dynamic forwarding (FWD-04): no authentication, CONNECT only,
 * IPv4 / domain / IPv6 targets (RFC 1928). Each accepted request is handed to `open`, which
 * returns a stream through the SSH connection.
 */
import { Socket } from 'net'
import { Duplex } from 'stream'

export const SOCKS_REPLY = {
    SUCCEEDED: 0x00,
    GENERAL_FAILURE: 0x01,
    CONNECTION_REFUSED: 0x05,
    COMMAND_NOT_SUPPORTED: 0x07,
    ADDRESS_TYPE_NOT_SUPPORTED: 0x08,
} as const

/** Pipes two streams both ways and tears both down when either side closes or errors. */
export function pipeBoth (a: Duplex, b: Duplex, onClose?: () => void): void {
    let done = false
    const finish = () => {
        if (done) {
            return
        }
        done = true
        a.destroy()
        b.destroy()
        onClose?.()
    }
    a.on('error', finish)
    b.on('error', finish)
    a.on('close', finish)
    b.on('close', finish)
    a.pipe(b)
    b.pipe(a)
}

function ipv6 (b: Buffer): string {
    const groups: string[] = []
    for (let i = 0; i < 16; i += 2) {
        groups.push(b.readUInt16BE(i).toString(16))
    }
    return groups.join(':')
}

export function handleSocks5Connection (
    sock: Socket,
    open: (host: string, port: number) => Promise<Duplex>,
    onPiped: (closed: Promise<void>) => void,
): void {
    let buf = Buffer.alloc(0)
    let stage: 'greeting' | 'request' | 'connecting' = 'greeting'

    const reply = (code: number) => {
        sock.end(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
    }

    const onData = (d: Buffer) => {
        buf = Buffer.concat([buf, d])
        step()
    }

    const step = () => {
        if (stage === 'greeting') {
            if (buf.length < 2) {
                return
            }
            if (buf[0] !== 0x05) {
                sock.destroy() // SOCKS4 or garbage
                return
            }
            const n = buf[1]
            if (buf.length < 2 + n) {
                return
            }
            const methods = buf.subarray(2, 2 + n)
            buf = buf.subarray(2 + n)
            if (!methods.includes(0x00)) {
                sock.end(Buffer.from([0x05, 0xff]))
                return
            }
            sock.write(Buffer.from([0x05, 0x00]))
            stage = 'request'
        }
        if (stage === 'request') {
            if (buf.length < 4) {
                return
            }
            if (buf[0] !== 0x05) {
                sock.destroy()
                return
            }
            const cmd = buf[1]
            const atyp = buf[3]
            let host: string
            let offset: number
            if (atyp === 0x01) {
                if (buf.length < 10) {
                    return
                }
                host = [...buf.subarray(4, 8)].join('.')
                offset = 8
            } else if (atyp === 0x03) {
                if (buf.length < 5 || buf.length < 5 + buf[4] + 2) {
                    return
                }
                host = buf.subarray(5, 5 + buf[4]).toString('utf8')
                offset = 5 + buf[4]
            } else if (atyp === 0x04) {
                if (buf.length < 22) {
                    return
                }
                host = ipv6(buf.subarray(4, 20))
                offset = 20
            } else {
                reply(SOCKS_REPLY.ADDRESS_TYPE_NOT_SUPPORTED)
                return
            }
            const port = buf.readUInt16BE(offset)
            const early = buf.subarray(offset + 2)
            if (cmd !== 0x01) {
                reply(SOCKS_REPLY.COMMAND_NOT_SUPPORTED)
                return
            }
            stage = 'connecting'
            sock.off('data', onData)
            sock.pause()
            open(host, port).then(channel => {
                if (sock.destroyed) {
                    channel.destroy()
                    return
                }
                sock.write(Buffer.from([0x05, SOCKS_REPLY.SUCCEEDED, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
                if (early.length) {
                    channel.write(early)
                }
                onPiped(new Promise<void>(resolve => pipeBoth(sock, channel, resolve)))
                sock.resume()
            }, () => reply(SOCKS_REPLY.CONNECTION_REFUSED))
        }
    }

    sock.on('data', onData)
    sock.on('error', () => sock.destroy())
}
