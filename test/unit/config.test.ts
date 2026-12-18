import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { applyHostPatch, describeProfile, expandPath, normalizeProfile, resolveUsername } from '../../src/config/profile'
import { parseQuickConnect } from '../../src/config/quickConnect'
import { parseSshConfigHosts, sshConfigHostId } from '../../src/config/sshConfigImport'
import { passphraseKey, passwordKey } from '../../src/config/secrets'
import { keysToMigrate, MIGRATED_KEYS } from '../../src/config/legacySettings'
import { formatKnownHostsLine } from '../../src/ssh/knownHosts'
import { connectViaProxy } from '../../src/ssh/proxy'

describe('parseQuickConnect (TEST-01)', () => {
    const cases: [string, ReturnType<typeof parseQuickConnect>][] = [
        ['example.com', { user: undefined, host: 'example.com', port: 22 }],
        ['root@10.0.0.1', { user: 'root', host: '10.0.0.1', port: 22 }],
        ['me@host:2222', { user: 'me', host: 'host', port: 2222 }],
        ['host:2222', { user: undefined, host: 'host', port: 2222 }],
        ['[::1]:2200', { user: undefined, host: '::1', port: 2200 }],
        ['u@[fe80::1]', { user: 'u', host: 'fe80::1', port: 22 }],
        ['::1', { user: undefined, host: '::1', port: 22 }],
        ['a@b@host', { user: 'a@b', host: 'host', port: 22 }],
        ['  spaced@host  ', { user: 'spaced', host: 'host', port: 22 }],
    ]
    for (const [input, expected] of cases) {
        it(`parses ${JSON.stringify(input)}`, () => {
            assert.deepEqual(parseQuickConnect(input), expected)
        })
    }
    for (const bad of ['', 'host:abc', 'host:0', 'host:70000', '[::1', 'user@', 'two words', '[::1]x']) {
        it(`rejects ${JSON.stringify(bad)}`, () => {
            assert.equal(parseQuickConnect(bad), null)
        })
    }
})

describe('host names that are patterns or break lines (SEC-21)', () => {
    const bad = ['real.example,*', '*', 'a?b', '!a', 'a#b', 'a\r\nHost: b', 'a\tb', 'a\x00b']
    it('quick connect, host settings and known_hosts refuse them', () => {
        for (const host of bad) {
            assert.equal(parseQuickConnect(`u@${host}`), null, JSON.stringify(host))
            assert.equal(normalizeProfile({ id: 'x', host }, 'settings').profile, undefined, JSON.stringify(host))
            assert.throws(() => formatKnownHostsLine(host, 22, 'ssh-ed25519', 'AAAA'), /Not a host name/, JSON.stringify(host))
        }
        for (const host of ['example.com', '10.0.0.1', 'fe80::1%eth0', 'my-host_1']) {
            assert.ok(normalizeProfile({ id: 'x', host }, 'settings').profile, host)
            assert.equal(formatKnownHostsLine(host, 22, 'ssh-ed25519', 'AAAA').split(' ').length, 3)
        }
    })

    it('an HTTP proxy is never asked to CONNECT to one', async () => {
        await assert.rejects(connectViaProxy({ type: 'http', host: '127.0.0.1', port: 9 }, 'a\r\nX: y', 22), /Not a host name/)
    })
})

describe('normalizeProfile (TEST-03)', () => {
    it('fills defaults', () => {
        const r = normalizeProfile({ id: 'a', host: ' h ' }, 'settings')
        assert.deepEqual(r.errors, [])
        assert.equal(r.profile!.host, 'h')
        assert.equal(r.profile!.port, 22)
        assert.equal(r.profile!.auth, 'auto')
        assert.equal(r.profile!.term, 'xterm-256color')
        assert.equal(r.profile!.keepaliveInterval, 5000)
        assert.equal(r.profile!.reuseConnection, true)
        assert.equal(r.profile!.name, 'h')
    })

    it('reports invalid entries', () => {
        assert.match(normalizeProfile({ id: 'a' }, 'settings').errors.join(), /host/)
        assert.match(normalizeProfile({ id: 'a', host: 'h', port: 0 }, 'settings').errors.join(), /port/)
        assert.match(normalizeProfile({ id: 'a', host: 'h', auth: 'magic' }, 'settings').errors.join(), /auth/)
        assert.match(normalizeProfile({ host: 'h' }, 'settings').errors.join(), /id/)
        assert.ok(normalizeProfile('nope', 'settings').errors.length)
    })

    it('flags plaintext passwords and reads x11', () => {
        const r = normalizeProfile({ id: 'a', host: 'h', password: 'pw', x11: true, forwards: [] }, 'settings')
        assert.equal(r.plaintextPassword, 'pw')
        assert.deepEqual(r.profile!.unsupported, [])
        assert.equal(r.profile!.x11, true)
    })

    it('builds a default name with user and port', () => {
        assert.equal(normalizeProfile({ id: 'a', host: 'h', user: 'u', port: 2222 }, 'settings').profile!.name, 'u@h:2222')
    })

    it('reads an empty choice the same as a missing one, for every choice field', () => {
        for (const value of ['', null, undefined]) {
            const r = normalizeProfile({ id: 'a', host: 'h', protocol: value, auth: value, backspace: value, onSessionEnd: value }, 'settings')
            assert.deepEqual(r.errors, [], String(value))
            assert.equal(r.profile!.protocol, undefined)
            assert.equal(r.profile!.port, 22)
            assert.equal(r.profile!.auth, 'auto')
            assert.equal(r.profile!.backspace, 'backspace')
            assert.equal(r.profile!.onSessionEnd, 'auto')
        }
    })

    it('keeps valid choices and names the field of an invalid one', () => {
        const p = normalizeProfile({ id: 'a', host: 'h', protocol: 'ftps', auth: 'agent', backspace: 'ctrl-h', onSessionEnd: 'close' }, 'settings').profile!
        assert.deepEqual([p.protocol, p.port, p.auth, p.backspace, p.onSessionEnd], ['ftps', 21, 'agent', 'ctrl-h', 'close'])
        for (const key of ['protocol', 'auth', 'backspace', 'onSessionEnd']) {
            assert.deepEqual(normalizeProfile({ id: 'a', host: 'h', [key]: 'nope' }, 'settings').errors, [`Invalid ${key} value: nope`])
        }
    })
})

describe('applyHostPatch', () => {
    it('removes keys patched to undefined, empty text or an empty list, and replaces the rest', () => {
        const raw = { id: 'a', host: 'h', user: 'u', privateKeys: ['k'], forwards: [{ type: 'Local' }], port: 2222, x11: true }
        const next = applyHostPatch(raw, { user: '', privateKeys: [], forwards: undefined, port: 22, x11: false, term: 'xterm' })
        assert.deepEqual(next, { id: 'a', host: 'h', port: 22, x11: false, term: 'xterm' })
        assert.deepEqual(raw.privateKeys, ['k'], 'the raw entry is left as it was')
    })
})

describe('profile helpers', () => {
    it('expandPath handles ~, %h, %r, %%', () => {
        const ctx = { home: '/home/me', host: 'srv', user: 'bob' }
        assert.equal(expandPath('~/.ssh/id_%h_%r', ctx), '/home/me/.ssh/id_srv_bob')
        assert.equal(expandPath('~', ctx), '/home/me')
        assert.equal(expandPath('/keys/100%%', ctx), '/keys/100%')
        assert.equal(expandPath('/abs/key', ctx), '/abs/key')
    })

    it('resolveUsername reads $VARS', () => {
        assert.equal(resolveUsername('$MYUSER', { MYUSER: 'alice' }), 'alice')
        assert.equal(resolveUsername('$MISSING', {}), undefined)
        assert.equal(resolveUsername('bob', {}), 'bob')
        assert.equal(resolveUsername(undefined, {}), undefined)
    })

    it('describeProfile brackets IPv6 and hides port 22', () => {
        assert.equal(describeProfile({ user: 'u', host: '::1', port: 2222 }), 'u@[::1]:2222')
        assert.equal(describeProfile({ host: 'h', port: 22 }), 'h')
    })

    it('secret keys are scoped by user/host/port and key content', () => {
        assert.equal(passwordKey('u', 'h', 22), 'dari:password:u@h:22')
        assert.notEqual(passwordKey('u', 'h', 22), passwordKey('u', 'h', 2222))
        assert.equal(passphraseKey('KEY'), passphraseKey(Buffer.from('KEY')))
        assert.notEqual(passphraseKey('KEY'), passphraseKey('KEY2'))
    })
})

describe('parseSshConfigHosts (TEST-04)', () => {
    it('maps fields, merges Host * defaults and skips patterns', () => {
        // OpenSSH: the first value obtained wins, so `Host *` defaults go last
        const hosts = parseSshConfigHosts([
            'Host web web2',
            '  HostName 1.2.3.4',
            '  User me',
            '  Port 2200',
            '  IdentityFile ~/.ssh/a',
            '  IdentityFile ~/.ssh/b',
            '  ConnectTimeout 7',
            'Host bastion',
            '  ProxyJump other',
            'Host *.internal',
            '  User x',
            'Host *',
            '  ServerAliveInterval 30',
            '  User defaultuser',
        ].join('\n'))
        assert.deepEqual(hosts.map(h => h.name), ['web', 'web2', 'bastion'])
        const web = hosts[0]
        assert.equal(web.host, '1.2.3.4')
        assert.equal(web.user, 'me')
        assert.equal(web.port, 2200)
        assert.deepEqual(web.privateKeys, ['~/.ssh/a', '~/.ssh/b'])
        assert.equal(web.keepaliveInterval, 30000)
        assert.equal(web.readyTimeout, 7000)
        assert.equal(web.source, 'sshConfig')
        assert.equal(hosts[2].host, 'bastion')
        assert.equal(hosts[2].user, 'defaultuser')
        assert.deepEqual(hosts[2].jumpHosts, ['other'])
    })

    it('never runs `Match exec` commands', () => {
        const marker = path.join(os.tmpdir(), `dari-matchexec-${process.pid}`)
        fs.rmSync(marker, { force: true })
        const cmd = process.platform === 'win32' ? `cmd /c type nul > "${marker}"` : `touch "${marker}"`
        parseSshConfigHosts(`Match exec "${cmd}"\n  User evil\nHost h\n  HostName h.example\n`)
        assert.equal(fs.existsSync(marker), false)
    })

    it('makes URI-safe, distinct ids', () => {
        const a = sshConfigHostId('My Server')
        const b = sshConfigHostId('my-server')
        assert.match(a, /^cfg-[a-z0-9-]+$/)
        assert.notEqual(a, b)
        assert.equal(a, sshConfigHostId('My Server'))
    })
})

describe('legacy settings migration (sshTool.* → dari.*)', () => {
    it('copies only keys set under the old prefix and still unset under the new one', () => {
        const legacy: Record<string, unknown> = { hosts: [{ id: 'a', host: 'h' }], verifyHostKeys: false, agentPath: 'pageant' }
        const current: Record<string, unknown> = { agentPath: 'pipe' }
        assert.deepEqual(keysToMigrate(k => legacy[k], k => current[k]), ['hosts', 'verifyHostKeys'])
    })

    it('does nothing when there are no legacy settings', () => {
        assert.deepEqual(keysToMigrate(() => undefined, () => undefined), [])
    })

    it('only migrates settings that still exist', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pkg = require('../../../package.json') as { contributes: { configuration: { properties: Record<string, unknown> } } }
        const contributed = Object.keys(pkg.contributes.configuration.properties).map(k => k.replace(/^dari\./, ''))
        for (const key of MIGRATED_KEYS) {
            assert.ok(contributed.includes(key), key)
        }
    })
})
