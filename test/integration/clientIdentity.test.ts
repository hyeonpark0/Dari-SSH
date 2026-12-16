/**
 * DARI-03 against the in-process SSH server: the client names itself in the SSH version string and
 * in GMT_CLIENT, and a server that refuses the variable still runs every channel.
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionDeps, ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { clientId } from '../../src/ssh/clientId'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { startTestServer, TestServer } from './testServer'

const root = path.resolve(__dirname, '../../..')
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version

let server: TestServer
let tmp: string

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: 'secret', remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: () => undefined,
}

function profile (over: Partial<HostProfile>): HostProfile {
    return {
        ...PROFILE_DEFAULTS, id: 'gmt', name: 'gmt', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], readyTimeout: 5000, source: 'settings', unsupported: [], ...over,
    } as HostProfile
}

function deps (ui: ConnectionUi, over: Partial<ConnectionDeps> = {}): ConnectionDeps {
    return {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, `kh_${Math.random()}`)), logger: nullLogger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: 'linux', agentPath: () => undefined, ...over,
    }
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-gmt-'))
})

after(async () => {
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    server.idents.length = 0
    server.envs.length = 0
})

describe('client name (DARI-03)', () => {
    it('puts Dari and the extension version in the SSH version string', async () => {
        const conn = new SshConnection(profile({}), deps(ui, { clientId: () => clientId(version) }))
        await conn.connect()
        try {
            assert.deepEqual(server.idents, [`Dari_${version.replace(/-/g, '_')}`])
        } finally {
            conn.dispose()
        }
    })

    it('sends GMT_CLIENT on shell and exec channels; a server that refuses it still runs them', async () => {
        const conn = new SshConnection(profile({}), deps(ui, { clientId: () => clientId(version) }))
        await conn.connect()
        try {
            const declared = `GMT_CLIENT=dari/${version}`
            // exec (the test server refuses every env request, like sshd without AcceptEnv)
            const r = await conn.exec('test:echo hello')
            assert.equal(r.stdout.toString(), 'hello')
            assert.equal(r.code, 0)
            assert.deepEqual(server.envs, [declared])
            // exec with a PTY (streamed commands)
            const streamed = await conn.openExec('test:echo streamed', { pty: { cols: 80, rows: 24 } })
            const out = await new Promise<string>(resolve => {
                let text = ''
                streamed.on('data', (d: Buffer) => { text += d.toString() })
                streamed.on('close', () => resolve(text))
            })
            assert.equal(out, 'streamed')
            // shell
            const shell = await conn.openShell({ term: 'xterm-256color', cols: 80, rows: 24 })
            const first = await new Promise<string>(resolve => shell.once('data', (d: Buffer) => resolve(d.toString())))
            assert.match(first, /^TERM=xterm-256color SIZE=80x24/)
            shell.close()
            assert.deepEqual(server.envs, [declared, declared, declared])
            // SFTP: named by the version string only (no env request that could fail it)
            await conn.sftp()
            assert.equal(server.envs.length, 3)
        } finally {
            conn.dispose()
        }
    })

    it('says nothing when turned off: ssh2\'s version string and no variable', async () => {
        const conn = new SshConnection(profile({}), deps(ui, { clientId: () => undefined }))
        await conn.connect()
        try {
            assert.equal((await conn.exec('test:echo x')).code, 0)
            assert.match(server.idents[0], /^ssh2js/)
            assert.deepEqual(server.envs, [])
        } finally {
            conn.dispose()
        }
    })
})
