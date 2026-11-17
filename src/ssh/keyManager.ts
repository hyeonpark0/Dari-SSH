/**
 * User key manager (SEC-13), the local side only: finds the SSH key pairs of ~/.ssh and the key
 * files hosts point to, reads what they are (type, size, SHA256 fingerprint, comment, encrypted)
 * without asking for a passphrase, says which hosts use each one, and creates, imports and
 * re-encrypts keys. A passphrase change rewrites the key in the OpenSSH format in-process
 * (ssh2 reads it, Node's crypto gives the key numbers, bcrypt_pbkdf + aes256-ctr like ssh-keygen),
 * so no local ssh-keygen is needed. Nothing here touches a server.
 * No `vscode` import (unit tested).
 */
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { pbkdf as bcryptPbkdf } from 'bcrypt-pbkdf'
import { utils as sshUtils } from 'ssh2'
import { t } from '../core/l10n'
import { AuthProfile } from '../config/authProfiles'
import { expandPath, HostProfile } from '../config/profile'
import { passphraseKey } from '../config/secrets'
import { parseKeyLine } from './authorizedKeys'
import { generateKey, GeneratedKey, keyGenerator, NewKeyType, publicKeyLine } from './keySetup'

/** Tests (unit and E2E) point this at their own folder so the real ~/.ssh is never touched */
export const SSH_DIR_ENV = 'DARI_TEST_SSH_DIR'

/** The keys the connection tries when a host lists none (connection.ts DEFAULT_KEY_FILES) */
export const DEFAULT_KEY_FILES = ['id_ed25519', 'id_ecdsa', 'id_rsa']

/** Larger files are not key files (an RSA 16384 key is about 12 KB) */
const MAX_KEY_FILE = 64 * 1024

/** Files of ~/.ssh that are never keys */
const NOT_KEYS = new Set(['known_hosts', 'known_hosts.old', 'config', 'authorized_keys', 'authorized_keys2', 'environment', 'rc'])

export function sshDirectory (home: string, env: NodeJS.ProcessEnv = process.env): string {
    return env[SSH_DIR_ENV] || path.join(home, '.ssh')
}

export type KeyFormat = 'openssh' | 'pem' | 'pkcs8' | 'ppk' | 'unknown'

/** What a private key file is, read without its passphrase */
export interface KeyInfo {
    format: KeyFormat
    /** ssh-ed25519, ssh-rsa, ecdsa-sha2-nistp256… */
    type?: string
    /** ED25519, RSA, ECDSA… like ssh-keygen -l */
    label?: string
    bits?: number
    /** SHA256:… like ssh-keygen -l */
    fingerprint?: string
    comment: string
    encrypted: boolean
    /** One line for authorized_keys / a .pub file */
    publicKey?: string
    /** The .pub file next to it holds a different key */
    publicMismatch?: boolean
    /** Why the file cannot be used */
    error?: string
}

export function keyFormat (text: string): KeyFormat {
    const head = text.trimStart().slice(0, 200)
    if (head.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')) {
        return 'openssh'
    }
    if (/^-----BEGIN (RSA|EC|DSA) PRIVATE KEY-----/.test(head)) {
        return 'pem'
    }
    if (/^-----BEGIN (ENCRYPTED )?PRIVATE KEY-----/.test(head)) {
        return 'pkcs8'
    }
    if (/^PuTTY-User-Key-File-\d+:/.test(head)) {
        return 'ppk'
    }
    return 'unknown'
}

/** A length-prefixed SSH string at `off` */
function readString (buf: Buffer, off: number): { data: Buffer, next: number } {
    if (off + 4 > buf.length) {
        throw new Error('short')
    }
    const len = buf.readUInt32BE(off)
    if (off + 4 + len > buf.length) {
        throw new Error('short')
    }
    return { data: buf.subarray(off + 4, off + 4 + len), next: off + 4 + len }
}

function opensshBody (text: string): Buffer {
    const m = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/.exec(text)
    if (!m) {
        throw new Error('no end line')
    }
    return Buffer.from(m[1].replace(/\s+/g, ''), 'base64')
}

const MAGIC = Buffer.from('openssh-key-v1\0', 'latin1')

/** The plain part of an OpenSSH private key: cipher and the first public key (readable without the passphrase) */
export function opensshHeader (text: string): { cipher: string, kdf: string, publicBlob: Buffer } | undefined {
    try {
        const buf = opensshBody(text)
        if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) {
            return undefined
        }
        const cipher = readString(buf, MAGIC.length)
        const kdf = readString(buf, cipher.next)
        const kdfOptions = readString(buf, kdf.next)
        if (kdfOptions.next + 4 > buf.length || buf.readUInt32BE(kdfOptions.next) < 1) {
            return undefined
        }
        const pub = readString(buf, kdfOptions.next + 4)
        return { cipher: cipher.data.toString('latin1'), kdf: kdf.data.toString('latin1'), publicBlob: Buffer.from(pub.data) }
    } catch {
        return undefined
    }
}

/** The plain part of a PuTTY key: algorithm, encryption, comment and the public key */
export function ppkHeader (text: string): { encryption: string, comment: string, publicBlob: Buffer } | undefined {
    const lines = text.split(/\r?\n/)
    const value = (name: string): string | undefined => {
        const line = lines.find(l => l.startsWith(name + ':'))
        return line === undefined ? undefined : line.slice(name.length + 1).trim()
    }
    const encryption = value('Encryption')
    const count = Number(value('Public-Lines'))
    const at = lines.findIndex(l => l.startsWith('Public-Lines:'))
    if (encryption === undefined || !Number.isInteger(count) || count < 1 || at < 0 || at + count >= lines.length) {
        return undefined
    }
    const publicBlob = Buffer.from(lines.slice(at + 1, at + 1 + count).join(''), 'base64')
    return publicBlob.length ? { encryption, comment: value('Comment') ?? '', publicBlob } : undefined
}

function isEncryptedError (message: string): boolean {
    return /passphrase|encrypted/i.test(message)
}

function firstKey (parsed: ReturnType<typeof sshUtils.parseKey>): Exclude<ReturnType<typeof sshUtils.parseKey>, Error | unknown[]> | Error {
    return Array.isArray(parsed) ? parsed[0] : parsed
}

/** Fills type / label / bits / fingerprint / publicKey from a public key blob */
function describeBlob (blob: Buffer, comment: string): Partial<KeyInfo> | undefined {
    let type: string
    try {
        type = readString(blob, 0).data.toString('latin1')
    } catch {
        return undefined
    }
    const parsed = parseKeyLine(`${type} ${blob.toString('base64')}`, 1)
    if (parsed.kind !== 'key') {
        return undefined
    }
    return {
        type,
        label: parsed.label,
        bits: parsed.bits,
        fingerprint: parsed.fingerprint,
        publicKey: `${type} ${blob.toString('base64')}${comment ? ' ' + comment : ''}`,
    }
}

/**
 * Reads a private key file (and its .pub when given) without the passphrase. Encrypted
 * OpenSSH and PuTTY keys keep their public key in plain text; for encrypted PEM keys the
 * .pub file is the only way to know which key it is.
 */
export function inspectKey (contents: Buffer | string, pubText?: string): KeyInfo {
    const text = Buffer.isBuffer(contents) ? contents.toString('latin1') : contents
    const format = keyFormat(text)
    const pubLine = pubText === undefined ? undefined : publicKeyLine(pubText)
    const pubBlob = pubLine ? Buffer.from(pubLine.split(' ')[1], 'base64') : undefined
    const pubComment = pubLine?.split(' ').slice(2).join(' ') ?? ''
    const base: KeyInfo = { format, comment: '', encrypted: false }
    if (format === 'unknown') {
        return { ...base, error: publicKeyLine(text) ? t('This is a public key, not a private key') : t('Not a private key file') }
    }

    let blob: Buffer | undefined
    let comment = ''
    let encrypted = false
    let error: string | undefined
    if (format === 'openssh') {
        const header = opensshHeader(text)
        if (!header) {
            return { ...base, error: t('The key file is damaged') }
        }
        blob = header.publicBlob
        encrypted = header.cipher !== 'none'
    } else if (format === 'ppk') {
        const header = ppkHeader(text)
        if (!header) {
            return { ...base, error: t('The key file is damaged') }
        }
        blob = header.publicBlob
        comment = header.comment
        encrypted = header.encryption !== 'none'
    }
    if (!encrypted) {
        const key = firstKey(sshUtils.parseKey(Buffer.isBuffer(contents) ? contents : Buffer.from(contents)))
        if (key instanceof Error) {
            if (isEncryptedError(key.message) && format !== 'openssh' && format !== 'ppk') {
                encrypted = true
            } else {
                error = t('The key cannot be read: {0}', key.message)
            }
        } else if (!key.isPrivateKey()) {
            error = t('This is a public key, not a private key')
        } else {
            blob = key.getPublicSSH()
            comment = key.comment || comment
        }
    }
    if (!blob && pubBlob) {
        blob = pubBlob
    }
    const publicMismatch = !!(blob && pubBlob && !blob.equals(pubBlob))
    if (!comment && pubBlob && blob?.equals(pubBlob)) {
        comment = pubComment
    }
    const described = blob ? describeBlob(blob, comment) : undefined
    if (blob && !described && !error) {
        error = t('The key file is damaged')
    }
    return {
        ...base,
        ...described,
        comment,
        encrypted,
        ...(publicMismatch ? { publicMismatch } : {}),
        ...(error ? { error } : {}),
    }
}

/** Private keys in a folder: files with a matching .pub, and files that start like a private key */
export function scanKeyDir (dir: string): string[] {
    let entries: fs.Dirent[]
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
        return []
    }
    const names = new Set(entries.map(e => e.name))
    const found: string[] = []
    for (const e of entries) {
        const name = e.name
        if (name.endsWith('.pub') || NOT_KEYS.has(name) || name.startsWith('.')) {
            continue
        }
        const file = path.join(dir, name)
        let stat: fs.Stats
        try {
            stat = fs.statSync(file)
        } catch {
            continue
        }
        if (!stat.isFile() || stat.size > MAX_KEY_FILE) {
            continue
        }
        if (names.has(name + '.pub')) {
            found.push(file)
            continue
        }
        try {
            const fd = fs.openSync(file, 'r')
            try {
                const head = Buffer.alloc(200)
                const n = fs.readSync(fd, head, 0, head.length, 0)
                if (keyFormat(head.subarray(0, n).toString('latin1')) !== 'unknown') {
                    found.push(file)
                }
            } finally {
                fs.closeSync(fd)
            }
        } catch {
            // unreadable: not listed
        }
    }
    return found.sort((a, b) => a.localeCompare(b))
}

// ---- who uses a key ----------------------------------------------------------------------------

/**
 * Something that logs in with key files: a host (`dari.hosts` and ~/.ssh/config) or an
 * authentication profile (`dari.authProfiles`, DATA-28).
 */
export interface KeyUser {
    kind: 'host' | 'authProfile'
    id: string
    name: string
    /** Absolute key paths */
    keys: string[]
    /** Lists no key and may use public keys: the connection tries ~/.ssh/id_ed25519, id_ecdsa and id_rsa */
    defaultKeys: boolean
}

export interface KeyUse {
    kind: KeyUser['kind']
    id: string
    name: string
    /** Not listed; used as one of the default keys */
    implicit: boolean
}

export function samePath (a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
    const x = path.resolve(a)
    const y = path.resolve(b)
    return platform === 'win32' || platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y
}

export function hostKeyUsers (profiles: readonly HostProfile[], home: string): KeyUser[] {
    return profiles.map(p => ({
        kind: 'host' as const,
        id: p.id,
        name: p.name,
        keys: p.privateKeys.map(k => path.resolve(expandPath(k, { home, host: p.host, user: p.user }))),
        defaultKeys: !p.privateKeys.length && (p.auth === 'auto' || p.auth === 'publicKey'),
    }))
}

/**
 * Authentication profiles and their keys. A path with `%h` / `%r` depends on the host, so it is
 * left out here; the hosts that use the profile list it with the host filled in.
 */
export function authProfileKeyUsers (profiles: readonly AuthProfile[], home: string): KeyUser[] {
    return profiles.map(p => ({
        kind: 'authProfile' as const,
        id: p.id,
        name: p.name,
        keys: (p.privateKeys ?? []).filter(k => !/%[hr]/.test(k)).map(k => path.resolve(expandPath(k, { home, host: '' }))),
        // a profile without keys leaves the choice to each host, which is counted on its own
        defaultKeys: false,
    }))
}

/** Which users log in with this key file: listed explicitly, or as a default key of ~/.ssh */
export function keyUsers (keyPath: string, users: readonly KeyUser[], home: string, platform: NodeJS.Platform = process.platform): KeyUse[] {
    const isDefault = DEFAULT_KEY_FILES.some(f => samePath(path.join(home, '.ssh', f), keyPath, platform))
    const uses: KeyUse[] = []
    for (const u of users) {
        if (u.keys.some(k => samePath(k, keyPath, platform))) {
            uses.push({ kind: u.kind, id: u.id, name: u.name, implicit: false })
        } else if (u.defaultKeys && isDefault) {
            uses.push({ kind: u.kind, id: u.id, name: u.name, implicit: true })
        }
    }
    return uses
}

// ---- the list ----------------------------------------------------------------------------------

export interface KeyFileInfo extends KeyInfo {
    path: string
    /** File name */
    name: string
    /** In the scanned key folder (else only referenced by a host) */
    inSshDir: boolean
    exists: boolean
    /** path + '.pub' exists */
    hasPublicFile: boolean
    /** Secret store key of a saved passphrase (encrypted keys) */
    secretKey?: string
    users: KeyUse[]
}

export function loadKeyFile (file: string, sshDir: string, users: readonly KeyUser[], home: string): KeyFileInfo {
    const name = path.basename(file)
    const inSshDir = samePath(path.dirname(file), sshDir)
    const common = { path: file, name, inSshDir, users: keyUsers(file, users, home) }
    let contents: Buffer
    try {
        const stat = fs.statSync(file)
        if (!stat.isFile() || stat.size > MAX_KEY_FILE) {
            return { ...common, format: 'unknown', comment: '', encrypted: false, exists: true, hasPublicFile: false, error: t('Not a private key file') }
        }
        contents = fs.readFileSync(file)
    } catch (e) {
        const missing = (e as NodeJS.ErrnoException).code === 'ENOENT'
        return {
            ...common, format: 'unknown', comment: '', encrypted: false, exists: !missing, hasPublicFile: false,
            error: missing ? t('The file does not exist') : t('The key cannot be read: {0}', (e as Error).message),
        }
    }
    let pubText: string | undefined
    try {
        pubText = fs.readFileSync(file + '.pub', 'utf8')
    } catch {
        pubText = undefined
    }
    const info = inspectKey(contents, pubText)
    return { ...common, ...info, exists: true, hasPublicFile: pubText !== undefined, ...(info.encrypted ? { secretKey: passphraseKey(contents) } : {}) }
}

/** Keys of the folder first (by name), then key files hosts point to elsewhere */
export function listKeys (sshDir: string, users: readonly KeyUser[], home: string): KeyFileInfo[] {
    const paths = scanKeyDir(sshDir)
    const referenced: string[] = []
    for (const u of users) {
        for (const k of u.keys) {
            if (![...paths, ...referenced].some(p => samePath(p, k))) {
                referenced.push(k)
            }
        }
    }
    return [...paths, ...referenced.sort((a, b) => a.localeCompare(b))].map(p => loadKeyFile(p, sshDir, users, home))
}

// ---- create / import ---------------------------------------------------------------------------

const DEFAULT_NAMES: Record<NewKeyType, string> = { ed25519: 'id_ed25519', rsa: 'id_rsa', ecdsa: 'id_ecdsa' }

/** id_ed25519 (id_rsa, id_ecdsa) when free with its .pub, else _2, _3… */
export function freeKeyName (sshDir: string, base: string, exists: (p: string) => boolean = fs.existsSync): string {
    for (let i = 1; ; i++) {
        const name = i === 1 ? base : `${base}_${i}`
        if (!exists(path.join(sshDir, name)) && !exists(path.join(sshDir, name + '.pub'))) {
            return name
        }
    }
}

export function defaultKeyName (sshDir: string, type: NewKeyType, exists?: (p: string) => boolean): string {
    return freeKeyName(sshDir, DEFAULT_NAMES[type], exists)
}

/** A file name inside the key folder: no folders, no .pub, nothing ssh uses itself; undefined when fine */
export function keyNameProblem (name: string): string | undefined {
    if (!name.trim()) {
        return t('Enter a file name')
    }
    if (/[\\/]/.test(name) || name === '.' || name === '..' || name !== name.trim()) {
        return t('Enter only a file name, without a folder')
    }
    if (name.endsWith('.pub') || NOT_KEYS.has(name)) {
        return t('{0} cannot be used as a key file name', name)
    }
    return undefined
}

export function generateKeyPair (type: NewKeyType, comment: string, passphrase?: string, bits?: number): GeneratedKey {
    return generateKey(comment, passphrase || undefined, keyGenerator(type, bits))
}

/** Writes the key (owner only, 0600) and its .pub; never replaces an existing file */
export function writeKeyPair (privatePath: string, key: GeneratedKey): void {
    fs.mkdirSync(path.dirname(privatePath), { recursive: true, mode: 0o700 })
    fs.writeFileSync(privatePath, key.privateKey, { mode: 0o600, flag: 'wx' })
    try {
        fs.writeFileSync(privatePath + '.pub', key.publicKey.trim() + '\n', { mode: 0o644, flag: 'wx' })
    } catch (e) {
        fs.rmSync(privatePath, { force: true })
        throw e
    }
}

/**
 * Copies a private key into the key folder after checking that it is one (an encrypted key is
 * fine; its passphrase is asked when it is used). The .pub is copied along, or written from the
 * key when it can be read.
 */
export function importKeyFile (source: string, sshDir: string, name = path.basename(source)): string {
    const problem = keyNameProblem(name)
    if (problem) {
        throw new Error(problem)
    }
    const contents = fs.readFileSync(source)
    if (contents.length > MAX_KEY_FILE) {
        throw new Error(t('{0} is not a private key file', source))
    }
    let pubText: string | undefined
    try {
        pubText = fs.readFileSync(source + '.pub', 'utf8')
    } catch {
        pubText = undefined
    }
    const info = inspectKey(contents, pubText)
    if (info.error) {
        throw new Error(t('{0} cannot be imported: {1}', source, info.error))
    }
    const target = path.join(sshDir, name)
    if (samePath(target, source)) {
        throw new Error(t('{0} is already in {1}', name, sshDir))
    }
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(target, contents, { mode: 0o600, flag: 'wx' })
    const pub = pubText !== undefined && !info.publicMismatch && publicKeyLine(pubText) ? publicKeyLine(pubText) : info.publicKey
    if (pub) {
        try {
            fs.writeFileSync(target + '.pub', pub + '\n', { mode: 0o644, flag: 'wx' })
        } catch {
            // an unrelated .pub of the same name stays; the list shows the mismatch
        }
    }
    return target
}

// ---- passphrase change -------------------------------------------------------------------------

const REENCRYPT_TYPES = new Set(['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521'])

/** The passphrase can be changed in-process (ed25519 / RSA / ECDSA in OpenSSH or PEM format; not PuTTY keys) */
export function canChangePassphrase (info: KeyInfo): boolean {
    return !info.error && (info.format === 'openssh' || info.format === 'pem' || info.format === 'pkcs8') && !!info.type && REENCRYPT_TYPES.has(info.type)
}

function sshStr (data: Buffer | string): Buffer {
    const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
}

function mpint (unsigned: Buffer): Buffer {
    let i = 0
    while (i < unsigned.length && unsigned[i] === 0) {
        i++
    }
    const v = unsigned.subarray(i)
    return sshStr(v.length && v[0] & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v)
}

function jwkPart (jwk: crypto.JsonWebKey, name: keyof crypto.JsonWebKey): Buffer {
    const v = jwk[name]
    if (typeof v !== 'string') {
        throw new Error(`jwk ${String(name)}`)
    }
    return Buffer.from(v, 'base64url')
}

/** The private key fields of the OpenSSH format (sshkey_private_serialize) */
function privateFields (type: string, jwk: crypto.JsonWebKey): Buffer {
    if (type === 'ssh-ed25519') {
        const seed = jwkPart(jwk, 'd')
        const pub = jwkPart(jwk, 'x')
        return Buffer.concat([sshStr(type), sshStr(pub), sshStr(Buffer.concat([seed, pub]))])
    }
    if (type === 'ssh-rsa') {
        return Buffer.concat([sshStr(type), ...(['n', 'e', 'd', 'qi', 'p', 'q'] as const).map(k => mpint(jwkPart(jwk, k)))])
    }
    const curve = type.replace('ecdsa-sha2-', '')
    const point = Buffer.concat([Buffer.from([4]), jwkPart(jwk, 'x'), jwkPart(jwk, 'y')])
    return Buffer.concat([sshStr(type), sshStr(curve), sshStr(point), mpint(jwkPart(jwk, 'd'))])
}

const ROUNDS = 16

/** Builds an OpenSSH private key file, encrypted with aes256-ctr + bcrypt_pbkdf when a passphrase is given */
function writeOpenSsh (publicBlob: Buffer, fields: Buffer, comment: string, passphrase: string | undefined): string {
    const blockLen = passphrase ? 16 : 8
    const check = crypto.randomBytes(4)
    let priv = Buffer.concat([check, check, fields, sshStr(Buffer.from(comment, 'utf8'))])
    const pad: number[] = []
    for (let i = 1; (priv.length + pad.length) % blockLen; i++) {
        pad.push(i & 0xff)
    }
    priv = Buffer.concat([priv, Buffer.from(pad)])
    let cipher = 'none'
    let kdf = 'none'
    let kdfOptions = Buffer.alloc(0)
    if (passphrase) {
        const pass = Buffer.from(passphrase, 'utf8')
        const salt = crypto.randomBytes(16)
        const gen = Buffer.alloc(32 + 16)
        if (bcryptPbkdf(pass, pass.length, salt, salt.length, gen, gen.length, ROUNDS) !== 0) {
            throw new Error(t('Could not encrypt the key'))
        }
        const c = crypto.createCipheriv('aes-256-ctr', gen.subarray(0, 32), gen.subarray(32))
        priv = Buffer.concat([c.update(priv), c.final()])
        gen.fill(0)
        cipher = 'aes256-ctr'
        kdf = 'bcrypt'
        const rounds = Buffer.alloc(4)
        rounds.writeUInt32BE(ROUNDS)
        kdfOptions = Buffer.concat([sshStr(salt), rounds])
    }
    const count = Buffer.alloc(4)
    count.writeUInt32BE(1)
    const body = Buffer.concat([MAGIC, sshStr(cipher), sshStr(kdf), sshStr(kdfOptions), count, sshStr(publicBlob), sshStr(priv)])
    const b64 = body.toString('base64').replace(/.{70}/g, '$&\n').replace(/\n$/, '')
    return `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`
}

export class WrongPassphraseError extends Error { }

/**
 * The same key with a new passphrase (empty / undefined: none), in the OpenSSH format — what
 * `ssh-keygen -p` does. Throws WrongPassphraseError when `oldPassphrase` does not open the key.
 * The result is read back and must be the same key.
 */
export function changeKeyPassphrase (contents: Buffer | string, oldPassphrase: string | undefined, newPassphrase: string | undefined): GeneratedKey {
    const buf = Buffer.isBuffer(contents) ? contents : Buffer.from(contents)
    const key = firstKey(sshUtils.parseKey(buf, oldPassphrase || undefined))
    if (key instanceof Error) {
        if (isEncryptedError(key.message) || /bad decrypt|integrity|checkint/i.test(key.message)) {
            throw new WrongPassphraseError(t('The passphrase is not correct'))
        }
        throw new Error(t('The key cannot be read: {0}', key.message))
    }
    if (!key.isPrivateKey() || !REENCRYPT_TYPES.has(key.type)) {
        throw new Error(t('The passphrase of a {0} key cannot be changed here', key.type))
    }
    const pem = key.getPrivatePEM()
    const jwk = crypto.createPrivateKey(pem).export({ format: 'jwk' })
    const publicBlob = key.getPublicSSH()
    const comment = key.comment || ''
    const privateKey = writeOpenSsh(publicBlob, privateFields(key.type, jwk), comment, newPassphrase || undefined)
    const back = firstKey(sshUtils.parseKey(privateKey, newPassphrase || undefined))
    if (back instanceof Error || !back.getPublicSSH().equals(publicBlob)) {
        throw new Error(t('Could not create a valid key'))
    }
    return { privateKey, publicKey: `${key.type} ${publicBlob.toString('base64')}${comment ? ' ' + comment : ''}` }
}

/** Replaces a key file through a temp file in the same folder (owner only) */
export function replaceKeyFile (file: string, privateKey: string): void {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.dari-${crypto.randomBytes(4).toString('hex')}`)
    fs.writeFileSync(tmp, privateKey, { mode: 0o600, flag: 'wx' })
    try {
        fs.renameSync(tmp, file)
    } catch (e) {
        fs.rmSync(tmp, { force: true })
        throw e
    }
}
