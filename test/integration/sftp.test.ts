import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { SFTPWrapper } from 'ssh2'
import { nullLogger } from '../../src/core/log'
import { PROFILE_DEFAULTS, HostProfile } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import * as ops from '../../src/sftp/sftpOps'
import { startTestServer, TestServer } from './testServer'

let server: TestServer
let conn: SshConnection
let sftp: SFTPWrapper
let tmp: string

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

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-sftp-'))
    const profile: HostProfile = {
        ...PROFILE_DEFAULTS, id: 'sftp', name: 'sftp', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], source: 'settings', unsupported: [],
    }
    conn = new SshConnection(profile, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh')),
        logger: nullLogger, verifyHostKeys: () => true, homedir: tmp, env: {}, platform: 'linux', agentPath: () => undefined,
    })
    await conn.connect()
    sftp = await conn.sftp()
})

after(async () => {
    conn.disconnect()
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

const local = (p: string) => path.join(server.root, ...p.split('/').filter(Boolean))

describe('sftp operations', () => {
    it('shares one SFTP session per connection', async () => {
        assert.equal(await conn.sftp(), sftp)
    })

    it('resolves the home directory', async () => {
        assert.equal(await ops.realpath(sftp, '.'), '/home')
    })

    it('creates a new file with safeWriteFile and reads it back (UTF-8)', async () => {
        const mode = await ops.safeWriteFile(sftp, '/home/new.txt', Buffer.from('안녕하세요\n'))
        assert.equal(mode, 'atomic')
        assert.equal((await ops.readFile(sftp, '/home/new.txt')).toString('utf8'), '안녕하세요\n')
        const leftovers = fs.readdirSync(local('/home')).filter(f => f.includes('dari-'))
        assert.deepEqual(leftovers, [], 'no temp files left behind')
    })

    it('overwrites an existing file atomically (rename fallback when posix-rename is missing)', async () => {
        fs.writeFileSync(local('/home/conf.ini'), 'old')
        if (process.platform !== 'win32') {
            fs.chmodSync(local('/home/conf.ini'), 0o640)
        }
        await ops.safeWriteFile(sftp, '/home/conf.ini', Buffer.from('new content'))
        assert.equal(fs.readFileSync(local('/home/conf.ini'), 'utf8'), 'new content')
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(local('/home/conf.ini')).mode & 0o777, 0o640, 'permissions preserved')
        }
    })

    it('lists a directory with kinds and sizes', async () => {
        fs.mkdirSync(local('/home/dir'))
        fs.writeFileSync(local('/home/dir/a.txt'), '12345')
        fs.mkdirSync(local('/home/dir/sub'))
        const list = await ops.listDirectory(sftp, '/home/dir')
        const byName = Object.fromEntries(list.map(e => [e.name, e.stat]))
        assert.equal(byName['a.txt'].kind, 'file')
        assert.equal(byName['a.txt'].size, 5)
        assert.equal(byName.sub.kind, 'directory')
        assert.equal(list.length, 2)
    })

    it('stat reports missing files with the NO_SUCH_FILE code', async () => {
        await assert.rejects(ops.statPath(sftp, '/home/nope'), (e: unknown) => ops.sftpErrorCode(e) === ops.SFTP_STATUS.NO_SUCH_FILE)
        assert.equal(await ops.exists(sftp, '/home/nope'), false)
    })

    it('creates and recursively removes a directory tree', async () => {
        await ops.mkdir(sftp, '/home/tree')
        await ops.mkdir(sftp, '/home/tree/a')
        await ops.safeWriteFile(sftp, '/home/tree/a/f.txt', Buffer.from('x'))
        await assert.rejects(ops.remove(sftp, '/home/tree', false))
        await ops.remove(sftp, '/home/tree', true)
        assert.equal(fs.existsSync(local('/home/tree')), false)
    })

    it('renames with and without replacing', async () => {
        await ops.safeWriteFile(sftp, '/home/r1', Buffer.from('1'))
        await ops.safeWriteFile(sftp, '/home/r2', Buffer.from('2'))
        await assert.rejects(ops.renameNoReplace(sftp, '/home/r1', '/home/r2'))
        await ops.renameReplacing(sftp, '/home/r1', '/home/r2')
        assert.equal(fs.readFileSync(local('/home/r2'), 'utf8'), '1')
        assert.equal(fs.existsSync(local('/home/r1')), false)
    })
})
