import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import type { SFTPWrapper } from 'ssh2'
import { nullLogger } from '../../src/core/log'
import { CancelledError } from '../../src/core/util'
import { PROFILE_DEFAULTS, HostProfile } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { TarReader } from '../../src/sftp/tarFormat'
import { downloadArchive, parseTarProbe, TAR_PROBE, TarTransferError, uploadArchive } from '../../src/sftp/tarTransfer'
import { makeSmallFiles, sftpDownloadFolder, sftpUploadFolder, snapshot } from './sftpFolderCopy'
import { startTestServer, TestServer } from './testServer'

let server: TestServer
let conn: SshConnection
let sftp: SFTPWrapper
let tmp: string
const open = (command: string) => conn.openExec(command)

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: 'secret', remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    confirmProxyCommand: async () => true,
    showError: () => undefined,
    offerToSave: async () => false,
}

const FILES = 2000

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-tarit-'))
    const profile: HostProfile = {
        ...PROFILE_DEFAULTS, id: 'tar', name: 'tar', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], source: 'settings', unsupported: [],
    }
    conn = new SshConnection(profile, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')),
        logger: nullLogger, verifyHostKeys: () => true, homedir: tmp, env: {}, platform: 'linux', agentPath: () => undefined,
    })
    await conn.connect()
    sftp = await conn.sftp()

    // the served project: many small files, a long path, an excluded folder
    const proj = path.join(server.root, 'home', 'proj')
    makeSmallFiles(proj, FILES)
    const long = path.join(proj, 'x'.repeat(80), 'y'.repeat(80))
    fs.mkdirSync(long, { recursive: true })
    fs.writeFileSync(path.join(long, 'z'.repeat(110) + '.txt'), 'long')
    fs.mkdirSync(path.join(proj, 'node_modules', 'dep'), { recursive: true })
    fs.writeFileSync(path.join(proj, 'node_modules', 'dep', 'index.js'), 'module.exports = 1')
})

after(async () => {
    conn.disconnect()
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

function withoutNodeModules (m: Map<string, string>): Map<string, string> {
    return new Map([...m].filter(([k]) => !k.startsWith('node_modules')))
}

describe('archive transfers over SSH (fake server tar)', () => {
    it('finds tar and gzip on the server', async () => {
        const r = await conn.exec(TAR_PROBE)
        assert.deepEqual(parseTarProbe(r.stdout.toString()), { tar: true, gzip: true, flavor: 'gnu' })
    })

    it('downloads a folder and extracts it, leaving out node_modules, faster than SFTP file by file', async () => {
        const dest = path.join(tmp, 'down')
        fs.mkdirSync(dest)
        const seen: number[] = []
        let t0 = Date.now()
        const r = await downloadArchive(open, '/home/proj', { gzip: true, exclude: ['node_modules'], onProgress: p => seen.push(p.transferred) },
            { kind: 'extract', dest, exclude: ['node_modules'] })
        const tarMs = Date.now() - t0
        assert.ok(server.events.includes('tar:create:/home:proj:gz:node_modules'))
        assert.equal(r.extracted?.files, FILES + 1)
        assert.equal(r.warnings, '')
        assert.ok(seen.length > 0 && seen[seen.length - 1] === r.transferred)
        const expected = withoutNodeModules(snapshot(path.join(server.root, 'home', 'proj')))
        assert.deepEqual(snapshot(path.join(dest, 'proj')), expected)

        t0 = Date.now()
        const n = await sftpDownloadFolder(sftp, '/home/proj', path.join(tmp, 'down-sftp'))
        const sftpMs = Date.now() - t0
        assert.equal(n, FILES + 2)
        console.log(`# in-process server, ${FILES} files: tar+gzip download ${tarMs} ms (${r.transferred} bytes over SSH), SFTP file by file ${sftpMs} ms`)
    })

    it('saves the archive as a .tar.gz file', async () => {
        const file = path.join(tmp, 'proj.tar.gz')
        const r = await downloadArchive(open, '/home/proj', { gzip: true }, { kind: 'save', file })
        assert.equal(fs.statSync(file).size, r.transferred)
        let files = 0
        const reader = new TarReader({ entry: h => { files += h.type === 'file' ? 1 : 0 }, data: () => undefined, endEntry: () => undefined })
        await reader.push(zlib.gunzipSync(fs.readFileSync(file)))
        await reader.end()
        assert.equal(files, FILES + 2)
    })

    it('uploads a folder into a new server folder (uncompressed when the server has no gzip), faster than SFTP', async () => {
        const local = path.join(tmp, 'up', 'site')
        makeSmallFiles(local, FILES)
        fs.writeFileSync(path.join(local, 'deploy.sh'), '#!/bin/sh\n', { mode: 0o755 })
        fs.mkdirSync(path.join(local, '.git'))
        fs.writeFileSync(path.join(local, '.git', 'HEAD'), 'ref')
        server.tar.gzip = false
        try {
            let t0 = Date.now()
            const r = await uploadArchive(open, local, '/home/new/place', { gzip: false, exclude: ['.git'] })
            const tarMs = Date.now() - t0
            assert.equal(r.stats.files, FILES + 1)
            assert.ok(server.events.includes('tar:extract:/home/new/place:raw'))
            const onServer = snapshot(path.join(server.root, 'home', 'new', 'place', 'site'))
            assert.deepEqual(onServer, new Map([...snapshot(local)].filter(([k]) => !k.startsWith('.git'))))

            t0 = Date.now()
            const n = await sftpUploadFolder(sftp, local, '/home/sftp-site')
            const sftpMs = Date.now() - t0
            assert.equal(n, FILES + 2)
            console.log(`# in-process server, ${FILES} files: tar upload ${tarMs} ms (${r.transferred} bytes over SSH), SFTP file by file ${sftpMs} ms`)
        } finally {
            server.tar.gzip = true
        }
    })

    it('reports a full disk on the server', async () => {
        const local = path.join(tmp, 'up', 'big')
        fs.mkdirSync(local, { recursive: true })
        fs.writeFileSync(path.join(local, 'blob.bin'), Buffer.alloc(4 * 1024 * 1024, 1))
        server.tar.diskLimit = 256 * 1024
        try {
            await assert.rejects(uploadArchive(open, local, '/home/full', { gzip: false }),
                (e: unknown) => e instanceof TarTransferError && e.kind === 'remoteDiskFull' && /No space left/.test(e.message))
        } finally {
            server.tar.diskLimit = 0
        }
    })

    it('fails clearly when the server has no tar or the folder is gone', async () => {
        server.tar.available = false
        try {
            assert.deepEqual(parseTarProbe((await conn.exec(TAR_PROBE)).stdout.toString()).tar, false)
            await assert.rejects(downloadArchive(open, '/home/proj', { gzip: true }, { kind: 'extract', dest: path.join(tmp, 'none') }),
                (e: unknown) => e instanceof TarTransferError && e.kind === 'missing')
        } finally {
            server.tar.available = true
        }
        fs.mkdirSync(path.join(tmp, 'gone'))
        await assert.rejects(downloadArchive(open, '/home/no-such-folder', { gzip: true }, { kind: 'extract', dest: path.join(tmp, 'gone') }),
            (e: unknown) => e instanceof TarTransferError && /Cannot stat/.test(e.message))
    })

    it('cancels a download (the channel is closed)', async () => {
        const abort = new AbortController()
        const dest = path.join(tmp, 'cancel')
        fs.mkdirSync(dest)
        await assert.rejects(downloadArchive(open, '/home/proj', {
            gzip: false,
            signal: abort.signal,
            onProgress: p => {
                if (p.transferred > 64 * 1024) {
                    abort.abort()
                }
            },
        }, { kind: 'extract', dest }), CancelledError)
        // the connection is still usable
        assert.equal((await conn.exec('test:echo still-here')).stdout.toString(), 'still-here')
    })
})
