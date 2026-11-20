/**
 * In-process FTP / FTPS server for tests (ftp-srv): files are served from a temporary folder, "/"
 * is its root. Logins: the `users` map (name → password). `events` records `login:<user>` and
 * `login-refused:<user>` so a test can tell whether a password was ever sent.
 */
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { makeCert, TestCert } from './testCert'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const FtpSrv = require('ftp-srv') as new (options: Record<string, unknown>) => FtpSrvInstance

interface FtpSrvInstance {
    on (event: 'login', handler: (data: { username: string, password: string }, resolve: (r: { root: string }) => void, reject: (e: Error) => void) => void): void
    listen (): Promise<unknown>
    close (): Promise<unknown>
    connections: Record<string, { close (): Promise<unknown> }>
}

export interface TestFtpServer {
    port: number
    root: string
    events: string[]
    cert?: TestCert
    /** Closes every client connection, like a server's idle timeout */
    dropAll (): Promise<void>
    close (): Promise<void>
}

const quiet: Record<string, unknown> = {}
for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
    quiet[level] = () => undefined
}
quiet.child = () => quiet

function freePort (): Promise<number> {
    return new Promise((resolve, reject) => {
        const s = net.createServer()
        s.once('error', reject)
        s.listen(0, '127.0.0.1', () => {
            const port = (s.address() as net.AddressInfo).port
            s.close(() => resolve(port))
        })
    })
}

/** `port`: listen there again (e.g. the same server with a new certificate); a free port by default */
export async function startFtpServer (opts: { tls?: 'explicit' | 'implicit', users?: Record<string, string>, root?: string, port?: number } = {}): Promise<TestFtpServer> {
    const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dari-ftp-'))
    const users = opts.users ?? { ftpuser: 'ftppass' }
    const events: string[] = []
    const port = opts.port ?? await freePort()
    const pasvBase = 40000 + Math.floor(Math.random() * 200) * 100
    const cert = opts.tls ? makeCert({ cn: 'ftp.test', altNames: ['ftp.test'], notAfter: Date.now() + 86400000 }) : undefined
    const server = new FtpSrv({
        url: `${opts.tls === 'implicit' ? 'ftps' : 'ftp'}://127.0.0.1:${port}`,
        pasv_url: '127.0.0.1',
        pasv_min: pasvBase,
        pasv_max: pasvBase + 99,
        anonymous: false,
        greeting: 'Dari test FTP',
        log: quiet,
        tls: cert ? { key: cert.key, cert: cert.cert } : false,
    })
    server.on('login', ({ username, password }, resolve, reject) => {
        if (users[username] !== undefined && users[username] === password) {
            events.push(`login:${username}`)
            resolve({ root })
        } else {
            events.push(`login-refused:${username}`)
            reject(new Error('Login incorrect'))
        }
    })
    await server.listen()
    return {
        port,
        root,
        events,
        cert,
        dropAll: async () => {
            await Promise.all(Object.values(server.connections).map(c => c.close().catch(() => undefined)))
        },
        close: async () => {
            await server.close().catch(() => undefined)
        },
    }
}
