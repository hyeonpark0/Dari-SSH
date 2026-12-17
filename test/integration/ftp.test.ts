import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import * as net from 'net'
import { FtpCertificate, FtpCertificateRejected, FtpLogin, FtpLoginError, FtpOpError, FtpRemoteFs, FtpSession, probeCertificate } from '../../src/ftp/ftpSession'
import { SFTP_STATUS } from '../../src/sftp/sftpOps'
import { startFtpServer, TestFtpServer } from './ftpServer'

function login (srv: TestFtpServer, over: Partial<FtpLogin> = {}): FtpLogin {
    return {
        host: '127.0.0.1',
        port: srv.port,
        protocol: 'ftp',
        user: 'ftpuser',
        password: 'ftppass',
        // CI runners (Windows above all) can take seconds for a TLS data connection
        timeoutMs: 30000,
        trustCertificate: async () => false,
        ...over,
    }
}

async function code (p: Promise<unknown>): Promise<number | undefined> {
    try {
        await p
    } catch (e) {
        return e instanceof FtpOpError ? e.code : -1
    }
    return undefined
}

describe('FTP hosts: file operations over plain FTP (CONN-35)', () => {
    let srv: TestFtpServer
    const session = new FtpSession()
    let rfs: FtpRemoteFs

    before(async () => {
        srv = await startFtpServer()
        fs.mkdirSync(path.join(srv.root, 'www'))
        fs.writeFileSync(path.join(srv.root, 'www', 'index.html'), '<h1>hi</h1>')
        await session.connect(login(srv))
        rfs = new FtpRemoteFs(session)
    })
    after(async () => {
        session.close()
        await srv.close()
        fs.rmSync(srv.root, { recursive: true, force: true })
    })

    it('lists, stats and reads', async () => {
        assert.equal(rfs.kind, 'ftp')
        assert.equal(await rfs.realpath('.'), '/')
        const root = await rfs.list('/')
        assert.deepEqual(root.map(e => [e.name, e.stat.kind]), [['www', 'directory']])
        const st = await rfs.stat('/www/index.html')
        assert.equal(st.kind, 'file')
        assert.equal(st.size, 11)
        assert.ok(Math.abs(st.mtimeMs - Date.now()) < 3 * 60 * 1000, `mtime from the LIST line: ${new Date(st.mtimeMs).toISOString()}`)
        assert.equal((await rfs.stat('/')).kind, 'directory')
        assert.equal((await rfs.readFile('/www/index.html')).toString(), '<h1>hi</h1>')
    })

    it('writes, makes folders, renames and removes', async () => {
        assert.equal(await rfs.writeFile('/www/new file.txt', Buffer.from('한글 ok')), 'in-place')
        assert.equal(fs.readFileSync(path.join(srv.root, 'www', 'new file.txt'), 'utf8'), '한글 ok')
        await rfs.writeFile('/www/new file.txt', Buffer.from('second'))
        assert.equal((await rfs.readFile('/www/new file.txt')).toString(), 'second')

        await rfs.mkdir('/www/sub')
        assert.equal(await code(rfs.mkdir('/www/sub')), SFTP_STATUS.FILE_ALREADY_EXISTS)
        await rfs.writeFile('/www/sub/a.txt', Buffer.from('a'))
        assert.ok(await rfs.exists('/www/sub/a.txt'))
        assert.ok(!await rfs.exists('/www/sub/nope.txt'))

        assert.equal(await code(rfs.rename('/www/sub/a.txt', '/www/new file.txt', false)), SFTP_STATUS.FILE_ALREADY_EXISTS)
        await rfs.rename('/www/sub/a.txt', '/www/new file.txt', true)
        assert.equal(fs.readFileSync(path.join(srv.root, 'www', 'new file.txt'), 'utf8'), 'a')
        await rfs.rename('/www/new file.txt', '/www/sub/b.txt', false)

        await rfs.remove('/www/sub', true)
        assert.ok(!fs.existsSync(path.join(srv.root, 'www', 'sub')))
    })

    it('reports missing files as not found', async () => {
        assert.equal(await code(rfs.stat('/www/missing.txt')), SFTP_STATUS.NO_SUCH_FILE)
        assert.equal(await code(rfs.stat('/nowhere/missing.txt')), SFTP_STATUS.NO_SUCH_FILE)
        assert.notEqual(await code(rfs.readFile('/www/missing.txt')), undefined)
    })

    it('runs operations one at a time even when many come at once', async () => {
        const results = await Promise.all(Array.from({ length: 12 }, () => rfs.stat('/www/index.html')))
        assert.ok(results.every(r => r.size === 11))
    })

    it('connects again after the server closed the connection', async () => {
        await srv.dropAll()
        await new Promise(r => setTimeout(r, 200))
        assert.equal((await rfs.readFile('/www/index.html')).toString(), '<h1>hi</h1>')
        assert.ok(session.connected)
    })

    it('a wrong password is a login error, and nothing works after close', async () => {
        const other = new FtpSession()
        await assert.rejects(other.connect(login(srv, { password: 'wrong' })), FtpLoginError)
        assert.ok(srv.events.includes('login-refused:ftpuser'))
        session.close()
        assert.equal(await code(rfs.stat('/www')), SFTP_STATUS.NO_CONNECTION)
    })
})

describe('FTP test server', () => {
    it('a data port taken after the server checked it costs one retry, not the timeout', async () => {
        // Another program took the port between ftp-srv's check and its listen
        const taken = net.createServer()
        await new Promise<void>(resolve => taken.listen(0, '127.0.0.1', resolve))
        let first = true
        const srv = await startFtpServer({
            pasvPorts: async pick => {
                if (first) {
                    first = false
                    return (taken.address() as net.AddressInfo).port
                }
                return pick()
            },
        })
        const s = new FtpSession()
        try {
            await s.connect(login(srv, { timeoutMs: 10000 }))
            const started = Date.now()
            assert.deepEqual((await new FtpRemoteFs(s).list('/')).map(e => e.name), [])
            assert.ok(!first, 'the taken port was handed out')
            assert.ok(Date.now() - started < 5000, `answered at once (${Date.now() - started} ms)`)
        } finally {
            s.close()
            taken.close()
            await srv.close()
            fs.rmSync(srv.root, { recursive: true, force: true })
        }
    })
})

describe('FTP hosts: FTPS certificates (CONN-35)', () => {
    for (const tls of ['explicit', 'implicit'] as const) {
        it(`${tls} TLS: an untrusted certificate is asked about before the password goes out`, async () => {
            const srv = await startFtpServer({ tls })
            const protocol = tls === 'explicit' ? 'ftps' : 'ftps-implicit'
            try {
                // Declined: no login was tried
                let asked: FtpCertificate | undefined
                const declined = new FtpSession()
                await assert.rejects(declined.connect(login(srv, {
                    protocol,
                    trustCertificate: async c => {
                        asked = c
                        return false
                    },
                })), FtpCertificateRejected)
                assert.ok(asked, 'asked about the certificate')
                assert.match(asked.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
                assert.match(asked.subject, /CN=ftp\.test/)
                assert.ok(asked.reason, 'says why it is not trusted')
                assert.ok(!srv.events.some(e => e.startsWith('login')), 'no password was sent')

                // Trusted: works, files over the encrypted data connection too
                const s = new FtpSession()
                await s.connect(login(srv, { protocol, trustCertificate: async () => true }))
                const rfs = new FtpRemoteFs(s)
                await rfs.writeFile('/secret.txt', Buffer.from('over TLS'))
                assert.equal((await rfs.readFile('/secret.txt')).toString(), 'over TLS')
                assert.deepEqual((await rfs.list('/')).map(e => e.name), ['secret.txt'])
                s.close()
            } finally {
                await srv.close()
                fs.rmSync(srv.root, { recursive: true, force: true })
            }
        })
    }

    for (const tls of ['explicit', 'implicit'] as const) {
        it(`${tls} TLS: the certificate is fetched again without logging in (SEC-29)`, async () => {
            const srv = await startFtpServer({ tls })
            try {
                const { cert, trusted } = await probeCertificate({ host: '127.0.0.1', port: srv.port, protocol: tls === 'explicit' ? 'ftps' : 'ftps-implicit', timeoutMs: 10000 })
                assert.equal(trusted, false, 'self-signed')
                assert.equal(cert.fingerprint, new crypto.X509Certificate(srv.cert!.cert).fingerprint256)
                assert.match(cert.subject, /CN=ftp\.test/)
                assert.deepEqual(srv.events, [], 'no user name or password was sent')
            } finally {
                await srv.close()
                fs.rmSync(srv.root, { recursive: true, force: true })
            }
        })
    }
})
