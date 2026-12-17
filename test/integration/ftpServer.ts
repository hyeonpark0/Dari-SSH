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

interface FtpSrvConnection {
    close (): Promise<unknown>
    reply (status: number, message: string): Promise<unknown>
    connector?: { dataServer?: net.Server }
}

interface FtpSrvInstance {
    on (event: 'login', handler: (data: { username: string, password: string }, resolve: (r: { root: string }) => void, reject: (e: Error) => void) => void): void
    on (event: 'client-error', handler: (data: { connection: FtpSrvConnection, context: string, error: NodeJS.ErrnoException }) => void): void
    listen (): Promise<unknown>
    close (): Promise<unknown>
    connections: Record<string, FtpSrvConnection>
    /** ftp-srv's pick of the next passive data port */
    getNextPasvPort: () => Promise<number>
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

/**
 * `port`: listen there again (e.g. the same server with a new certificate); a free port by default.
 * `pasvPorts`: replaces ftp-srv's pick of passive data ports (tests of a port taken meanwhile).
 */
export async function startFtpServer (opts: { tls?: 'explicit' | 'implicit', users?: Record<string, string>, root?: string, port?: number, pasvPorts?: (pick: () => Promise<number>) => Promise<number> } = {}): Promise<TestFtpServer> {
    const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dari-ftp-'))
    const users = opts.users ?? { ftpuser: 'ftppass' }
    const events: string[] = []
    const port = opts.port ?? await freePort()
    // Passive data ports below every OS's ephemeral range (Linux 32768-60999, Windows and macOS
    // 49152-65535): ftp-srv checks a port is free, closes it and listens again, and an outgoing
    // connection given that port in between used to leave the client waiting for its timeout
    const pasvBase = 20000 + Math.floor(Math.random() * 120) * 100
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
    // ftp-srv answers EPSV / PASV only once the data server listens, and a listen that fails is only
    // reported here: answer it, so the client tries again (another port) instead of timing out
    server.on('client-error', ({ connection, context, error }) => {
        if (context === 'dataServer' && !connection.connector?.dataServer?.listening) {
            void connection.reply(425, `Cannot open the data connection: ${error.code ?? error.message}`).catch(() => undefined)
        }
    })
    if (opts.pasvPorts) {
        const pick = server.getNextPasvPort
        server.getNextPasvPort = () => opts.pasvPorts!(pick)
    }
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
