/**
 * FTP / FTPS hosts (CONN-35): one control connection per host (basic-ftp), the file operations of
 * the sftp:// file system on top of it. Nothing is installed on the server; it only needs its FTP
 * server.
 *
 * - FTPS checks the server certificate before the password is sent: a certificate the system does
 *   not trust (self-signed, wrong name, expired) is shown to the user once and remembered by its
 *   SHA-256 fingerprint, like an SSH host key.
 * - FTP runs one command at a time on a connection, so operations queue. A connection the server
 *   closed (idle timeout) is opened again for the next operation.
 * - Errors carry the SFTP status codes the file system already maps (not found, no permission,
 *   exists, connection lost).
 *
 * No `vscode` import (tested against an in-process FTP server).
 */
import * as crypto from 'crypto'
import { isIP } from 'net'
import * as path from 'path'
import { Readable, Writable } from 'stream'
import { PeerCertificate, TLSSocket, checkServerIdentity } from 'tls'
import { Client, FileInfo, FileType, FTPError, parseList } from 'basic-ftp'
import type { HostProtocol } from '../config/profile'
import { t } from '../core/l10n'
import type { RemoteEntry, RemoteFs } from '../sftp/remoteFs'
import { RemoteStat, SFTP_STATUS } from '../sftp/sftpOps'

const posix = path.posix

/** A server certificate the system does not trust, as the user sees it */
export interface FtpCertificate {
    subject: string
    issuer: string
    validFrom: string
    validTo: string
    /** SHA-256 of the DER certificate, AA:BB:… */
    fingerprint: string
    /** Why it is not trusted (e.g. self-signed, wrong host name) */
    reason: string
}

export interface FtpLogin {
    host: string
    port: number
    protocol: Exclude<HostProtocol, 'ssh'>
    user: string
    password: string
    timeoutMs: number
    /** Asked for a certificate the system does not trust; true = go on with it */
    trustCertificate (cert: FtpCertificate): Promise<boolean>
}

/** An FTP error with the SFTP status code the file system maps */
export class FtpOpError extends Error {
    constructor (message: string, readonly code: number, readonly ftpCode?: number) {
        super(message)
    }
}

/** The login was refused (530): wrong user or password */
export class FtpLoginError extends Error { }

/** The user did not trust the server certificate */
export class FtpCertificateRejected extends Error { }

/** FTP reply → the SFTP status code the file system maps to a VS Code error */
export function ftpErrorCode (ftpCode: number | undefined, message: string): number {
    if (ftpCode === undefined) {
        return SFTP_STATUS.FAILURE
    }
    if (ftpCode === 421 || ftpCode === 425 || ftpCode === 426) {
        return SFTP_STATUS.CONNECTION_LOST
    }
    if (ftpCode === 553 || ftpCode === 532 || /permission|denied|not allowed|access/i.test(message)) {
        return SFTP_STATUS.PERMISSION_DENIED
    }
    if (/no such|not found|ENOENT|not exist|doesn't exist|does not exist/i.test(message)) {
        return SFTP_STATUS.NO_SUCH_FILE
    }
    if (ftpCode === 550 || ftpCode === 450) {
        return /exist/i.test(message) && !/not exist|doesn't exist|does not exist|no such/i.test(message)
            ? SFTP_STATUS.FILE_ALREADY_EXISTS
            : SFTP_STATUS.NO_SUCH_FILE
    }
    if (ftpCode === 500 || ftpCode === 501 || ftpCode === 502 || ftpCode === 504) {
        return SFTP_STATUS.OP_UNSUPPORTED
    }
    return SFTP_STATUS.FAILURE
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * The time of a LIST line (servers without MLSD): `Nov 18 10:00` (this year, or last year when that
 * would be in the future), `Nov 18  2024`, or DOS `11-18-25  10:00AM`. 0 when not readable.
 */
export function parseListDate (raw: string, now = new Date()): number {
    const unix = /^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{1,2}):(\d{2})|(\d{4}))$/.exec(raw.trim())
    if (unix) {
        const month = MONTHS.indexOf(unix[1].toLowerCase())
        if (month < 0) {
            return 0
        }
        const day = Number(unix[2])
        if (unix[5]) {
            return Date.UTC(Number(unix[5]), month, day)
        }
        let year = now.getUTCFullYear()
        let ms = Date.UTC(year, month, day, Number(unix[3]), Number(unix[4]))
        // "Recent" dates have no year; one more than a day ahead is from last year
        if (ms > now.getTime() + 24 * 3600 * 1000) {
            year--
            ms = Date.UTC(year, month, day, Number(unix[3]), Number(unix[4]))
        }
        return ms
    }
    const dos = /^(\d{2})-(\d{2})-(\d{2,4})\s+(\d{1,2}):(\d{2})\s*([AP]M)?$/i.exec(raw.trim())
    if (dos) {
        let year = Number(dos[3])
        year = year < 100 ? (year < 70 ? 2000 + year : 1900 + year) : year
        const ampm = dos[6]?.toUpperCase()
        const hour = ampm ? (Number(dos[4]) % 12) + (ampm === 'PM' ? 12 : 0) : Number(dos[4])
        return Date.UTC(year, Number(dos[1]) - 1, Number(dos[2]), hour, Number(dos[5]))
    }
    return 0
}

/** A listing entry as the file system's stat */
export function toRemoteStat (f: FileInfo, now = new Date()): RemoteStat {
    const kind = f.type === FileType.Directory ? 'directory' : f.type === FileType.SymbolicLink ? 'symlink' : f.type === FileType.File ? 'file' : 'other'
    const perms = f.permissions
    return {
        kind,
        size: f.size >= 0 ? f.size : 0,
        mtimeMs: f.modifiedAt ? f.modifiedAt.getTime() : parseListDate(f.rawModifiedAt, now),
        // Without UNIX permissions (MLSD without UNIX.mode, Windows servers): writable for the owner
        permissions: perms ? (perms.user << 6) | (perms.group << 3) | perms.world : kind === 'directory' ? 0o755 : 0o644,
    }
}

function certificateOf (socket: TLSSocket, host: string): { cert: FtpCertificate, trusted: boolean } {
    const peer = socket.getPeerCertificate(false) as PeerCertificate
    const reasons: string[] = []
    if (!socket.authorized) {
        reasons.push(String(socket.authorizationError ?? t('not trusted by this computer')))
    }
    if (peer && Object.keys(peer).length && !isIP(host)) {
        const identity = checkServerIdentity(host, peer)
        if (identity) {
            reasons.push(identity.message)
        }
    }
    const name = (n: unknown): string => {
        if (!n || typeof n !== 'object') {
            return ''
        }
        const o = n as Record<string, string | string[]>
        return ['CN', 'O', 'OU'].filter(k => o[k]).map(k => `${k}=${o[k]}`).join(', ')
    }
    const fingerprint = peer?.raw
        ? crypto.createHash('sha256').update(peer.raw).digest('hex').toUpperCase().replace(/(..)(?!$)/g, '$1:')
        : ''
    return {
        cert: {
            subject: name(peer?.subject),
            issuer: name(peer?.issuer),
            validFrom: peer?.valid_from ?? '',
            validTo: peer?.valid_to ?? '',
            fingerprint,
            reason: reasons.join('; '),
        },
        trusted: reasons.length === 0,
    }
}

function tlsOptionsFor (host: string): { host: string, servername?: string, rejectUnauthorized: boolean } {
    return {
        host,
        servername: isIP(host) ? undefined : host,
        // checked by the caller, before the password goes out
        rejectUnauthorized: false,
    }
}

/**
 * SEC-29: the certificate an FTPS server shows, without logging in (TLS handshake, then the
 * connection is closed; no user name or password is sent). Throws when the server sends none.
 */
export async function probeCertificate (target: { host: string, port: number, protocol: 'ftps' | 'ftps-implicit', timeoutMs: number }): Promise<{ cert: FtpCertificate, trusted: boolean }> {
    const client = new Client(target.timeoutMs)
    try {
        if (target.protocol === 'ftps-implicit') {
            await client.connectImplicitTLS(target.host, target.port, tlsOptionsFor(target.host))
        } else {
            await client.connect(target.host, target.port)
            await client.useTLS(tlsOptionsFor(target.host))
        }
        const result = certificateOf(client.ftp.socket as TLSSocket, target.host)
        if (!result.cert.fingerprint) {
            throw new Error(t('The server sent no certificate'))
        }
        return result
    } finally {
        client.close()
    }
}

/**
 * One FTP control connection with its operations queued. `connect` logs in; afterwards operations
 * reopen the connection on their own when the server closed it.
 */
export class FtpSession {
    private client?: Client
    private tail: Promise<unknown> = Promise.resolve()
    private login?: FtpLogin
    /** Folder after login (the user's home on most servers) */
    home = '/'
    private mlst = false
    private closedByUs = false

    get connected (): boolean {
        return !!this.client && !this.client.closed
    }

    /** Connects and logs in; throws FtpLoginError (530), FtpCertificateRejected or a connection error */
    async connect (login: FtpLogin): Promise<void> {
        await this.queue(async () => {
            this.close()
            this.closedByUs = false
            this.client = await this.open(login)
            this.login = login
        })
    }

    private async open (login: FtpLogin): Promise<Client> {
        const client = new Client(login.timeoutMs)
        // The certificate is checked below, before the password goes out
        const tlsOptions = tlsOptionsFor(login.host)
        try {
            if (login.protocol === 'ftps-implicit') {
                await client.connectImplicitTLS(login.host, login.port, tlsOptions)
            } else {
                await client.connect(login.host, login.port)
                if (login.protocol === 'ftps') {
                    await client.useTLS(tlsOptions)
                }
            }
            if (login.protocol !== 'ftp') {
                const { cert, trusted } = certificateOf(client.ftp.socket as TLSSocket, login.host)
                if (!trusted && !await login.trustCertificate(cert)) {
                    throw new FtpCertificateRejected(t('The server certificate was not trusted: {0}', cert.reason))
                }
            }
            try {
                await client.login(login.user, login.password)
            } catch (e) {
                if (e instanceof FTPError && e.code === 530) {
                    throw new FtpLoginError(e.message)
                }
                throw e
            }
            await client.useDefaultSettings()
            this.home = await client.pwd()
            const features = await client.features()
            this.mlst = features.has('MLST')
            return client
        } catch (e) {
            client.close()
            throw e
        }
    }

    close (): void {
        this.closedByUs = true
        this.client?.close()
        this.client = undefined
    }

    /** Runs one operation at a time; reconnects first if the server closed the connection */
    run<T> (op: (client: Client) => Promise<T>): Promise<T> {
        return this.queue(async () => {
            const client = await this.ready()
            try {
                return await op(client)
            } catch (e) {
                if (!client.closed || this.closedByUs || !this.login) {
                    throw toOpError(e)
                }
                // The server dropped the connection (idle timeout): once more on a new one
                this.client = await this.open(this.login)
                try {
                    return await op(this.client)
                } catch (e2) {
                    throw toOpError(e2)
                }
            }
        })
    }

    private async ready (): Promise<Client> {
        if (this.client && !this.client.closed) {
            return this.client
        }
        if (!this.login || this.closedByUs) {
            throw new FtpOpError(t('Not connected'), SFTP_STATUS.NO_CONNECTION)
        }
        this.client = await this.open(this.login)
        return this.client
    }

    private queue<T> (fn: () => Promise<T>): Promise<T> {
        const next = this.tail.then(fn, fn)
        this.tail = next.catch(() => undefined)
        return next
    }

    /** MLST: one entry without listing its folder (RFC 3659); undefined when the server has no MLST */
    async mlstEntry (client: Client, p: string): Promise<FileInfo | undefined> {
        if (!this.mlst) {
            return undefined
        }
        const res = await client.send(`MLST ${p}`)
        const line = res.message.split(/\r?\n/).find(l => /^ \S+=/.test(l))
        return line ? parseList(line.trim())[0] : undefined
    }
}

function toOpError (e: unknown): unknown {
    if (e instanceof FtpOpError || e instanceof FtpLoginError || e instanceof FtpCertificateRejected) {
        return e
    }
    if (e instanceof FTPError) {
        return new FtpOpError(e.message, ftpErrorCode(e.code, e.message), e.code)
    }
    const message = e instanceof Error ? e.message : String(e)
    if (/closed|ECONNRESET|EPIPE|socket hang up|timeout/i.test(message)) {
        return new FtpOpError(message, SFTP_STATUS.CONNECTION_LOST)
    }
    return e
}

/**
 * An absolute server path for `p` (relative paths are in `home`). Never a local path: some servers
 * (Windows) answer PWD with backslashes, which are turned into slashes.
 */
export function ftpPath (home: string, p: string): string {
    const slash = (s: string): string => s.replace(/\\/g, '/')
    const base = slash(home || '/')
    const root = base.startsWith('/') ? base : '/' + base
    const target = slash(p || '.')
    return posix.normalize(target.startsWith('/') ? target : posix.join(root, target)).replace(/(.)\/+$/, '$1')
}

function notFound (p: string): FtpOpError {
    return new FtpOpError(t('{0}: no such file or folder', p), SFTP_STATUS.NO_SUCH_FILE, 550)
}

/** The file operations of sftp:// over an FTP session */
export class FtpRemoteFs implements RemoteFs {
    readonly kind = 'ftp'

    constructor (private readonly session: FtpSession) { }

    private abs (p: string): string {
        return ftpPath(this.session.home, p)
    }

    async stat (p: string): Promise<RemoteStat> {
        const full = this.abs(p)
        if (full === '/') {
            return { kind: 'directory', size: 0, mtimeMs: 0, permissions: 0o755 }
        }
        return this.session.run(async client => {
            const entry = await this.session.mlstEntry(client, full).catch(() => undefined)
            if (entry) {
                return toRemoteStat(entry)
            }
            const parent = posix.dirname(full)
            const name = posix.basename(full)
            let found: FileInfo | undefined
            try {
                found = (await client.list(parent)).find(f => f.name === name)
            } catch (e) {
                // The folder above is missing (or cannot be listed): the entry is not there
                if (e instanceof FTPError && (e.code >= 500 || ftpErrorCode(e.code, e.message) === SFTP_STATUS.NO_SUCH_FILE)) {
                    throw notFound(full)
                }
                throw e
            }
            if (!found) {
                throw notFound(full)
            }
            const stat = toRemoteStat(found)
            if (stat.kind === 'symlink') {
                // A link to a folder can be entered
                stat.targetKind = await client.cd(full).then(() => 'directory' as const, () => 'file' as const)
            }
            return stat
        })
    }

    list (p: string): Promise<RemoteEntry[]> {
        const full = this.abs(p)
        return this.session.run(async client => {
            const now = new Date()
            const entries = await client.list(full)
            return entries
                .filter(f => f.name !== '.' && f.name !== '..')
                .map(f => ({ name: f.name, stat: toRemoteStat(f, now) }))
        })
    }

    readFile (p: string): Promise<Buffer> {
        const full = this.abs(p)
        return this.session.run(async client => {
            const chunks: Buffer[] = []
            const sink = new Writable({
                write (chunk: Buffer, _enc, done) {
                    chunks.push(chunk)
                    done()
                },
            })
            await client.downloadTo(sink, full)
            return Buffer.concat(chunks)
        })
    }

    /** In place: FTP cannot keep the permissions of a file replaced by rename */
    async writeFile (p: string, data: Uint8Array): Promise<'atomic' | 'in-place'> {
        const full = this.abs(p)
        await this.session.run(client => client.uploadFrom(Readable.from([Buffer.from(data)]), full))
        return 'in-place'
    }

    async exists (p: string): Promise<boolean> {
        try {
            await this.stat(p)
            return true
        } catch (e) {
            if (e instanceof FtpOpError && e.code === SFTP_STATUS.NO_SUCH_FILE) {
                return false
            }
            throw e
        }
    }

    async mkdir (p: string): Promise<void> {
        const full = this.abs(p)
        // Some servers answer MKD of an existing folder with success
        if (await this.exists(full)) {
            throw new FtpOpError(t('{0} already exists', full), SFTP_STATUS.FILE_ALREADY_EXISTS, 550)
        }
        await this.session.run(client => client.send(`MKD ${full}`))
    }

    async remove (p: string, recursive: boolean): Promise<void> {
        const full = this.abs(p)
        const st = await this.stat(full)
        await this.session.run(async client => {
            if (st.kind !== 'directory') {
                await client.remove(full)
            } else if (recursive) {
                await client.removeDir(full)
            } else {
                await client.send(`RMD ${full}`)
            }
        })
    }

    async rename (from: string, to: string, overwrite: boolean): Promise<void> {
        const src = this.abs(from)
        const dest = this.abs(to)
        if (await this.exists(dest)) {
            if (!overwrite) {
                throw new FtpOpError(t('{0} already exists', dest), SFTP_STATUS.FILE_ALREADY_EXISTS, 550)
            }
            // Most servers refuse to rename onto an existing file
            await this.remove(dest, true)
        }
        await this.session.run(client => client.rename(src, dest))
    }

    async chmod (p: string, mode: number): Promise<void> {
        const full = this.abs(p)
        await this.session.run(client => client.send(`SITE CHMOD ${(mode & 0o7777).toString(8)} ${full}`))
    }

    async realpath (p: string): Promise<string> {
        return this.abs(p)
    }
}
