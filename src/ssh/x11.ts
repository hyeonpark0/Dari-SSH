/**
 * TERM-24: X11 forwarding helpers — where the local X server is, its auth cookie, and OpenSSH's
 * fake-cookie scheme: the server only ever sees a random cookie; when a remote X client connects,
 * its setup packet must carry that fake cookie, which is then replaced by the real one (or by no
 * auth at all when no real cookie is known, for X servers with access control off, e.g. VcXsrv -ac).
 * No `vscode` import (unit tested).
 */
import { execFile } from 'child_process'
import { randomBytes } from 'crypto'

export type X11Target = { kind: 'tcp', host: string, port: number } | { kind: 'unix', path: string }

export interface X11Display {
    /** As configured, e.g. ":0", "localhost:10.0" */
    text: string
    display: number
    screen: number
    target: X11Target
}

export const MIT_COOKIE = 'MIT-MAGIC-COOKIE-1'

/** DISPLAY as X clients understand it: [host]:display[.screen], "unix:0", or a socket path (macOS XQuartz). */
export function parseDisplay (text: string, platform: NodeJS.Platform): X11Display | undefined {
    const value = text.trim()
    const m = /^(.*):(\d+)(?:\.(\d+))?$/.exec(value)
    if (!m) {
        return undefined
    }
    const host = m[1]
    const display = Number(m[2])
    const screen = m[3] === undefined ? 0 : Number(m[3])
    if (host.startsWith('/')) {
        // launchd socket (XQuartz): the whole value is the socket path
        return { text: value, display, screen, target: { kind: 'unix', path: value } }
    }
    if ((host === '' || host === 'unix') && platform !== 'win32') {
        return { text: value, display, screen, target: { kind: 'unix', path: `/tmp/.X11-unix/X${display}` } }
    }
    const tcpHost = host === '' || host === 'unix' ? 'localhost' : host.replace(/^\[(.*)\]$/, '$1')
    if (6000 + display > 65535) {
        return undefined
    }
    return { text: value, display, screen, target: { kind: 'tcp', host: tcpHost, port: 6000 + display } }
}

/** $DISPLAY, or the usual place of a local X server (VcXsrv/Xming listen on TCP 6000 on Windows). */
export function defaultDisplay (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
    return env.DISPLAY || (platform === 'win32' ? 'localhost:0.0' : ':0')
}

/** Cookie of the first MIT-MAGIC-COOKIE-1 line of `xauth list <display>` */
export function parseXauthList (output: string): Buffer | undefined {
    for (const line of output.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/)
        if (parts.length >= 3 && parts[1] === MIT_COOKIE && /^[0-9a-f]+$/i.test(parts[2]) && parts[2].length % 2 === 0) {
            return Buffer.from(parts[2], 'hex')
        }
    }
    return undefined
}

/** Real cookie of the local X server from `xauth` (not available on Windows, usually). */
export function readXauthCookie (display: string, timeoutMs = 3000): Promise<Buffer | undefined> {
    return new Promise(resolve => {
        execFile('xauth', ['list', display], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
            resolve(err ? undefined : parseXauthList(String(stdout)))
        })
    })
}

export function fakeCookie (): Buffer {
    return randomBytes(16)
}

const pad4 = (n: number): number => (n + 3) & ~3

export type SetupResult =
    | { kind: 'more' }
    | { kind: 'reject', reason: string }
    | { kind: 'ok', data: Buffer }

/**
 * Checks the connection setup packet a remote X client sends and swaps the fake cookie for the
 * real one. Feed it data until it returns 'ok' (the bytes to send to the X server, including
 * anything after the setup packet) or 'reject'.
 */
export class X11SetupRewriter {
    private buffered = Buffer.alloc(0)

    constructor (private readonly fake: Buffer, private readonly real: Buffer | undefined) { }

    feed (chunk: Buffer): SetupResult {
        this.buffered = Buffer.concat([this.buffered, chunk])
        const b = this.buffered
        if (b.length < 12) {
            return { kind: 'more' }
        }
        const order = b[0]
        if (order !== 0x42 && order !== 0x6c) {
            return { kind: 'reject', reason: 'not an X11 connection setup' }
        }
        const big = order === 0x42
        const u16 = (at: number): number => (big ? b.readUInt16BE(at) : b.readUInt16LE(at))
        const nameLen = u16(6)
        const dataLen = u16(8)
        const total = 12 + pad4(nameLen) + pad4(dataLen)
        if (b.length < total) {
            return { kind: 'more' }
        }
        const name = b.subarray(12, 12 + nameLen).toString('latin1')
        const data = b.subarray(12 + pad4(nameLen), 12 + pad4(nameLen) + dataLen)
        if (name !== MIT_COOKIE || !data.equals(this.fake)) {
            // Like OpenSSH: only clients that got the cookie from this session may use the display
            return { kind: 'reject', reason: 'X11 connection uses an unknown authentication cookie' }
        }
        const authName = this.real ? Buffer.from(MIT_COOKIE, 'latin1') : Buffer.alloc(0)
        const authData = this.real ?? Buffer.alloc(0)
        const header = Buffer.from(b.subarray(0, 12))
        const w16 = (at: number, v: number): void => {
            if (big) {
                header.writeUInt16BE(v, at)
            } else {
                header.writeUInt16LE(v, at)
            }
        }
        w16(6, authName.length)
        w16(8, authData.length)
        const padded = (buf: Buffer): Buffer => Buffer.concat([buf, Buffer.alloc(pad4(buf.length) - buf.length)])
        return { kind: 'ok', data: Buffer.concat([header, padded(authName), padded(authData), b.subarray(total)]) }
    }
}
