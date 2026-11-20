import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { HostProfile, normalizeProfile } from '../../src/config/profile'
import { parseSshConfigHosts } from '../../src/config/sshConfigImport'
import {
    buildSshConfigExport, MANAGED_BEGIN, MANAGED_END, sshAlias, stripManagedBlock, upsertManagedBlock,
} from '../../src/config/sshConfigExport'

function host (raw: Record<string, unknown>, source: HostProfile['source'] = 'settings'): HostProfile {
    const r = normalizeProfile(raw, source)
    assert.ok(r.profile, r.errors.join(', '))
    return r.profile
}

function lookupIn (all: HostProfile[]) {
    return (ref: string) => all.find(h => h.id === ref) ?? all.find(h => h.name === ref)
}

/** The settings that make up a connection, as both sides express them */
function connection (p: HostProfile) {
    return {
        host: p.host, port: p.port, user: p.user, privateKeys: p.privateKeys, jumpHosts: p.jumpHosts, proxyCommand: p.proxyCommand,
        forwards: p.forwards.map(({ description: _d, ...f }) => f), agentForward: p.agentForward, x11: p.x11,
        keepaliveInterval: p.keepaliveInterval, keepaliveCountMax: p.keepaliveCountMax, readyTimeout: p.readyTimeout,
        // a list and a comma separated string mean the same
        algorithms: Object.fromEntries(Object.entries(p.algorithms ?? {}).map(([k, v]) => [k, String(v)])),
    }
}

describe('export hosts to ssh_config (DATA-26)', () => {
    it('derives safe, lower-case aliases', () => {
        assert.equal(sshAlias('Web Server #1'), 'web-server-1')
        assert.equal(sshAlias('prod/db*?'), 'prod-db')
        assert.equal(sshAlias('Ünïcode.Host_1'), 'unicode.host_1')
        assert.equal(sshAlias('웹서버', '10.0.0.11'), '10.0.0.11')
        assert.equal(sshAlias('!!!', '***'), 'host')
    })

    it('writes the connection settings, and reads back the same through the importer (round trip)', () => {
        const bastion = host({ id: 'b', name: 'Bastion', host: 'bastion.example.com', user: 'jump', port: 2222, privateKeys: ['~/.ssh/id_jump'] })
        const web = host({
            id: 'w', name: 'Web 1', group: 'Prod/Web', host: '10.0.0.11', user: 'deploy', auth: 'publicKey',
            privateKeys: ['~/.ssh/id_ed25519', 'C:\\Users\\Me Too\\key'], jumpHost: 'Bastion', agentForward: true, x11: true,
            keepaliveInterval: 30000, keepaliveCountMax: 4, readyTimeout: 15000,
            forwards: [
                { type: 'Local', port: 15432, targetAddress: 'db.internal', targetPort: 5432, description: 'Postgres' },
                { type: 'Local', host: '0.0.0.0', port: 8080, targetAddress: '::1', targetPort: 80 },
                { type: 'Remote', port: 9000, targetAddress: '127.0.0.1', targetPort: 3000 },
                { type: 'Dynamic', host: '::1', port: 1080 },
            ],
            algorithms: { kex: '+diffie-hellman-group1-sha1', cipher: ['aes128-ctr', 'aes128-cbc'], serverHostKey: '^ssh-rsa', hmac: '-hmac-sha1', compress: '^zlib@openssh.com,zlib' },
        })
        const viaCommand = host({ id: 'c', name: 'Via command', host: 'internal', proxyCommand: 'cloudflared access ssh --hostname %h' })
        const all = [bastion, web, viaCommand]
        const out = buildSshConfigExport([web, viaCommand], { lookup: lookupIn(all) })

        assert.deepEqual(out.hosts.map(h => [h.alias, h.addedAsJump]), [['web-1', false], ['via-command', false], ['bastion', true]])
        assert.ok(out.text.includes('# Dari: Web 1 (Prod/Web)\nHost web-1\n    HostName 10.0.0.11\n    User deploy\n'), out.text)
        assert.ok(out.text.includes('    IdentityFile "C:\\Users\\Me Too\\key"\n    PreferredAuthentications publickey\n    IdentitiesOnly yes\n    ProxyJump bastion\n'), out.text)
        assert.ok(out.text.includes('    # Postgres\n    LocalForward 15432 db.internal:5432\n    LocalForward *:8080 [::1]:80\n    RemoteForward 9000 127.0.0.1:3000\n    DynamicForward [::1]:1080\n'), out.text)
        assert.ok(out.text.includes('    Compression yes\n'), out.text)
        assert.doesNotMatch(out.text, /password/i)

        const back = new Map(parseSshConfigHosts(out.text).map(p => [p.name, p]))
        assert.deepEqual([...back.keys()], ['web-1', 'via-command', 'bastion'])
        assert.deepEqual(connection(back.get('web-1')!), { ...connection(web), jumpHosts: ['bastion'] })
        assert.deepEqual(connection(back.get('via-command')!), connection(viaCommand))
        assert.deepEqual(connection(back.get('bastion')!), connection(bastion))
    })

    it('follows jump chains, keeps ~/.ssh/config aliases and user@host hops, and dedupes aliases', () => {
        const fromConfig = host({ id: 'cfg-gw', name: 'Gateway', host: 'gw.example.com' }, 'sshConfig')
        const takenByConfig = host({ id: 'cfg-db', name: 'db', host: 'db.example.com' }, 'sshConfig')
        const hop2 = host({ id: 'h2', name: 'Hop', host: 'hop2', jumpHost: 'Gateway' })
        const hop1 = host({ id: 'h1', name: 'Hop', host: 'hop1', jumpHost: 'h2' })
        const db = host({ id: 'd', name: 'DB', host: 'db.internal', jumpHost: ['h1', 'admin@[fe80::1]:2200', 'nowhere at all'] })
        const all = [fromConfig, takenByConfig, hop2, hop1, db]
        const out = buildSshConfigExport([db], { lookup: lookupIn(all), reserved: ['Gateway', 'db'] })

        assert.deepEqual(out.hosts.map(h => `${h.id}=${h.alias}`), ['d=db-2', 'h1=hop', 'h2=hop-2'])
        assert.ok(out.text.includes('# Dari: jump host "nowhere at all" was not found\nHost db-2\n'), out.text)
        assert.ok(out.text.includes('    ProxyJump hop,admin@[fe80::1]:2200\n'), out.text)
        assert.ok(out.text.includes('Host hop\n    HostName hop1\n    ProxyJump hop-2\n'), out.text)
        assert.ok(out.text.includes('Host hop-2\n    HostName hop2\n    ProxyJump Gateway\n'), out.text)
    })

    it('writes settings OpenSSH lacks as comments', () => {
        const p = host({
            id: 'x', name: 'Odd', host: 'odd', user: '$DEPLOY_USER', auth: 'password', remotePath: '/var/www/it\'s',
            proxy: { type: 'socks5', host: '127.0.0.1', port: 1080 }, term: 'vt100', backspace: 'ctrl-h', loginScripts: [{ expect: 'a', send: 'b' }],
            keepaliveInterval: 0, forwards: [{ type: 'Local', port: 0, targetAddress: 'a', targetPort: 1 }],
        })
        const text = buildSshConfigExport([p], { lookup: () => undefined }).text
        assert.ok(text.includes('# Dari: user name from the environment variable DEPLOY_USER\n'), text)
        assert.ok(text.includes('    # Dari: connects through the SOCKS5 proxy 127.0.0.1:1080; OpenSSH has no proxy setting.\n'), text)
        assert.ok(text.includes('    # ProxyCommand nc -X 5 -x 127.0.0.1:1080 %h %p\n'), text)
        assert.ok(text.includes('    # RemoteCommand cd \'/var/www/it\'\\\'\'s\' && exec "$SHELL" -l\n'), text)
        assert.ok(text.includes('# Dari: not in OpenSSH: term vt100, backspace ctrl-h, 1 login script(s)\n'), text)
        assert.ok(text.includes('    # Dari: local forward on a free local port (port 0) has no OpenSSH equivalent\n'), text)
        assert.ok(text.includes('    PreferredAuthentications password\n') && text.includes('    ServerAliveInterval 0\n'), text)
        assert.doesNotMatch(text, /^\s*User /m)
        // a jump host wins over ProxyCommand in both OpenSSH and Dari
        const both = host({ id: 'y', name: 'Both', host: 'y', jumpHost: 'gw.example.com', proxyCommand: 'nc %h %p' })
        assert.ok(buildSshConfigExport([both], { lookup: () => undefined }).text.includes('    ProxyJump gw.example.com\n    # ProxyCommand nc %h %p\n'))
    })

    it('never lets a value start a new directive', () => {
        const p = host({ id: 'z', name: 'Evil\nHost *', host: 'h', user: 'u\n    ProxyCommand calc' })
        const text = buildSshConfigExport([p], { lookup: () => undefined }).text
        assert.doesNotMatch(text, /^\s*(Host \*|ProxyCommand)/m)
        assert.equal(parseSshConfigHosts(text).length, 1)
    })

    it('never lets a forward, an algorithm list or the terminal type start a new directive (SEC-17)', () => {
        const evil = '\n    ProxyCommand calc'
        const p = host({
            id: 'z', name: 'z', host: 'h', user: 'u', term: `xterm${evil}`,
            forwards: [{ type: 'Local', port: 8080, targetAddress: `db${evil}`, targetPort: 5432 }, { type: 'Remote', host: `10.0.0.1${evil}`, port: 9000, targetAddress: 'a', targetPort: 1 }],
            algorithms: { kex: `curve25519-sha256${evil}`, cipher: ['aes128-ctr', `x${evil}`] },
        })
        const text = buildSshConfigExport([p], { lookup: () => undefined }).text
        assert.doesNotMatch(text, /^\s*ProxyCommand/m)
        assert.equal(parseSshConfigHosts(text).length, 1)
    })

    it('adds a managed block above the first Host section, and replaces only that block later', () => {
        const original = '\uFEFFUser global\r\nInclude config.d/*\r\n\r\n# my work server\r\nHost work\r\n    HostName work.example\r\n\r\nHost *\r\n    User root\r\n'
        const first = upsertManagedBlock(original, 'Host a\n    HostName a1\n')
        assert.equal(first.replaced, false)
        assert.ok(first.text.startsWith('\uFEFFUser global\r\nInclude config.d/*\r\n\r\n' + MANAGED_BEGIN + '\r\n'), first.text)
        assert.ok(first.text.includes('Host a\r\n    HostName a1\r\n' + MANAGED_END + '\r\n\r\n# my work server\r\nHost work\r\n'), first.text)
        assert.doesNotMatch(first.text.replace(/\r\n/g, ''), /\n/, 'line endings kept')

        const second = upsertManagedBlock(first.text, 'Host b\n    HostName b1\n')
        assert.equal(second.replaced, true)
        assert.equal(second.text, first.text.replace('Host a\r\n    HostName a1', 'Host b\r\n    HostName b1'))
        assert.equal(stripManagedBlock(second.text), original)
        assert.deepEqual(parseSshConfigHosts(stripManagedBlock(second.text)).map(h => h.name), ['work'])
    })

    it('appends to a file without sections, creates an empty one, and refuses a broken block', () => {
        assert.equal(upsertManagedBlock('', 'Host a\n').text, [MANAGED_BEGIN, '# Written by Dari SSH ("Export Hosts to SSH Config"). Exporting again replaces',
            '# everything between these two lines; edit the hosts in Dari. Passwords are never exported.', '', 'Host a', MANAGED_END, ''].join('\n'))
        const appended = upsertManagedBlock('ServerAliveInterval 10', 'Host a\n').text
        assert.ok(appended.startsWith(`ServerAliveInterval 10\n\n${MANAGED_BEGIN}\n`) && appended.endsWith(`${MANAGED_END}\n`), appended)
        assert.throws(() => upsertManagedBlock(`${MANAGED_BEGIN}\nHost a\n`, 'Host b\n'), /incomplete or appears twice/)
        assert.throws(() => upsertManagedBlock(`${MANAGED_BEGIN}\n${MANAGED_END}\n${MANAGED_BEGIN}\n${MANAGED_END}\n`, 'Host b\n'), /incomplete or appears twice/)
    })
})
