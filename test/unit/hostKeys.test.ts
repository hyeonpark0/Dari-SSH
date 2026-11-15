import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describeHostKey } from '../../src/ssh/hostKey'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import {
    compareHostKey, forgetHostInText, HostKeyCatalog, hostMatchKind, keyFingerprint, parseHostKeyRecords, preferredHostKeyAlgorithms,
    profilesForRecord, recordsForHost, recordTarget, removeRecordFromText,
} from '../../src/ssh/hostKeyCatalog'

/** SSH wire-format public key blob (type + 32 key bytes), base64 */
function blob (type = 'ssh-ed25519', seed = 'a'): string {
    const name = Buffer.from(type)
    const key = crypto.createHash('sha256').update(seed).digest()
    const b = Buffer.alloc(8 + name.length + key.length)
    b.writeUInt32BE(name.length, 0)
    name.copy(b, 4)
    b.writeUInt32BE(key.length, 4 + name.length)
    key.copy(b, 8 + name.length)
    return b.toString('base64')
}

function hashed (name: string, salt = crypto.randomBytes(20)): string {
    return `|1|${salt.toString('base64')}|${crypto.createHmac('sha1', salt).update(name).digest('base64')}`
}

const K1 = blob('ssh-ed25519', 'one')
const K2 = blob('ssh-ed25519', 'two')
const RSA = blob('ssh-rsa', 'rsa')

describe('host key catalog: parsing', () => {
    it('reads entries with their line, source, fingerprint and hashing', () => {
        const text = [
            '# comment',
            `web.example.com,10.0.0.5 ssh-ed25519 ${K1} root@web`,
            '',
            `${hashed('[db]:2222')} ssh-ed25519 ${K2}`,
            `@revoked * ssh-rsa ${RSA}`,
        ].join('\r\n')
        const records = parseHostKeyRecords(text, 'file')
        assert.equal(records.length, 3)
        assert.deepEqual(records.map(r => [r.line, r.hashed, r.marker]), [[2, false, undefined], [4, true, undefined], [5, false, 'revoked']])
        assert.equal(records[0].text, `web.example.com,10.0.0.5 ssh-ed25519 ${K1} root@web`)
        assert.equal(records[0].fingerprint, describeHostKey(Buffer.from(K1, 'base64')).fingerprint)
        assert.match(records[0].fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/)
        assert.equal(keyFingerprint(K2), records[1].fingerprint)
        assert.equal(parseHostKeyRecords(`h ssh-ed25519 ${K1}`, 'extension')[0].source, 'extension')
    })

    it('tells exact names, wildcard matches and hashed entries apart', () => {
        assert.equal(hostMatchKind('web,10.0.0.5', 'web'), 'exact')
        assert.equal(hostMatchKind('WEB', 'web'), 'exact')
        assert.equal(hostMatchKind('*.example.com', 'a.example.com'), 'pattern')
        assert.equal(hostMatchKind('*.example.com,!bad.example.com', 'bad.example.com'), undefined)
        assert.equal(hostMatchKind(hashed('[db]:2222'), '[db]:2222'), 'exact')
        assert.equal(hostMatchKind(hashed('[db]:2222'), 'db'), undefined)
        assert.equal(hostMatchKind('web', '[web]:2222'), undefined)
    })

    it('finds the host an entry names, and the profiles that use it', () => {
        assert.deepEqual(recordTarget({ hosts: 'web' }), { host: 'web', port: 22 })
        assert.deepEqual(recordTarget({ hosts: '*.x,[10.0.0.5]:2222' }), { host: '10.0.0.5', port: 2222 })
        assert.equal(recordTarget({ hosts: '*.x,!y' }), undefined)
        assert.equal(recordTarget({ hosts: hashed('web') }), undefined)

        const profiles = [
            { id: 'a', name: 'A', host: 'db', port: 2222 },
            { id: 'b', name: 'B', host: 'db', port: 22 },
            { id: 'c', name: 'C', host: 'web.example.com', port: 22 },
        ]
        const [hashedRecord] = parseHostKeyRecords(`${hashed('[db]:2222')} ssh-ed25519 ${K1}`, 'file')
        assert.deepEqual(profilesForRecord(hashedRecord, profiles).map(p => p.id), ['a'])
        const [wild] = parseHostKeyRecords(`*.example.com ssh-ed25519 ${K1}`, 'file')
        assert.deepEqual(profilesForRecord(wild, profiles).map(p => p.id), ['c'])
    })
})

describe('host key catalog: editing text', () => {
    const lines = [
        '# keep me',
        `db ssh-ed25519 ${K1}`,
        `${hashed('db')} ssh-rsa ${RSA}`,
        `db,db.internal,10.0.0.9 ssh-ed25519 ${K1}`,
        `[db]:2222 ssh-ed25519 ${K2}`,
        `*.internal,db* ssh-ed25519 ${K2}`,
        `@revoked db ssh-ed25519 ${K2}`,
        `@cert-authority db ssh-ed25519 ${K2}`,
        `other ssh-ed25519 ${K2}`,
    ]

    it('forgets a host like ssh-keygen -R (hashed, lists, not other ports, wildcards or markers)', () => {
        const r = forgetHostInText(lines.join('\n'), 'db')
        assert.equal(r.removed, 3)
        assert.equal(r.patternOnly, 1)
        assert.deepEqual(r.text.split('\n'), [
            '# keep me',
            `db.internal,10.0.0.9 ssh-ed25519 ${K1}`,
            `[db]:2222 ssh-ed25519 ${K2}`,
            `*.internal,db* ssh-ed25519 ${K2}`,
            `@revoked db ssh-ed25519 ${K2}`,
            `@cert-authority db ssh-ed25519 ${K2}`,
            `other ssh-ed25519 ${K2}`,
        ])
        const port = forgetHostInText(lines.join('\r\n') + '\r\n', '[db]:2222')
        assert.equal(port.removed, 1)
        assert.deepEqual(port.text.split('\r\n'), [...lines.filter(l => !l.startsWith('[db]:2222')), ''])
        assert.equal(forgetHostInText('', 'db').removed, 0)
    })

    it('drops a list entry whose only other names are negations', () => {
        assert.equal(forgetHostInText(`db,!db.bad ssh-ed25519 ${K1}\n`, 'db').text, '')
    })

    it('removes one entry by line, or by text when the file moved', () => {
        const text = lines.join('\n')
        const [rec] = parseHostKeyRecords(text, 'file').filter(r => r.hosts === 'other')
        assert.deepEqual(removeRecordFromText(text, rec), { text: lines.slice(0, -1).join('\n'), removed: true })
        const moved = removeRecordFromText('# new first line\n' + text, rec)
        assert.equal(moved.removed, true)
        assert.ok(!moved.text.includes('other '))
        assert.deepEqual(removeRecordFromText('nothing', rec), { text: 'nothing', removed: false })
    })
})

describe('host key catalog: comparing', () => {
    const records = parseHostKeyRecords([`db ssh-ed25519 ${K1}`, `db ssh-rsa ${RSA}`, `@revoked * ssh-ed25519 ${K2}`, `@cert-authority db ssh-ed25519 ${K2}`].join('\n'), 'file')
    const key = (base64: string) => ({ type: describeHostKey(Buffer.from(base64, 'base64')).type, base64, fingerprint: keyFingerprint(base64) })

    it('reports known / changed / unknown / revoked with the stored entries', () => {
        assert.equal(compareHostKey(records, 'db', 22, key(K1)).status, 'known')
        const changed = compareHostKey(records, 'db', 22, key(blob('ssh-ed25519', 'new')))
        assert.equal(changed.status, 'changed')
        assert.deepEqual(changed.stored.map(r => r.keyType), ['ssh-ed25519', 'ssh-rsa', 'ssh-ed25519'])
        assert.equal(compareHostKey(records, 'db', 22, key(blob('ecdsa-sha2-nistp256', 'e'))).status, 'unknown')
        assert.equal(compareHostKey(records, 'web', 22, key(K2)).status, 'revoked')
        assert.equal(recordsForHost(records, 'db', 2222).length, 1) // only the wildcard revocation
    })

    it('asks the server for the stored key types first', () => {
        const defaults = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']
        const supported = [...defaults, 'ssh-dss']
        assert.deepEqual(preferredHostKeyAlgorithms(['ssh-rsa'], defaults, supported), ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa', 'ssh-ed25519', 'ecdsa-sha2-nistp256'])
        assert.deepEqual(preferredHostKeyAlgorithms(['ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp256'], defaults, supported), ['ecdsa-sha2-nistp256', 'ssh-ed25519', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'])
        assert.equal(preferredHostKeyAlgorithms(['sk-ssh-ed25519@openssh.com'], defaults, supported), undefined)
        assert.equal(preferredHostKeyAlgorithms([], defaults, supported), undefined)
    })
})

describe('host key catalog: files', () => {
    it('lists both stores, forgets with a backup, replaces and removes', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-hk-'))
        try {
            const file = path.join(dir, 'known_hosts')
            const original = `# mine\ndb ssh-ed25519 ${K1}\n[db]:2222 ssh-ed25519 ${K2}\n`
            fs.writeFileSync(file, original)
            let extension = [`db ssh-rsa ${RSA}`, `other ssh-ed25519 ${K2}`]
            const store = new KnownHostsStore(file, { get: () => extension, set: async l => { extension = l } })
            const catalog = new HostKeyCatalog(store)

            const all = await catalog.list()
            assert.deepEqual(all.map(r => `${r.source}:${r.line}:${r.hosts}`), ['file:2:db', 'file:3:[db]:2222', 'extension:1:db', 'extension:2:other'])
            assert.equal((await catalog.forHost('db', 22)).length, 2)

            const forgot = await catalog.forget('db', 22)
            assert.deepEqual(forgot, { removed: 2, patternOnly: 0, backup: `${file}.old` })
            assert.equal(fs.readFileSync(`${file}.old`, 'utf8'), original)
            assert.equal(fs.readFileSync(file, 'utf8'), `# mine\n[db]:2222 ssh-ed25519 ${K2}\n`)
            assert.deepEqual(extension, [`other ssh-ed25519 ${K2}`])
            assert.equal(await store.check('db', 22, 'ssh-ed25519', K1), 'unknown')

            const NEW = blob('ssh-ed25519', 'reinstalled')
            const replaced = await catalog.replace('db', 2222, 'ssh-ed25519', NEW)
            assert.equal(replaced.removed, 1)
            assert.equal(replaced.savedTo, 'file')
            assert.equal(await store.check('db', 2222, 'ssh-ed25519', NEW), 'known')
            assert.equal(await store.check('db', 2222, 'ssh-ed25519', K2), 'changed')
            assert.equal(fs.readFileSync(file, 'utf8'), `# mine\n[db]:2222 ssh-ed25519 ${NEW}\n`)

            const [other] = (await catalog.list()).filter(r => r.hosts === 'other')
            assert.deepEqual(await catalog.remove(other), { removed: true })
            assert.deepEqual(extension, [])
            const [mine] = (await catalog.list()).filter(r => r.source === 'file')
            assert.deepEqual(await catalog.remove(mine), { removed: true, backup: `${file}.old` })
            assert.equal(fs.readFileSync(file, 'utf8'), '# mine\n')
            assert.deepEqual(await catalog.remove(mine), { removed: false })
            assert.deepEqual(fs.readdirSync(dir).sort(), ['known_hosts', 'known_hosts.old'])

            // Nothing stored: no file is created or rewritten
            assert.deepEqual(await new HostKeyCatalog(new KnownHostsStore(path.join(dir, 'none'))).forget('db', 22), { removed: 0, patternOnly: 0 })
            assert.ok(!fs.existsSync(path.join(dir, 'none')))
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
