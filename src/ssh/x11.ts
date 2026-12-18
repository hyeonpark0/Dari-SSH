/**
 * TERM-24: X11 forwarding helpers — where the local X server is, its auth cookie, and OpenSSH's
 * fake-cookie scheme: the server only ever sees a random cookie; when a remote X client connects,
 * its setup packet must carry that fake cookie, which is then replaced by the real one (or by no
 * auth at all when no real cookie is known, for X servers with access control off, e.g. VcXsrv -ac).
 * No `vscode` import (unit tested).
 */
import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { connect as netConnect } from 'net'
import type { ClientChannel } from 'ssh2'
import { t } from '../core/l10n'
import { Logger } from '../core/log'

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

/** X11 forwarding state of one connection (the fake cookie the server knows) */
export interface X11Session {
    display: X11Display
    fake: Buffer
    real?: Buffer
    reportedFailure: boolean
}

export interface X11SessionOptions {
    /** dari.x11Display; $DISPLAY or the platform default when empty */
    display?: string
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    /** Real cookie of the local X server; defaults to running `xauth list` */
    cookie?: (display: string) => Promise<Buffer | undefined>
    /** Progress line for the terminal */
    message: (line: string) => void
    /** Warning line for the terminal */
    warn: (line: string) => void
}

/** TERM-24: display and cookies for X11 forwarding; undefined when the display cannot be used */
export async function createX11Session (o: X11SessionOptions): Promise<X11Session | undefined> {
    const text = o.display || defaultDisplay(o.env, o.platform)
    const display = parseDisplay(text, o.platform)
    if (!display) {
        o.warn(t('X11: cannot understand the display "{0}" (use e.g. localhost:0.0 in dari.x11Display)', text))
        return undefined
    }
    const real = await (o.cookie ?? readXauthCookie)(display.text).catch(() => undefined)
    const session: X11Session = { display, fake: fakeCookie(), real, reportedFailure: false }
    o.message(t('X11 forwarding to {0}', display.text))
    return session
}

/** A remote X client connects: relay it to the local X server, swapping the fake cookie */
export function relayX11 (x: X11Session | undefined, accept: () => ClientChannel, reject: () => void, logger: Logger, showError: (message: string) => void): void {
    if (!x) {
        reject()
        return
    }
    const target = x.display.target
    logger.debug(`X11 connection from the server → ${x.display.text}`)
    const sock = target.kind === 'tcp' ? netConnect(target.port, target.host) : netConnect(target.path)
    sock.once('error', e => {
        sock.destroy()
        reject()
        if (!x.reportedFailure) {
            x.reportedFailure = true
            showError(t('X11: cannot connect to the X server at {0} ({1}). Start an X server (VcXsrv, Xming, XQuartz) or set dari.x11Display.', x.display.text, e.message))
        }
    })
    sock.once('connect', () => {
        sock.removeAllListeners('error')
        const channel = accept()
        const rewriter = new X11SetupRewriter(x.fake, x.real)
        const onSetup = (chunk: Buffer): void => {
            const r = rewriter.feed(chunk)
            logger.debug(`X11 setup ${r.kind} (${chunk.length} bytes)`)
            if (r.kind === 'more') {
                return
            }
            channel.off('data', onSetup)
            if (r.kind === 'reject') {
                logger.warn(`X11 connection refused: ${r.reason}`)
                channel.close()
                sock.destroy()
                return
            }
            sock.write(r.data)
            channel.pipe(sock)
        }
        channel.on('data', onSetup)
        sock.pipe(channel)
        const end = (): void => {
            sock.destroy()
            channel.close()
        }
        sock.on('error', end)
        sock.on('close', end)
        channel.on('close', () => sock.destroy())
    })
}
