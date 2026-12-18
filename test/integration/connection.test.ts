import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { AgentProtocol, ParsedKey, utils } from 'ssh2'
import { nullLogger } from '../../src/core/log'
import { CancelledError, NeedsUserError } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { authProfilePasswordKey, MemorySecretStore, passphraseKey, passwordKey } from '../../src/config/secrets'
import { loadHostEntry, normalizeAuthProfiles } from '../../src/config/authProfiles'
import { ConnectionDeps, ConnectionUi, HostKeyDecision, HostKeyQuestion, PasswordRetry, SaveOffer, SecretAnswer, SshConnection } from '../../src/ssh/connection'
import { AuthSession } from '../../src/ssh/authSession'
import { ConnectionManager } from '../../src/ssh/connectionManager'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { formatArgv, proxyCommandArgv } from '../../src/ssh/transport'
import { startTestServer, TestServer, keyPair } from './testServer'

export class FakeUi implements ConnectionUi {
    calls: string[] = []
    usernames: (string | undefined)[] = []
    passwords: (SecretAnswer | undefined)[] = []
    passphrases: (SecretAnswer | undefined)[] = []
    kiAnswers: (string[] | undefined)[] = []
    hostKeyDecision: HostKeyDecision = 'trust'
    hostKeyQuestions: HostKeyQuestion[] = []

    async askUsername (): Promise<string | undefined> {
        this.calls.push('username')
        return this.usernames.shift()
    }

    async askPassword (_p: HostProfile, user: string, retry: PasswordRetry): Promise<SecretAnswer | undefined> {
        this.calls.push(`password:${user}:${retry}`)
        return this.passwords.shift()
    }

    async askPassphrase (_p: HostProfile, _keyPath: string, retry: boolean): Promise<SecretAnswer | undefined> {
        this.calls.push(`passphrase:${retry}`)
        return this.passphrases.shift()
    }

    async askKeyboardInteractive (_p: HostProfile, _name: string, _instr: string, prompts: { prompt: string }[]): Promise<string[] | undefined> {
        this.calls.push(`ki:${prompts.map(p => p.prompt).join('|')}`)
        return this.kiAnswers.shift()
    }

    async confirmHostKey (_p: HostProfile, q: HostKeyQuestion): Promise<HostKeyDecision> {
        this.calls.push(`hostkey:${q.status}`)
        this.hostKeyQuestions.push(q)
        return this.hostKeyDecision
    }

    proxyCommands: string[] = []
    allowProxy = true
    /** Commands approved before (isProxyCommandApproved) */
    approvedProxy: string[] = []
    errors: string[] = []

    async confirmProxyCommand (_p: HostProfile, command: string): Promise<boolean> {
        this.proxyCommands.push(command)
        return this.allowProxy
    }

    isProxyCommandApproved (command: string): boolean {
        return this.approvedProxy.includes(command)
    }

    showError (message: string): void {
        this.errors.push(message)
    }

    offers: SaveOffer[] = []
    acceptOffers = false

    async offerToSave (_p: HostProfile, offer: SaveOffer): Promise<boolean> {
        this.offers.push(offer)
        return this.acceptOffers
    }

    forgetQuestions: { label: string, sharedBy?: string }[] = []
    forgetPassword = true

    async confirmForgetPassword (_p: HostProfile, q: { label: string, sharedBy?: string }): Promise<boolean> {
        this.forgetQuestions.push(q)
        return this.forgetPassword
    }
}

async function until (check: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
        if (await check()) {
            return
        }
        await new Promise(r => setTimeout(r, 10))
    }
    throw new Error(`timed out: ${what}`)
}

let server: TestServer
let tmp: string

function profile (over: Partial<HostProfile>): HostProfile {
    return {
        ...PROFILE_DEFAULTS,
        id: 'test',
        name: 'test',
        host: '127.0.0.1',
        port: server.port,
        privateKeys: [],
        readyTimeout: 5000,
        source: 'settings',
        unsupported: [],
        ...over,
    } as HostProfile
}

function deps (ui: FakeUi, secrets = new MemorySecretStore(), knownHostsFile = path.join(tmp, `known_hosts_${Math.random()}`)): ConnectionDeps {
    return {
        ui,
        secrets,
        knownHosts: new KnownHostsStore(knownHostsFile),
        logger: nullLogger,
        verifyHostKeys: () => true,
        homedir: path.join(tmp, 'emptyhome'), // no default ~/.ssh keys
        env: {},
        platform: 'linux', // skip Windows agent pipe detection on the test machine
        agentPath: () => undefined,
    }
}

async function connect (p: HostProfile, d: ConnectionDeps): Promise<SshConnection> {
    const c = new SshConnection(p, d)
    await c.connect()
    return c
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-client-'))
})

after(async () => {
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    server.events.length = 0
})

describe('host key verification', () => {
    it('asks for an unknown key, stores it on trust, and does not ask again', async () => {
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const khFile = path.join(tmp, 'kh_trust')
        const d = deps(ui, new MemorySecretStore(), khFile)
        const c = await connect(profile({ user: 'pw', auth: 'password' }), d)
        c.disconnect()
        assert.deepEqual(ui.calls.filter(x => x.startsWith('hostkey')), ['hostkey:unknown'])
        assert.match(ui.hostKeyQuestions[0].fingerprint, /^SHA256:/)
        const line = fs.readFileSync(khFile, 'utf8')
        assert.ok(line.startsWith(`[127.0.0.1]:${server.port} ssh-ed25519 `), line)

        const ui2 = new FakeUi()
        ui2.passwords.push({ value: 'secret', remember: false })
        const c2 = await connect(profile({ user: 'pw', auth: 'password' }), deps(ui2, new MemorySecretStore(), khFile))
        c2.disconnect()
        assert.equal(ui2.calls.filter(x => x.startsWith('hostkey')).length, 0)
    })

    it('rejects a changed key even if the UI would trust it', async () => {
        const khFile = path.join(tmp, 'kh_changed')
        const other = keyPair()
        const otherBlob = (utils.parseKey(other.public) as { getPublicSSH(): Buffer }).getPublicSSH().toString('base64')
        fs.writeFileSync(khFile, `[127.0.0.1]:${server.port} ssh-ed25519 ${otherBlob}\n`)
        const ui = new FakeUi()
        ui.hostKeyDecision = 'trust'
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(ui, new MemorySecretStore(), khFile)), /known_hosts/)
        assert.deepEqual(ui.calls, ['hostkey:changed'])
    })

    it('warns when the server presents a key type other than the stored one (SEC-20)', async () => {
        const khFile = path.join(tmp, 'kh_other_type')
        // Stored: an RSA key. The server only has its ed25519 key (as a man in the middle without the RSA key would)
        const rsa = utils.generateKeyPairSync('rsa', { bits: 2048 })
        const rsaBlob = (utils.parseKey(rsa.public) as { getPublicSSH(): Buffer }).getPublicSSH().toString('base64')
        fs.writeFileSync(khFile, `[127.0.0.1]:${server.port} ssh-rsa ${rsaBlob}\n`)
        const ui = new FakeUi()
        ui.hostKeyDecision = 'reject'
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(ui, new MemorySecretStore(), khFile)), /host key was not trusted/)
        assert.deepEqual(ui.calls, ['hostkey:unknown'])
        assert.equal(ui.hostKeyQuestions[0].keyType, 'ssh-ed25519')
        assert.deepEqual(ui.hostKeyQuestions[0].otherKeyTypes, ['ssh-rsa'])

        // Nothing stored: the plain first-connection question
        const ui2 = new FakeUi()
        ui2.hostKeyDecision = 'reject'
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(ui2)), /host key was not trusted/)
        assert.equal(ui2.hostKeyQuestions[0].otherKeyTypes, undefined)
    })

    it('says in the terminal when host keys are not checked (SEC-42)', async () => {
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const c = new SshConnection(profile({ user: 'pw', auth: 'password' }), { ...deps(ui), verifyHostKeys: () => false })
        const shown: string[] = []
        c.onMessage(m => shown.push(m))
        await c.connect()
        c.disconnect()
        assert.deepEqual(ui.calls.filter(x => x.startsWith('hostkey')), [])
        assert.ok(shown.some(m => /Host key not checked/.test(m)), shown.join('\n'))
    })

    it('stops when the user rejects an unknown key', async () => {
        const ui = new FakeUi()
        ui.hostKeyDecision = 'reject'
        await assert.rejects(connect(profile({ user: 'pw' }), deps(ui)), /host key was not trusted/)
        assert.equal(server.events.filter(e => e.startsWith('auth:')).length, 0, 'no credentials sent')
    })
})

describe('password authentication', () => {
    it('prompts, remembers, and reuses the saved password next time', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: true })
        const d = deps(ui, secrets)
        const c = await connect(profile({ user: 'pw', auth: 'password' }), d)
        c.disconnect()
        assert.equal(await secrets.get(passwordKey('pw', '127.0.0.1', server.port)), 'secret')

        const ui2 = new FakeUi()
        const c2 = await connect(profile({ user: 'pw', auth: 'password' }), { ...d, ui: ui2 })
        c2.disconnect()
        assert.deepEqual(ui2.calls.filter(x => !x.startsWith('hostkey')), [])
    })

    it('asks again after a wrong password and forgets a saved password that stopped working', async () => {
        const secrets = new MemorySecretStore()
        await secrets.set(passwordKey('pw', '127.0.0.1', server.port), 'stale')
        const ui = new FakeUi()
        ui.passwords.push(undefined) // cancel the prompt → nothing left to try
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets)), /Authentication failed/)
        assert.ok(ui.calls.includes('password:pw:saved-failed'), 'prompt says the saved password failed')
        await until(async () => (await secrets.get(passwordKey('pw', '127.0.0.1', server.port))) === undefined, 'forgotten after the user agreed')
        assert.deepEqual(ui.forgetQuestions, [{ label: `pw@127.0.0.1:${server.port}` }])
    })

    it('keeps a saved password that failed when the user says so, or when nobody can be asked (SEC-34)', async () => {
        const key = passwordKey('pw', '127.0.0.1', server.port)
        const secrets = new MemorySecretStore()
        await secrets.set(key, 'stale')
        const ui = new FakeUi()
        ui.forgetPassword = false
        ui.passwords.push(undefined)
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets)), /Authentication failed/)
        await until(() => ui.forgetQuestions.length === 1, 'asked')
        assert.equal(await secrets.get(key), 'stale')

        // A UI without the question (older callers): never deleted
        const quiet = new FakeUi()
        ;(quiet as { confirmForgetPassword?: unknown }).confirmForgetPassword = undefined
        quiet.passwords.push(undefined)
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(quiet, secrets)), /Authentication failed/)
        await new Promise(r => setTimeout(r, 50))
        assert.equal(await secrets.get(key), 'stale')
    })

    it('asks for the user name when the profile has none', async () => {
        const ui = new FakeUi()
        ui.usernames.push('pw')
        ui.passwords.push({ value: 'secret', remember: false })
        const c = await connect(profile({ user: undefined }), deps(ui))
        assert.equal(c.username, 'pw')
        c.disconnect()
    })

    it('throws CancelledError when the user name prompt is cancelled', async () => {
        const ui = new FakeUi()
        ui.usernames.push(undefined)
        await assert.rejects(connect(profile({ user: undefined }), deps(ui)), (e: unknown) => e instanceof CancelledError)
    })
})

describe('saving typed secrets', () => {
    const pwKey = () => passwordKey('pw', '127.0.0.1', server.port)

    it('offers to save a typed password after login and saves it when accepted', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.acceptOffers = true
        ui.passwords.push({ value: 'secret', remember: false })
        const c = await connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets))
        c.disconnect()
        await until(async () => (await secrets.get(pwKey())) === 'secret', 'password saved')
        assert.equal(ui.offers.length, 1)
        assert.equal(ui.offers[0].kind, 'password')
        assert.equal(ui.offers[0].secretKey, pwKey())
        assert.equal(ui.offers[0].label, `pw@127.0.0.1:${server.port}`)
    })

    it('does not save when the offer is declined', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const c = await connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets))
        c.disconnect()
        await until(() => ui.offers.length === 1, 'offer shown')
        assert.equal(await secrets.get(pwKey()), undefined)
    })

    it('does not offer when the save toggle was on (saved directly)', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: true })
        const c = await connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets))
        c.disconnect()
        await until(async () => (await secrets.get(pwKey())) === 'secret', 'password saved')
        assert.equal(ui.offers.length, 0)
    })

    it('lets the user retype a wrong password and saves only the one that worked', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.passwords.push({ value: 'typo', remember: true }, { value: 'secret', remember: true })
        const c = await connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets))
        c.disconnect()
        assert.deepEqual(ui.calls.filter(x => x.startsWith('password')), ['password:pw:undefined', 'password:pw:wrong'])
        await until(async () => (await secrets.get(pwKey())) === 'secret', 'right password saved')
    })

    it('gives up after three wrong passwords and saves nothing', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.acceptOffers = true
        ui.passwords.push({ value: 'a', remember: true }, { value: 'b', remember: true }, { value: 'c', remember: true }, { value: 'secret', remember: true })
        await assert.rejects(connect(profile({ user: 'pw', auth: 'password' }), deps(ui, secrets)), /Authentication failed/)
        assert.equal(ui.calls.filter(x => x.startsWith('password')).length, 3)
        assert.equal(await secrets.get(pwKey()), undefined)
        assert.equal(ui.offers.length, 0)
    })

    it('offers to save a typed key passphrase after login', async () => {
        const keyFile = path.join(tmp, 'id_enc_offer')
        fs.writeFileSync(keyFile, server.encryptedClientKey.private)
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.acceptOffers = true
        ui.passphrases.push({ value: 'keypass', remember: false })
        const c = await connect(profile({ user: 'key', privateKeys: [keyFile] }), deps(ui, secrets))
        c.disconnect()
        const key = passphraseKey(fs.readFileSync(keyFile))
        await until(async () => (await secrets.get(key)) === 'keypass', 'passphrase saved')
        assert.deepEqual(ui.offers.map(o => [o.kind, o.label]), [['passphrase', keyFile]])
    })
})

describe('public key authentication', () => {
    it('uses an unencrypted key without prompting', async () => {
        const keyFile = path.join(tmp, 'id_plain')
        fs.writeFileSync(keyFile, server.clientKey.private)
        const ui = new FakeUi()
        const c = await connect(profile({ user: 'key', privateKeys: [keyFile] }), deps(ui))
        c.disconnect()
        assert.deepEqual(ui.calls.filter(x => !x.startsWith('hostkey')), [])
    })

    it('expands ~ in key paths', async () => {
        const home = path.join(tmp, 'home_tilde')
        fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
        fs.writeFileSync(path.join(home, '.ssh', 'mykey'), server.clientKey.private)
        const ui = new FakeUi()
        const c = await connect(profile({ user: 'key', privateKeys: ['~/.ssh/mykey'] }), { ...deps(ui), homedir: home })
        c.disconnect()
    })

    it('finds default keys in ~/.ssh when none are configured', async () => {
        const home = path.join(tmp, 'home_default')
        fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
        fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), server.clientKey.private)
        const c = await connect(profile({ user: 'key' }), { ...deps(new FakeUi()), homedir: home })
        c.disconnect()
    })

    it('asks for a passphrase until it is right, then remembers it', async () => {
        const keyFile = path.join(tmp, 'id_enc')
        fs.writeFileSync(keyFile, server.encryptedClientKey.private)
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.passphrases.push({ value: 'wrong', remember: true }, { value: 'keypass', remember: true })
        const d = deps(ui, secrets)
        const c = await connect(profile({ user: 'key', privateKeys: [keyFile] }), d)
        c.disconnect()
        assert.deepEqual(ui.calls.filter(x => x.startsWith('passphrase')), ['passphrase:false', 'passphrase:true'])
        assert.equal(await secrets.get(passphraseKey(fs.readFileSync(keyFile))), 'keypass')

        const ui2 = new FakeUi()
        const c2 = await connect(profile({ user: 'key', privateKeys: [keyFile] }), { ...d, ui: ui2 })
        c2.disconnect()
        assert.equal(ui2.calls.filter(x => x.startsWith('passphrase')).length, 0)
    })

    it('skips a .pub file listed as a private key and falls through to the next method', async () => {
        const pubFile = path.join(tmp, 'id_plain.pub')
        fs.writeFileSync(pubFile, server.clientKey.public)
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const c = await connect(profile({ user: 'pw', privateKeys: [pubFile] }), deps(ui))
        c.disconnect()
    })
})

/** An SSH agent holding `keys` (named pipe on Windows, Unix socket elsewhere); counts signatures */
async function startAgent (keys: ParsedKey[]): Promise<{ path: string, signed: Buffer[], close: () => Promise<void> }> {
    const name = `dari-agent-${process.pid}-${Math.random().toString(36).slice(2)}`
    const where = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(tmp, `${name}.sock`)
    const signed: Buffer[] = []
    const agent = net.createServer(sock => {
        const proto = new AgentProtocol(false)
        proto.on('identities', req => proto.getIdentitiesReply(req, keys))
        proto.on('sign', (req, pubKey, data) => {
            const key = keys.find(k => k.getPublicSSH().equals(pubKey.getPublicSSH()))
            if (!key) {
                proto.failureReply(req)
                return
            }
            signed.push(key.getPublicSSH())
            proto.signReply(req, key.sign(data) as Buffer)
        })
        sock.on('error', () => undefined)
        sock.pipe(proto).pipe(sock)
    })
    await new Promise<void>(r => agent.listen(where, r))
    return { path: where, signed, close: () => new Promise(r => agent.close(() => r())) }
}

describe('SSH agent authentication', () => {
    it('logs in with the agent key the server accepts and reports that key', async () => {
        const parse = (pem: string): ParsedKey => utils.parseKey(pem) as ParsedKey
        const other = parse(keyPair().private)
        const accepted = parse(server.clientKey.private)
        // The first key is unknown to the server: only the second one may be signed
        const agent = await startAgent([other, accepted])
        try {
            const ui = new FakeUi()
            const messages: string[] = []
            const c = new SshConnection(profile({ user: 'key', auth: 'agent' }), { ...deps(ui), agentPath: () => agent.path })
            c.onMessage(m => messages.push(m))
            await c.connect()
            assert.equal(c.state, 'connected')
            assert.ok(messages.some(m => m.includes('Trying the SSH agent')), messages.join('\n'))
            assert.equal(c.authInfo?.method, 'agent')
            assert.ok(c.authInfo?.publicKey?.equals(accepted.getPublicSSH()), 'the key that logged in')
            assert.equal(agent.signed.length, 1)
            assert.ok(agent.signed[0].equals(accepted.getPublicSSH()))
            assert.deepEqual(ui.calls.filter(x => !x.startsWith('hostkey')), [])
            c.disconnect()
        } finally {
            await agent.close()
        }
    })

    it('says so when agent authentication is selected but no agent runs', async () => {
        const ui = new FakeUi()
        const messages: string[] = []
        const c = new SshConnection(profile({ user: 'key', auth: 'agent' }), deps(ui))
        c.onMessage(m => messages.push(m))
        await assert.rejects(c.connect(), /Authentication failed/)
        assert.ok(messages.some(m => m.includes('no running SSH agent was found')), messages.join('\n'))
    })
})

describe('keyboard-interactive', () => {
    it('shows the server prompts and sends the answers', async () => {
        const ui = new FakeUi()
        ui.kiAnswers.push(['123456'])
        const c = await connect(profile({ user: 'ki' }), deps(ui))
        c.disconnect()
        assert.ok(ui.calls.includes('ki:Verification code: '))
    })

    it('handles two-factor (publickey, then keyboard-interactive)', async () => {
        const keyFile = path.join(tmp, 'id_2fa')
        fs.writeFileSync(keyFile, server.clientKey.private)
        const ui = new FakeUi()
        ui.kiAnswers.push(['123456'])
        const c = await connect(profile({ user: 'twofa', privateKeys: [keyFile] }), deps(ui))
        c.disconnect()
        const auth = server.events.filter(e => e.startsWith('auth:twofa'))
        assert.ok(auth.includes('auth:twofa:publickey'))
        assert.ok(auth.includes('auth:twofa:keyboard-interactive'))
    })
})

describe('connection sharing', () => {
    it('concurrent connect() calls share one attempt', async () => {
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const c = new SshConnection(profile({ user: 'pw', auth: 'password' }), deps(ui))
        await Promise.all([c.connect(), c.connect(), c.connect()])
        assert.equal(ui.calls.filter(x => x.startsWith('password')).length, 1)
        assert.equal(ui.calls.filter(x => x.startsWith('hostkey')).length, 1)
        c.disconnect()
    })

    it('manager reuses a connection and closes it when the last reference is released', async () => {
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const { logger: _l, ...rest } = deps(ui)
        const manager = new ConnectionManager(rest, nullLogger)
        const p = profile({ user: 'pw', auth: 'password' })
        const a = manager.acquire(p)
        const b = manager.acquire(p)
        assert.equal(a, b)
        await a.connect()
        assert.equal(manager.isConnected(p.id), true)
        a.unref()
        assert.equal(a.state, 'connected')
        b.unref()
        assert.equal(a.state, 'disconnected')
        assert.equal(manager.get(p.id), undefined)
    })
})

describe('shell channel', () => {
    it('requests a PTY with the profile term and size, relays data and window changes', async () => {
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const c = await connect(profile({ user: 'pw', auth: 'password' }), deps(ui))
        const ch = await c.openShell({ term: 'xterm-256color', cols: 120, rows: 40 })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString('utf8')
        })
        ch.setWindow(30, 100, 0, 0)
        ch.write('한글 ok\r')
        const closed = new Promise<void>(resolve => ch.on('close', () => resolve()))
        ch.write('exit\r')
        await closed
        assert.match(out, /TERM=xterm-256color SIZE=120x40/)
        assert.match(out, /echo:한글 ok/)
        assert.ok(server.events.includes('window:100x30'))
        c.disconnect()
    })
})

describe('authentication profiles (DATA-28)', () => {
    const merged = (host: Record<string, unknown>, authProfiles: unknown[]): HostProfile => {
        const r = loadHostEntry({ id: 'test', host: '127.0.0.1', port: server.port, readyTimeout: 5000, ...host }, undefined, normalizeAuthProfiles(authProfiles).profiles)
        assert.ok(r.profile, r.errors.join(', '))
        return r.profile
    }

    it('logs in with the user and the password saved for the profile', async () => {
        const secrets = new MemorySecretStore()
        await secrets.set(authProfilePasswordKey('ops'), 'secret')
        const ui = new FakeUi()
        const c = await connect(merged({ authProfile: 'ops' }, [{ id: 'ops', name: 'Ops', user: 'pw', auth: 'password' }]), deps(ui, secrets))
        c.disconnect()
        assert.equal(c.username, 'pw')
        assert.deepEqual(ui.calls.filter(x => !x.startsWith('hostkey')), [], 'nothing asked')
        assert.ok(server.events.includes('auth:pw:password'))
    })

    it('forgets the profile\'s password, not a per-host one, when it stopped working', async () => {
        const secrets = new MemorySecretStore()
        await secrets.set(authProfilePasswordKey('ops'), 'stale')
        await secrets.set(passwordKey('pw', '127.0.0.1', server.port), 'kept')
        const ui = new FakeUi()
        ui.passwords.push(undefined)
        await assert.rejects(connect(merged({ authProfile: 'ops' }, [{ id: 'ops', name: 'Ops', user: 'pw', auth: 'password' }]), deps(ui, secrets)), /Authentication failed/)
        assert.equal(await secrets.get(authProfilePasswordKey('ops')), undefined)
        assert.equal(await secrets.get(passwordKey('pw', '127.0.0.1', server.port)), 'kept')
    })

    it('offers to save a typed password under the profile', async () => {
        const secrets = new MemorySecretStore()
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: true })
        const c = await connect(merged({ authProfile: 'ops' }, [{ id: 'ops', name: 'Ops', user: 'pw' }]), deps(ui, secrets))
        c.disconnect()
        assert.equal(await secrets.get(authProfilePasswordKey('ops')), 'secret')
        assert.equal(await secrets.get(passwordKey('pw', '127.0.0.1', server.port)), undefined)
    })

    it('refuses to connect when the profile does not exist, before sending anything', async () => {
        const ui = new FakeUi()
        await assert.rejects(connect(merged({ authProfile: 'gone', user: 'pw' }, []), deps(ui)), /gone/)
        assert.deepEqual(ui.calls, [])
        assert.equal(server.events.filter(e => e.startsWith('auth:')).length, 0)
    })
})

describe('quiet connections: VS Code reopening remote files (SFTP-37)', () => {
    const noHostKeyCheck = (ui: FakeUi, secrets = new MemorySecretStore()): ConnectionDeps => ({ ...deps(ui, secrets), verifyHostKeys: () => false })

    it('a password that is not saved: no prompt, no password sent, NeedsUserError', async () => {
        const ui = new FakeUi()
        server.events.length = 0
        const c = new SshConnection(profile({ user: 'pw', auth: 'password' }), noHostKeyCheck(ui))
        await assert.rejects(c.connect(undefined, { quiet: true }), NeedsUserError)
        assert.deepEqual(ui.calls, [])
        assert.ok(!server.events.includes('auth:pw:password'), server.events.join(' '))
        assert.equal(c.state, 'disconnected')
    })

    it('a host key that is not known yet: no question, nothing trusted, NeedsUserError', async () => {
        const ui = new FakeUi()
        const c = new SshConnection(profile({ user: 'key', privateKeys: [path.join(tmp, 'none')] }), deps(ui))
        await assert.rejects(c.connect(undefined, { quiet: true }), NeedsUserError)
        assert.deepEqual(ui.calls, [])
    })

    it('a saved password still connects quietly', async () => {
        const ui = new FakeUi()
        const secrets = new MemorySecretStore()
        await secrets.set(passwordKey('pw', '127.0.0.1', server.port), 'secret')
        const c = new SshConnection(profile({ user: 'pw', auth: 'password' }), noHostKeyCheck(ui, secrets))
        await c.connect(undefined, { quiet: true })
        assert.equal(c.state, 'connected')
        assert.deepEqual(ui.calls, [])
        c.disconnect()
    })

    describe('ProxyCommand', () => {
        let proxied: HostProfile
        let command: string
        before(() => {
            const script = path.join(tmp, 'quiet-proxy.js')
            fs.writeFileSync(script, "const s=require('net').connect(+process.argv[3],process.argv[2]);process.stdin.pipe(s);s.pipe(process.stdout);s.on('close',()=>process.exit(0))")
            proxied = profile({ user: 'pw', auth: 'password', proxyCommand: `"${process.execPath}" "${script}" %h %p` })
            // The command line as the UI is asked about it
            command = formatArgv(proxyCommandArgv(proxied.proxyCommand!, { host: proxied.host, port: proxied.port, user: 'pw' }))
        })

        it('an approved command still connects quietly', async () => {
            const ui = new FakeUi()
            const secrets = new MemorySecretStore()
            await secrets.set(passwordKey('pw', '127.0.0.1', server.port), 'secret')
            ui.approvedProxy.push(command)

            const c = new SshConnection(proxied, noHostKeyCheck(ui, secrets))
            await c.connect(undefined, { quiet: true })
            assert.equal(c.state, 'connected')
            assert.deepEqual(ui.calls, [])
            assert.deepEqual(ui.proxyCommands, [command])
            c.disconnect()
        })

        it('a command never approved: not run, NeedsUserError', async () => {
            const ui = new FakeUi()
            const secrets = new MemorySecretStore()
            await secrets.set(passwordKey('pw', '127.0.0.1', server.port), 'secret')
            ui.approvedProxy.push(command + ' --other')
            const c = new SshConnection(proxied, noHostKeyCheck(ui, secrets))
            await assert.rejects(c.connect(undefined, { quiet: true }), NeedsUserError)
            assert.deepEqual(ui.proxyCommands, [], 'not even asked')
            assert.ok(!server.events.some(e => e.startsWith('auth:')), server.events.join(' '))
        })
    })

    it('someone connecting for real while a quiet attempt runs is asked as usual', async () => {
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const c = new SshConnection(profile({ user: 'pw', auth: 'password' }), noHostKeyCheck(ui))
        const quiet = c.connect(undefined, { quiet: true })
        const real = c.connect()
        await real
        assert.equal(c.state, 'connected')
        assert.deepEqual(ui.calls, ['password:pw:undefined'])
        await quiet.catch(() => undefined)
        c.disconnect()
    })
})

describe('cancelling an attempt', () => {
    it('closes the jump host channel when cancelled before the SSH handshake starts', async () => {
        // Stands in for the target: only counts the connections the jump host opens to it
        let accepted = 0
        let open = 0
        const peer = net.createServer(s => {
            accepted++
            open++
            s.on('error', () => undefined)
            s.on('close', () => open--)
        })
        await new Promise<void>(r => peer.listen(0, '127.0.0.1', r))
        const ui = new FakeUi()
        ui.passwords.push({ value: 'secret', remember: false })
        const hop = new SshConnection(profile({ id: 'hop', name: 'hop', user: 'pw', auth: 'password' }), { ...deps(ui), verifyHostKeys: () => false })
        try {
            await hop.connect()
            const abort = new AbortController()
            const d = deps(new FakeUi())
            // Read right after the tunnel is open and before ssh2 gets it: cancel there
            d.knownHosts.keyTypes = async () => {
                abort.abort()
                return []
            }
            const port = (peer.address() as net.AddressInfo).port
            const target = new SshConnection(profile({ id: 'behind', name: 'behind', port, user: 'pw', auth: 'password' }), d, hop)
            await assert.rejects(target.connect(abort.signal), CancelledError)
            await until(() => accepted === 1 && open === 0, 'tunnel through the jump host closed')
            assert.equal(hop.state, 'connected', 'the jump host stays up for its other users')
        } finally {
            hop.disconnect()
            await new Promise(r => peer.close(r))
        }
    })

    it('a login loop that outlives its attempt offers no more methods', async () => {
        const keyFile = path.join(tmp, 'stale_key')
        fs.writeFileSync(keyFile, keyPair().private)
        const auth = await AuthSession.create(profile({ auth: 'publicKey', privateKeys: [keyFile] }), deps(new FakeUi()), 'pw', {
            message: () => undefined,
            holdPrompt: () => false,
            askUser: ask => ask(),
            abort: () => undefined,
        })
        auth.wipeKeyMaterial()
        const offered = await new Promise<unknown>(resolve => auth.authHandler(null, null, resolve))
        assert.equal(offered, false)
        assert.equal(auth.authInfo, undefined)
    })
})
