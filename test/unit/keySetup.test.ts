import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { utils as sshUtils } from 'ssh2'
import { ALREADY_MARKER, generateKey, INSTALL_MARKER, installKeyScript, publicKeyLine, suggestKeyPath } from '../../src/ssh/keySetup'
import { sh } from '../../src/sftp/shellFs'

const shAvailable = spawnSync('sh', ['-c', 'mktemp -d >/dev/null']).status === 0

describe('key login setup', () => {
    it('recognizes public key lines', () => {
        const key = generateKey('me@pc')
        assert.equal(publicKeyLine(key.publicKey + '\n'), key.publicKey)
        assert.match(key.publicKey, /^ssh-ed25519 \S+ me@pc$/)
        assert.equal(publicKeyLine('-----BEGIN OPENSSH PRIVATE KEY-----'), undefined)
        assert.equal(publicKeyLine('ssh-rsa not base64!'), undefined)
        assert.equal(publicKeyLine(''), undefined)
    })

    it('creates keys that ssh2 can use, encrypted when a passphrase is given', () => {
        const plain = sshUtils.parseKey(generateKey('a').privateKey)
        assert.ok(!(plain instanceof Error))
        const secret = generateKey('b', 'pass phrase').privateKey
        assert.ok(sshUtils.parseKey(secret) instanceof Error, 'needs the passphrase')
        assert.ok(!(sshUtils.parseKey(secret, 'pass phrase') instanceof Error))
    })

    it('makes the key again when the generator writes one that cannot be read (ssh2, ~1 in 200)', () => {
        const toPair = (k: { privateKey: string, publicKey: string }) => ({ private: k.privateKey, public: k.publicKey })
        const good = toPair(generateKey('x'))
        const other = toPair(generateKey('x'))
        // a private key cut short, like the broken ones ssh2 sometimes writes
        const lines = good.private.trim().split('\n')
        const broken = { private: [lines[0], lines[1].slice(0, -8), ...lines.slice(2)].join('\n'), public: good.public }
        const outputs = [broken, { private: other.private, public: good.public }, good]
        let calls = 0
        const key = generateKey('x', undefined, () => outputs[calls++])
        assert.equal(calls, 3, 'unreadable, then private and public keys that do not match, then good')
        assert.equal(key.privateKey, good.private)
        assert.throws(() => generateKey('x', undefined, () => broken), /Could not create a valid key/)
    })

    it('suggests a key file name that is free', () => {
        const dir = path.join('home', '.ssh')
        const taken = new Set([path.join(dir, 'id_ed25519'), path.join(dir, 'id_ed25519_web-1.pub')])
        assert.equal(suggestKeyPath(dir, 'x', () => false), path.join(dir, 'id_ed25519'))
        assert.equal(suggestKeyPath(dir, 'web-1', p => taken.has(p)), path.join(dir, 'id_ed25519_web-1-2'))
        assert.equal(suggestKeyPath(dir, 'my host!', p => taken.has(p)), path.join(dir, 'id_ed25519_my_host_'))
    })

    it('adds the key to authorized_keys once, keeping existing lines', { skip: shAvailable ? false : 'no POSIX sh' }, () => {
        const home = spawnSync('sh', ['-c', 'mktemp -d']).stdout.toString().trim()
        const run = (script: string) => spawnSync('sh', ['-c', sh(script).replace(/^sh -c /, 'eval ')], { env: { ...process.env, HOME: home } })
        try {
            // an existing file without a trailing newline
            spawnSync('sh', ['-c', `mkdir -p '${home}/.ssh' && printf 'ssh-rsa AAAAold old@key' > '${home}/.ssh/authorized_keys'`])
            const key = generateKey("it's me").publicKey
            const first = run(installKeyScript(key))
            assert.match(first.stdout.toString(), new RegExp(INSTALL_MARKER), first.stderr.toString())
            const second = run(installKeyScript(key))
            assert.match(second.stdout.toString(), new RegExp(ALREADY_MARKER))
            const content = spawnSync('sh', ['-c', `cat '${home}/.ssh/authorized_keys'`]).stdout.toString()
            assert.equal(content, `ssh-rsa AAAAold old@key\n${key}\n`)
        } finally {
            spawnSync('sh', ['-c', `rm -rf '${home}'`])
        }
    })
})
