import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { parseAlgorithmSetting, resolveAlgorithms } from '../../src/ssh/algorithms'
import { parseSshConfigHosts } from '../../src/config/sshConfigImport'
import { formToPatch, hostToForm } from '../../src/config/hostForm'

describe('algorithm settings (CONN-09)', () => {
    it('understands OpenSSH +, -, ^ and plain lists', () => {
        const r = resolveAlgorithms({
            kex: '+diffie-hellman-group1-sha1',
            serverHostKey: ['+ssh-rsa', 'ssh-dss'],
            cipher: '-3des-cbc',
            hmac: '^hmac-sha1',
            compress: 'zlib@openssh.com,none',
        })
        assert.deepEqual(r.algorithms, {
            kex: { append: ['diffie-hellman-group1-sha1'] },
            serverHostKey: { append: ['ssh-rsa', 'ssh-dss'] },
            cipher: { remove: ['3des-cbc'] },
            hmac: { prepend: ['hmac-sha1'] },
            compress: ['zlib@openssh.com', 'none'],
        })
        assert.deepEqual(r.unsupported, [])
    })

    it('drops names ssh2 does not implement', () => {
        const r = resolveAlgorithms({ kex: 'sntrup761x25519-sha512@openssh.com,curve25519-sha256', cipher: '+arcfour' })
        assert.deepEqual(r.algorithms, { kex: ['curve25519-sha256'] })
        assert.deepEqual(r.unsupported, ['sntrup761x25519-sha512@openssh.com', 'arcfour'])
        assert.deepEqual(resolveAlgorithms(undefined), { algorithms: {}, unsupported: [] })
    })

    it('validates the setting', () => {
        assert.deepEqual(parseAlgorithmSetting({ kex: '+a', compression: ['zlib'] }), { kex: '+a', compress: ['zlib'] })
        assert.equal(parseAlgorithmSetting({ kexx: 'a' }), 'algorithms.kexx')
        assert.equal(parseAlgorithmSetting({ kex: 5 }), 'algorithms.kex')
        assert.equal(parseAlgorithmSetting(undefined), undefined)
    })

    it('reads KexAlgorithms, HostKeyAlgorithms, Ciphers, MACs and Compression from ~/.ssh/config', () => {
        const [h] = parseSshConfigHosts([
            'Host router',
            '  KexAlgorithms +diffie-hellman-group1-sha1',
            '  HostKeyAlgorithms +ssh-rsa',
            '  Ciphers aes128-cbc,3des-cbc',
            '  MACs hmac-sha1',
            '  Compression yes',
        ].join('\n'))
        assert.deepEqual(h.algorithms, {
            kex: '+diffie-hellman-group1-sha1', serverHostKey: '+ssh-rsa', cipher: 'aes128-cbc,3des-cbc', hmac: 'hmac-sha1', compress: '^zlib@openssh.com,zlib',
        })
    })

    it('round-trips through the host editor and keeps compression', () => {
        const raw = { id: 'r', host: 'h', algorithms: { kex: '+diffie-hellman-group1-sha1', compress: 'zlib' } }
        const form = hostToForm(raw)
        assert.equal(form.algoKex, '+diffie-hellman-group1-sha1')
        assert.deepEqual(formToPatch(form, raw).patch.algorithms, { kex: '+diffie-hellman-group1-sha1', compress: 'zlib' })
        form.algoCipher = '+nope-cipher'
        assert.deepEqual(formToPatch(form, raw).errors.map(e => e.field), ['algoCipher'])
    })
})
