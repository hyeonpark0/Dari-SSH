import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { utils as sshUtils } from 'ssh2'
import { PROFILE_DEFAULTS, HostProfile } from '../../src/config/profile'
import { passphraseKey } from '../../src/config/secrets'
import {
    authProfileKeyUsers, canChangePassphrase, changeKeyPassphrase, defaultKeyName, freeKeyName, generateKeyPair, hostKeyUsers, importKeyFile, inspectKey, keyFormat,
    keyNameProblem, keyUsers, listKeys, replaceKeyFile, samePath, scanKeyDir, sshDirectory, SSH_DIR_ENV, WrongPassphraseError, writeKeyPair,
} from '../../src/ssh/keyManager'

const fingerprint = (blob: Buffer) => 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
const blobOf = (pub: string) => Buffer.from(pub.trim().split(' ')[1], 'base64')
const keygen = spawnSync('ssh-keygen', ['-?']).error === undefined

function tempDir (): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'dari-keys-'))
}

function host (id: string, extra: Partial<HostProfile> = {}): HostProfile {
    return { ...PROFILE_DEFAULTS, id, name: id, host: `${id}.example`, port: 22, privateKeys: [], source: 'settings', unsupported: [], ...extra }
}

/** An encrypted RSA key in the old PEM format (Proc-Type) — its public key is only in the .pub */
function pemEncryptedRsa (): { pem: string, pub: string } {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'pw' }) as string
    const plain = sshUtils.parseKey(privateKey.export({ type: 'pkcs1', format: 'pem' }) as string)
    assert.ok(!(plain instanceof Error) && !Array.isArray(plain))
    return { pem, pub: `ssh-rsa ${plain.getPublicSSH().toString('base64')} old@pem` }
}

describe('user key manager: reading keys', () => {
    it('recognizes key formats', () => {
        assert.equal(keyFormat('-----BEGIN OPENSSH PRIVATE KEY-----\n'), 'openssh')
        assert.equal(keyFormat('\n-----BEGIN RSA PRIVATE KEY-----\n'), 'pem')
        assert.equal(keyFormat('-----BEGIN EC PRIVATE KEY-----'), 'pem')
        assert.equal(keyFormat('-----BEGIN PRIVATE KEY-----'), 'pkcs8')
        assert.equal(keyFormat('-----BEGIN ENCRYPTED PRIVATE KEY-----'), 'pkcs8')
        assert.equal(keyFormat('PuTTY-User-Key-File-3: ssh-ed25519\n'), 'ppk')
        assert.equal(keyFormat('ssh-ed25519 AAAA me'), 'unknown')
    })

    it('reads ed25519, RSA and ECDSA keys, plain and encrypted, without the passphrase', () => {
        const cases = [
            { type: 'ed25519' as const, bits: undefined, label: 'ED25519', size: 256, sshType: 'ssh-ed25519' },
            { type: 'rsa' as const, bits: 2048, label: 'RSA', size: 2048, sshType: 'ssh-rsa' },
            { type: 'ecdsa' as const, bits: 384, label: 'ECDSA', size: 384, sshType: 'ecdsa-sha2-nistp384' },
        ]
        for (const c of cases) {
            for (const pass of [undefined, 'secret']) {
                const key = generateKeyPair(c.type, `me@${c.type}`, pass, c.bits)
                // without the .pub: the comment of an encrypted OpenSSH key is inside the encrypted part
                const alone = inspectKey(key.privateKey)
                assert.equal(alone.format, 'openssh')
                assert.equal(alone.type, c.sshType)
                assert.equal(alone.label, c.label)
                assert.equal(alone.bits, c.size)
                assert.equal(alone.encrypted, !!pass)
                assert.equal(alone.fingerprint, fingerprint(blobOf(key.publicKey)))
                assert.equal(alone.comment, pass ? '' : `me@${c.type}`)
                assert.equal(alone.error, undefined)
                const withPub = inspectKey(Buffer.from(key.privateKey), key.publicKey + '\n')
                assert.equal(withPub.comment, `me@${c.type}`)
                assert.equal(withPub.publicKey, key.publicKey)
                assert.equal(withPub.publicMismatch, undefined)
                assert.ok(canChangePassphrase(withPub))
            }
        }
    })

    it('reads an encrypted PEM key through its .pub, and flags a .pub of another key', () => {
        const { pem, pub } = pemEncryptedRsa()
        const info = inspectKey(pem, pub)
        assert.deepEqual([info.format, info.encrypted, info.label, info.bits, info.comment, info.fingerprint], ['pem', true, 'RSA', 2048, 'old@pem', fingerprint(blobOf(pub))])
        const blind = inspectKey(pem)
        assert.deepEqual([blind.encrypted, blind.fingerprint, blind.error], [true, undefined, undefined])
        const other = generateKeyPair('ed25519', 'x')
        const mixed = inspectKey(other.privateKey, pub)
        assert.equal(mixed.publicMismatch, true)
        assert.equal(mixed.fingerprint, fingerprint(blobOf(other.publicKey)))
    })

    it('reads the public part of an encrypted PuTTY key', () => {
        const key = generateKeyPair('ed25519', 'putty')
        const b64 = blobOf(key.publicKey).toString('base64')
        const ppk = ['PuTTY-User-Key-File-3: ssh-ed25519', 'Encryption: aes256-cbc', 'Comment: from putty', 'Public-Lines: 1', b64, 'Key-Derivation: Argon2id', 'Private-Lines: 1', 'AAAA', 'Private-MAC: 00'].join('\n')
        const info = inspectKey(ppk)
        assert.deepEqual([info.format, info.encrypted, info.comment, info.fingerprint, info.error], ['ppk', true, 'from putty', fingerprint(blobOf(key.publicKey)), undefined])
        assert.equal(canChangePassphrase(info), false, 'PuTTY keys stay in their format')
    })

    it('reports broken files and public keys', () => {
        const key = generateKeyPair('ed25519', 'x')
        const lines = key.privateKey.trim().split('\n')
        assert.match(inspectKey('-----BEGIN OPENSSH PRIVATE KEY-----\nnot base64 at all\n-----END OPENSSH PRIVATE KEY-----\n').error ?? '', /damaged/)
        // the header is fine, the private part is cut short
        const cut = [lines[0], ...lines.slice(1, -2), lines[lines.length - 1]].join('\n')
        assert.ok(inspectKey(cut).error)
        assert.match(inspectKey('-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n').error ?? '', /cannot be read/)
        assert.match(inspectKey(key.publicKey).error ?? '', /public key/)
        assert.match(inspectKey('hello').error ?? '', /Not a private key/)
        assert.equal(canChangePassphrase(inspectKey(cut)), false)
    })
})

describe('user key manager: the key folder', () => {
    it('uses the test folder from the environment', () => {
        assert.equal(sshDirectory('/home/me', {}), path.join('/home/me', '.ssh'))
        assert.equal(sshDirectory('/home/me', { [SSH_DIR_ENV]: '/tmp/x' }), '/tmp/x')
    })

    it('finds key pairs and private keys, skips the other files of ~/.ssh', () => {
        const dir = tempDir()
        try {
            writeKeyPair(path.join(dir, 'id_ed25519'), generateKeyPair('ed25519', 'a'))
            const rsa = generateKeyPair('rsa', 'b', 'pw', 2048)
            fs.writeFileSync(path.join(dir, 'work_rsa'), rsa.privateKey) // no .pub
            fs.writeFileSync(path.join(dir, 'broken'), 'garbage')
            fs.writeFileSync(path.join(dir, 'broken.pub'), 'garbage')
            for (const other of ['known_hosts', 'config', 'authorized_keys', 'notes.txt', 'lonely.pub']) {
                fs.writeFileSync(path.join(dir, other), 'ssh-ed25519 AAAA\n')
            }
            fs.mkdirSync(path.join(dir, 'sub'))
            assert.deepEqual(scanKeyDir(dir).map(p => path.basename(p)), ['broken', 'id_ed25519', 'work_rsa'])
            assert.deepEqual(scanKeyDir(path.join(dir, 'missing')), [])

            const elsewhere = path.join(dir, 'sub', 'deploy')
            const users = hostKeyUsers([host('web', { privateKeys: [path.join(dir, 'work_rsa'), elsewhere] })], dir)
            const list = listKeys(dir, users, dir)
            assert.deepEqual(list.map(k => [k.name, k.inSshDir, k.exists, k.hasPublicFile, !!k.error, k.encrypted]), [
                ['broken', true, true, true, true, false],
                ['id_ed25519', true, true, true, false, false],
                ['work_rsa', true, true, false, false, true],
                ['deploy', false, false, false, true, false],
            ])
            assert.equal(list[2].secretKey, passphraseKey(fs.readFileSync(path.join(dir, 'work_rsa'))))
            assert.equal(list[1].secretKey, undefined)
            assert.deepEqual(list[2].users.map(u => u.id), ['web'])
            assert.equal(list[2].fingerprint, fingerprint(blobOf(rsa.publicKey)))
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('writes new keys owner-only and never over an existing file', () => {
        const dir = tempDir()
        try {
            const file = path.join(dir, 'k', 'id_ecdsa')
            writeKeyPair(file, generateKeyPair('ecdsa', 'c'))
            if (process.platform !== 'win32') {
                assert.equal(fs.statSync(file).mode & 0o777, 0o600)
                assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
            }
            assert.throws(() => writeKeyPair(file, generateKeyPair('ecdsa', 'c')), /EEXIST/)
            assert.equal(defaultKeyName(path.dirname(file), 'ecdsa'), 'id_ecdsa_2')
            assert.equal(defaultKeyName(path.dirname(file), 'rsa'), 'id_rsa')
            assert.equal(freeKeyName('/x', 'id', p => p.endsWith(`${path.sep}id.pub`) || p.endsWith(`${path.sep}id_2`)), 'id_3')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('checks key file names', () => {
        assert.equal(keyNameProblem('id_work'), undefined)
        assert.ok(keyNameProblem(''))
        assert.ok(keyNameProblem('a/b'))
        assert.ok(keyNameProblem('..\\x'))
        assert.ok(keyNameProblem('k.pub'))
        assert.ok(keyNameProblem('known_hosts'))
        assert.ok(keyNameProblem(' k'))
    })

    it('imports a key with its .pub, refuses public keys, broken files and taken names', () => {
        const src = tempDir()
        const dir = path.join(tempDir(), '.ssh')
        try {
            const key = generateKeyPair('ed25519', 'imported', 'pw')
            fs.writeFileSync(path.join(src, 'laptop'), key.privateKey)
            fs.writeFileSync(path.join(src, 'laptop.pub'), key.publicKey + '\n')
            const target = importKeyFile(path.join(src, 'laptop'), dir)
            assert.equal(target, path.join(dir, 'laptop'))
            assert.equal(fs.readFileSync(target, 'utf8'), key.privateKey)
            assert.equal(fs.readFileSync(target + '.pub', 'utf8'), key.publicKey + '\n')
            if (process.platform !== 'win32') {
                assert.equal(fs.statSync(target).mode & 0o777, 0o600)
            }
            assert.throws(() => importKeyFile(path.join(src, 'laptop'), dir), /EEXIST/)
            // an unencrypted key without .pub gets one written from the key
            const plain = generateKeyPair('rsa', 'plain', undefined, 2048)
            fs.writeFileSync(path.join(src, 'plain'), plain.privateKey)
            importKeyFile(path.join(src, 'plain'), dir, 'renamed')
            assert.equal(fs.readFileSync(path.join(dir, 'renamed.pub'), 'utf8'), plain.publicKey + '\n')
            assert.throws(() => importKeyFile(path.join(src, 'laptop.pub'), dir, 'x'), /public key/)
            fs.writeFileSync(path.join(src, 'junk'), 'nothing')
            assert.throws(() => importKeyFile(path.join(src, 'junk'), dir), /cannot be imported/)
            assert.throws(() => importKeyFile(path.join(src, 'plain'), dir, 'a/b'), /without a folder/)
            assert.throws(() => importKeyFile(target, dir), /already in/)
        } finally {
            fs.rmSync(src, { recursive: true, force: true })
            fs.rmSync(path.dirname(dir), { recursive: true, force: true })
        }
    })
})

describe('user key manager: which hosts use a key', () => {
    const home = path.resolve('/home/me')
    const sshDir = path.join(home, '.ssh')
    const profiles = [
        host('tilde', { privateKeys: ['~/.ssh/id_work'] }),
        host('token', { host: 'db', user: 'admin', privateKeys: ['~/.ssh/%r_%h'] }),
        host('absolute', { privateKeys: [path.join(sshDir, 'id_work'), path.join(sshDir, 'other')] }),
        host('defaults'),
        host('pubkey-defaults', { auth: 'publicKey' }),
        host('password', { auth: 'password' }),
        host('agent', { auth: 'agent' }),
        host('config', { source: 'sshConfig', privateKeys: ['~/.ssh/id_ed25519'] }),
    ]
    const users = hostKeyUsers(profiles, home)

    it('expands ~ and %r / %h like the connection', () => {
        assert.deepEqual(users.find(u => u.id === 'token')?.keys, [path.join(sshDir, 'admin_db')])
        assert.deepEqual(users.filter(u => u.defaultKeys).map(u => u.id), ['defaults', 'pubkey-defaults'])
    })

    it('lists explicit users, and default-key users for ~/.ssh/id_ed25519, id_ecdsa and id_rsa', () => {
        assert.deepEqual(keyUsers(path.join(sshDir, 'id_work'), users, home).map(u => [u.id, u.implicit]), [['tilde', false], ['absolute', false]])
        assert.deepEqual(keyUsers(path.join(sshDir, 'admin_db'), users, home).map(u => u.id), ['token'])
        assert.deepEqual(keyUsers(path.join(sshDir, 'id_ed25519'), users, home).map(u => [u.id, u.implicit]), [['defaults', true], ['pubkey-defaults', true], ['config', false]])
        assert.deepEqual(keyUsers(path.join(sshDir, 'id_rsa'), users, home).map(u => u.id), ['defaults', 'pubkey-defaults'])
        assert.deepEqual(keyUsers(path.join(sshDir, 'id_dsa'), users, home), [])
        assert.deepEqual(keyUsers(path.join(home, 'elsewhere', 'id_rsa'), users, home), [])
    })

    it('compares paths without case on Windows and macOS', () => {
        assert.ok(samePath('/a/B', '/a/b', 'win32'))
        assert.ok(samePath('/a/B', '/a/b', 'darwin'))
        assert.ok(!samePath('/a/B', '/a/b', 'linux'))
        assert.deepEqual(keyUsers(path.join(sshDir, 'ID_WORK'), users, home, 'win32').map(u => u.id), ['tilde', 'absolute'])
        assert.deepEqual(keyUsers(path.join(sshDir, 'ID_WORK'), users, home, 'linux'), [])
    })

    it('counts authentication profiles that list the key (DATA-28)', () => {
        const auth = authProfileKeyUsers([
            { id: 'ops', name: 'ops', privateKeys: ['~/.ssh/id_work', '~/.ssh/%r_%h'] },
            { id: 'nokeys', name: 'no keys', user: 'admin' },
        ], home)
        assert.deepEqual(auth.map(u => [u.kind, u.id, u.keys, u.defaultKeys]), [
            ['authProfile', 'ops', [path.join(sshDir, 'id_work')], false],
            ['authProfile', 'nokeys', [], false],
        ], 'a path that needs the host is left to the hosts')
        assert.deepEqual(keyUsers(path.join(sshDir, 'id_work'), [...users, ...auth], home).map(u => [u.kind, u.id]),
            [['host', 'tilde'], ['host', 'absolute'], ['authProfile', 'ops']])
        assert.deepEqual(keyUsers(path.join(sshDir, 'id_ed25519'), auth, home), [], 'a profile without keys is not a default-key user')
    })
})

describe('user key manager: passphrase change without ssh-keygen', () => {
    it('adds, changes and removes the passphrase of ed25519, RSA and ECDSA keys', () => {
        for (const type of ['ed25519', 'rsa', 'ecdsa'] as const) {
            const key = generateKeyPair(type, `c-${type}`, undefined, type === 'rsa' ? 2048 : 521)
            const blob = blobOf(key.publicKey)
            const locked = changeKeyPassphrase(key.privateKey, undefined, 'new pass')
            assert.equal(locked.publicKey, key.publicKey)
            const info = inspectKey(locked.privateKey)
            assert.deepEqual([info.format, info.encrypted, info.fingerprint], ['openssh', true, fingerprint(blob)])
            assert.ok(sshUtils.parseKey(locked.privateKey) instanceof Error)
            const opened = sshUtils.parseKey(locked.privateKey, 'new pass')
            assert.ok(!(opened instanceof Error) && !Array.isArray(opened))
            assert.ok(opened.getPublicSSH().equals(blob))
            assert.equal(opened.comment, `c-${type}`)
            // the key still signs like the original
            const data = Buffer.from('dari')
            const original = sshUtils.parseKey(key.privateKey)
            assert.ok(!(original instanceof Error) && !Array.isArray(original))
            assert.ok(original.verify(data, opened.sign(data)))

            assert.throws(() => changeKeyPassphrase(locked.privateKey, 'wrong', 'x'), WrongPassphraseError)
            assert.throws(() => changeKeyPassphrase(locked.privateKey, undefined, 'x'), WrongPassphraseError)
            const changed = changeKeyPassphrase(locked.privateKey, 'new pass', 'other')
            assert.ok(!(sshUtils.parseKey(changed.privateKey, 'other') instanceof Error))
            const open = changeKeyPassphrase(changed.privateKey, 'other', '')
            assert.equal(inspectKey(open.privateKey).encrypted, false)
            assert.ok(!(sshUtils.parseKey(open.privateKey) instanceof Error))
        }
    })

    it('rewrites an encrypted PEM key in the OpenSSH format', () => {
        const { pem, pub } = pemEncryptedRsa()
        const out = changeKeyPassphrase(pem, 'pw', 'next')
        const info = inspectKey(out.privateKey)
        assert.deepEqual([info.format, info.encrypted, info.fingerprint], ['openssh', true, fingerprint(blobOf(pub))])
    })

    it('writes keys OpenSSH reads (when ssh-keygen is installed locally)', { skip: !keygen && 'no local ssh-keygen' }, () => {
        const dir = tempDir()
        try {
            for (const type of ['ed25519', 'rsa', 'ecdsa'] as const) {
                const key = generateKeyPair(type, 'k', undefined, type === 'rsa' ? 2048 : undefined)
                const file = path.join(dir, `k_${type}`)
                writeKeyPair(file, changeKeyPassphrase(key.privateKey, undefined, 'p w'))
                if (process.platform !== 'win32') {
                    fs.chmodSync(file, 0o600)
                }
                const r = spawnSync('ssh-keygen', ['-y', '-P', 'p w', '-f', file], { encoding: 'utf8' })
                assert.equal(r.status, 0, r.stderr)
                assert.equal(r.stdout.trim().split(' ').slice(0, 2).join(' '), key.publicKey.split(' ').slice(0, 2).join(' '))
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('replaces the key file through a temp file', () => {
        const dir = tempDir()
        try {
            const file = path.join(dir, 'k')
            fs.writeFileSync(file, 'old')
            replaceKeyFile(file, 'new')
            assert.equal(fs.readFileSync(file, 'utf8'), 'new')
            assert.deepEqual(fs.readdirSync(dir), ['k'])
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
