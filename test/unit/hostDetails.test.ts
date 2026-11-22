import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { normalizeProfile, HostProfile } from '../../src/config/profile'
import {
    authUses, buildHostDetails, detectAgent, HostDetailsInput, keyNote, parseDetailsMessage, supportsSecondarySidebar, userAtHost,
} from '../../src/config/hostDetails'

function host (raw: Record<string, unknown>): HostProfile {
    const p = normalizeProfile({ id: 'web', name: 'Web', host: 'web.example.com', ...raw }, 'settings').profile
    assert.ok(p)
    return p
}

const input = (extra: Partial<HostDetailsInput> = {}): HostDetailsInput => ({
    user: 'deploy', authLabel: 'Automatic', authDetail: '', keys: [], defaultKeys: false, ...extra,
})

const row = (d: ReturnType<typeof buildHostDetails>, id: string) => d.rows.find(r => r.id === id)

describe('connection details: what the method uses (UI-41)', () => {
    it('follows the connection: auto tries agent, keys and password', () => {
        assert.deepEqual(authUses('auto'), { agent: true, keys: true, password: true })
        assert.deepEqual(authUses('password'), { agent: false, keys: false, password: true })
        assert.deepEqual(authUses('publicKey'), { agent: false, keys: true, password: false })
        assert.deepEqual(authUses('agent'), { agent: true, keys: false, password: false })
        // the saved password answers keyboard-interactive questions too
        assert.deepEqual(authUses('keyboardInteractive'), { agent: false, keys: false, password: true })
    })

    it('FTP and FTPS hosts log in with a password only, whatever the method says', () => {
        for (const protocol of ['ftp', 'ftps', 'ftps-implicit'] as const) {
            assert.deepEqual(authUses('publicKey', protocol), { agent: false, keys: false, password: true })
        }
        assert.deepEqual(authUses('publicKey', 'ssh'), { agent: false, keys: true, password: false })
    })
})

describe('connection details: rows (UI-41)', () => {
    it('shows the essentials with copy buttons for address and user', () => {
        const d = buildHostDetails(host({ port: 2222, group: 'Prod/Web', auth: 'publicKey', privateKeys: ['~/.ssh/a'] }), input({ authLabel: 'Private key' }))
        assert.deepEqual(d.rows.map(r => [r.id, r.value]), [
            ['name', 'Web'], ['address', 'web.example.com'], ['port', '2222'], ['protocol', 'SSH'],
            ['user', 'deploy'], ['group', 'Prod/Web'], ['auth', 'Private key'],
        ])
        assert.equal(row(d, 'address')?.copy, 'address')
        assert.equal(row(d, 'user')?.copy, 'user')
        assert.equal(row(d, 'port')?.muted, false)
        assert.equal(d.userAtHost, 'deploy@web.example.com')
        assert.equal(d.password, undefined, 'key auth: no password field')
        assert.ok(d.keys)
    })

    it('a host without a user says it is asked and copies only the address', () => {
        const d = buildHostDetails(host({}), input({ user: undefined }))
        assert.equal(row(d, 'user')?.muted, true)
        assert.equal(row(d, 'user')?.copy, undefined)
        assert.equal(d.userAtHost, 'web.example.com')
        assert.equal(row(d, 'port')?.muted, true, 'default port')
        assert.equal(row(d, 'group')?.muted, true)
    })

    it('names the authentication profile, also one that no longer exists', () => {
        const d = buildHostDetails({ ...host({}), authProfile: 'ops', authProfileName: 'Ops login' }, input())
        assert.equal(row(d, 'authProfile')?.value, 'Ops login')
        const gone = buildHostDetails({ ...host({}), authProfile: 'ops' }, input())
        assert.equal(row(gone, 'authProfile')?.value, 'ops (not found)')
    })

    it('shows the agent the connection would use, or that none runs', () => {
        assert.equal(row(buildHostDetails(host({ auth: 'agent' }), input({ agent: '/tmp/agent.sock' })), 'agent')?.value, '/tmp/agent.sock')
        assert.equal(row(buildHostDetails(host({ auth: 'agent' }), input()), 'agent')?.muted, true)
        assert.equal(row(buildHostDetails(host({ auth: 'password' }), input()), 'agent'), undefined)
    })

    it('FTP hosts: protocol, password, no method row, keys or agent', () => {
        const password = { available: true, saved: true, note: 'keychain' }
        const d = buildHostDetails(host({ protocol: 'ftps' }), input({ password, agent: 'x' }))
        assert.equal(row(d, 'protocol')?.value, 'FTPS (explicit TLS)')
        assert.equal(row(d, 'port')?.value, '21')
        assert.equal(row(d, 'auth'), undefined)
        assert.equal(row(d, 'agent'), undefined)
        assert.equal(d.keys, undefined)
        assert.deepEqual(d.password, password)
    })

    it('puts IPv6 addresses in brackets for user@host', () => {
        assert.equal(userAtHost('root', '::1'), 'root@[::1]')
        assert.equal(userAtHost(undefined, 'fe80::1'), '[fe80::1]')
    })

    it('carries whether a password is saved, never a value', () => {
        const d = buildHostDetails(host({ auth: 'password' }), input({ password: { available: true, saved: true, note: 'n' } }))
        assert.deepEqual(Object.keys(d.password ?? {}).sort(), ['available', 'note', 'saved'])
    })
})

describe('connection details: private keys (UI-41)', () => {
    it('says what is known about each key file, never its contents', () => {
        assert.deepEqual(keyNote({ path: 'a', state: 'missing', encrypted: false, passphraseSaved: false }), { path: 'a', note: 'The file does not exist', warn: true })
        assert.equal(keyNote({ path: 'a', state: 'unreadable', encrypted: false, passphraseSaved: false }).warn, true)
        assert.equal(keyNote({ path: 'a', state: 'ok', encrypted: false, passphraseSaved: false }).note, 'No passphrase')
        assert.equal(keyNote({ path: 'a', state: 'ok', encrypted: true, passphraseSaved: true }).note, 'Passphrase saved in the OS keychain')
        assert.equal(keyNote({ path: 'a', state: 'ok', encrypted: true, passphraseSaved: false }).note, 'Passphrase asked when connecting')
    })

    it('explains the default keys when the host sets none', () => {
        const found = buildHostDetails(host({}), input({ defaultKeys: true, keys: [{ path: '~/.ssh/id_ed25519', state: 'ok', encrypted: false, passphraseSaved: false }] }))
        assert.match(found.keys?.note ?? '', /default keys are tried/)
        assert.equal(found.keys?.list[0].path, '~/.ssh/id_ed25519')
        const none = buildHostDetails(host({}), input({ defaultKeys: true }))
        assert.match(none.keys?.note ?? '', /none of the default keys/)
        assert.equal(buildHostDetails(host({ privateKeys: ['k'] }), input()).keys?.note, '')
    })
})

describe('connection details: agent detection (UI-41)', () => {
    it('setting first, then the Windows pipe or SSH_AUTH_SOCK', () => {
        assert.equal(detectAgent('pageant', 'win32', {}, () => 'pipe'), 'pageant')
        assert.equal(detectAgent(undefined, 'win32', { SSH_AUTH_SOCK: '/s' }, () => 'pipe'), 'pipe')
        assert.equal(detectAgent(undefined, 'win32', {}, () => undefined), undefined)
        assert.equal(detectAgent(undefined, 'linux', { SSH_AUTH_SOCK: ' /s ' }, () => 'pipe'), '/s')
        assert.equal(detectAgent(undefined, 'darwin', {}, () => 'pipe'), undefined)
    })
})

describe('connection details: messages from the page (UI-41)', () => {
    it('accepts the known messages with a host id', () => {
        assert.deepEqual(parseDetailsMessage({ type: 'ready', extra: 1 }), { type: 'ready' })
        assert.deepEqual(parseDetailsMessage({ type: 'revealPassword', hostId: 'web' }), { type: 'revealPassword', hostId: 'web' })
        assert.deepEqual(parseDetailsMessage({ type: 'edit', hostId: 'web' }), { type: 'edit', hostId: 'web' })
        assert.deepEqual(parseDetailsMessage({ type: 'copy', hostId: 'web', what: 'userAtHost', value: 'evil' }), { type: 'copy', hostId: 'web', what: 'userAtHost' })
    })

    it('ignores anything else', () => {
        for (const m of [
            null, 'ready', 42, [], {}, { type: 'save' },
            { type: 'revealPassword' }, { type: 'revealPassword', hostId: 1 }, { type: 'revealPassword', hostId: '' },
            { type: 'revealPassword', hostId: 'x'.repeat(1001) },
            { type: 'copy', hostId: 'web' }, { type: 'copy', hostId: 'web', what: 'password' },
            { type: 'toString', hostId: 'web' }, { type: 'constructor', hostId: 'web' },
        ]) {
            assert.equal(parseDetailsMessage(m), undefined, JSON.stringify(m))
        }
    })
})

describe('connection details: where the view goes (UI-41)', () => {
    it('the Secondary Side Bar from VS Code 1.106', () => {
        assert.equal(supportsSecondarySidebar('1.106.0'), true)
        assert.equal(supportsSecondarySidebar('1.147.2'), true)
        assert.equal(supportsSecondarySidebar('2.0.0'), true)
        assert.equal(supportsSecondarySidebar('1.106.0-insider'), true)
        assert.equal(supportsSecondarySidebar('1.105.1'), false)
        assert.equal(supportsSecondarySidebar('1.90.0'), false)
        assert.equal(supportsSecondarySidebar(''), false)
    })
})
