import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as path from 'path'
import { convertTabbyConfig, defaultTabbyConfigPath, hasLoginScripts, withoutLoginScripts } from '../../src/config/tabbyImport'

describe('import from Tabby (DATA-25)', () => {
    const yaml = `
version: 7
groups:
  - id: g-prod
    name: Prod
  - id: g-web
    name: Web
    parentGroupId: g-prod
profiles:
  - type: local
    name: PowerShell
    options: { command: pwsh }
  - type: ssh
    id: ssh:bastion
    name: Bastion
    group: g-prod
    options:
      host: bastion.example.com
      user: admin
      auth: publicKey
      privateKeys: ['file://C:\\Users\\me\\.ssh\\id_ed25519']
  - type: ssh
    id: ssh:web
    name: Web 1
    group: g-web
    behaviorOnSessionEnd: reconnect
    options:
      host: 10.0.0.11
      port: 2222
      jumpHost: ssh:bastion
      keepaliveInterval: 15000
      reuseSession: false
      socksProxyHost: 127.0.0.1
      socksProxyPort: 1080
      forwardedPorts:
        - { type: Local, host: 127.0.0.1, port: 15432, targetAddress: db, targetPort: 5432, description: pg }
        - { type: Dynamic, host: 127.0.0.1, port: 1080, targetAddress: '', targetPort: 0, description: '' }
      scripts:
        - { expect: '$ ', send: 'sudo -i', isRegex: false, optional: true }
      input: { backspace: ctrl-h }
      algorithms: { kex: [curve25519-sha256, unknown-kex], hmac: [], cipher: [aes128-ctr] }
  - type: ssh
    name: Default user
    options: { host: plain.example.com }
  - type: ssh
    name: Already here
    options: { host: old.example.com, user: me }
  - type: ssh
    name: No host
    options: {}
`
    let n = 0
    const random = () => `000${++n}`
    const result = convertTabbyConfig(yaml, () => false, (host, _port, user) => host === 'old.example.com' && user === 'me', random)

    it('imports SSH profiles with groups and Tabby defaults', () => {
        assert.equal(result.encrypted, false)
        assert.deepEqual(result.hosts.map(h => h.name), ['Bastion', 'Web 1', 'Default user'])
        const [bastion, web, plain] = result.hosts
        assert.equal(bastion.group, 'Prod')
        assert.equal(web.group, 'Prod/Web')
        assert.equal(bastion.auth, 'publicKey')
        assert.deepEqual(bastion.privateKeys, ['C:\\Users\\me\\.ssh\\id_ed25519'])
        assert.equal(plain.user, 'root', 'Tabby\'s default user')
        assert.equal(plain.port, undefined)
    })

    it('maps jump hosts to the new ids and converts options', () => {
        const [bastion, web] = result.hosts
        assert.equal(web.jumpHost, bastion.id)
        assert.match(String(bastion.id), /^bastion-[a-z0-9]{4}$/)
        assert.equal(web.port, 2222)
        assert.equal(web.keepaliveInterval, 15000)
        assert.equal(web.reuseConnection, false)
        assert.equal(web.onSessionEnd, 'reconnect')
        assert.deepEqual(web.proxy, { type: 'socks5', host: '127.0.0.1', port: 1080 })
        assert.deepEqual(web.forwards, [
            { type: 'Local', host: '127.0.0.1', port: 15432, targetAddress: 'db', targetPort: 5432, description: 'pg' },
            { type: 'Dynamic', host: '127.0.0.1', port: 1080 },
        ])
        assert.deepEqual(web.loginScripts, [{ expect: '$ ', send: 'sudo -i', optional: true }])
        assert.equal(web.backspace, 'ctrl-h')
        assert.deepEqual(web.algorithms, { kex: ['curve25519-sha256'], cipher: ['aes128-ctr'] })
    })

    it('finds and drops login scripts on request (SEC-33)', () => {
        const scripted = result.hosts.filter(hasLoginScripts)
        assert.ok(scripted.length >= 1)
        for (const entry of scripted) {
            const plain = withoutLoginScripts(entry)
            assert.equal(hasLoginScripts(plain), false)
            assert.equal('loginScripts' in plain, false)
            assert.equal(plain.host, entry.host)
        }
        assert.equal(hasLoginScripts({ loginScripts: [] }), false)
    })

    it('skips profiles already present or without an address', () => {
        assert.deepEqual(result.skipped.map(s => s.name), ['Already here', 'No host'])
    })

    it('detects an encrypted vault', () => {
        assert.equal(convertTabbyConfig('encrypted: true\nvault: { contents: abc }\n', () => false, () => false, random).encrypted, true)
    })

    it('knows where Tabby keeps its config', () => {
        assert.match(defaultTabbyConfigPath('win32', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'C:\\Users\\me'), /tabby[\\/]config\.yaml$/)
        assert.equal(defaultTabbyConfigPath('linux', {}, '/home/me'), path.join('/home/me', '.config', 'tabby', 'config.yaml'))
        assert.match(defaultTabbyConfigPath('darwin', {}, '/Users/me'), /Library.Application Support.tabby.config\.yaml$/)
    })
})
