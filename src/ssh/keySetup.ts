/**
 * "Set up key login" — what ssh-keygen + ssh-copy-id do, without installing anything: create an
 * ed25519 key (or use an existing one) and append its public key to the server's
 * ~/.ssh/authorized_keys over an exec channel, with the permissions sshd's StrictModes expects.
 * No `vscode` import (unit tested).
 */
import * as path from 'path'
import { utils as sshUtils } from 'ssh2'
import { t } from '../core/l10n'
import { shellQuote } from '../core/util'

const KEY_LINE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\r\n]*)?$/

/** One public key line as found in *.pub files; undefined when the text is not one. */
export function publicKeyLine (text: string): string | undefined {
    const line = text.trim().split(/\r?\n/)[0]?.trim() ?? ''
    if (!KEY_LINE.test(line)) {
        return undefined
    }
    // The base64 blob starts with the key type again (RFC 4253 string), e.g. "ssh-ed25519"
    const [type, blob] = line.split(' ')
    const bytes = Buffer.from(blob, 'base64')
    const len = bytes.length >= 4 ? bytes.readUInt32BE(0) : -1
    return len === type.length && bytes.subarray(4, 4 + len).toString('latin1') === type ? line : undefined
}

export interface GeneratedKey {
    privateKey: string
    publicKey: string
}

export type KeyGenerator = (comment: string, passphrase?: string) => { private: string, public: string }

/** Key types the key manager can create (SEC-13); ssh2 writes them in the OpenSSH format */
export type NewKeyType = 'ed25519' | 'rsa' | 'ecdsa'

/** ssh2's generator for one key type; bits: RSA (default 4096) or ECDSA curve size (default 256) */
export function keyGenerator (type: NewKeyType, bits?: number): KeyGenerator {
    return (comment, passphrase) => {
        const encryption = passphrase ? { passphrase, cipher: 'aes256-ctr', rounds: 16 } : {}
        if (type === 'rsa') {
            return sshUtils.generateKeyPairSync('rsa', { bits: bits ?? 4096, comment, ...encryption })
        }
        if (type === 'ecdsa') {
            const curve = bits === 384 || bits === 521 ? bits : 256
            return sshUtils.generateKeyPairSync('ecdsa', { bits: curve, comment, ...encryption })
        }
        return sshUtils.generateKeyPairSync('ed25519', { comment, ...encryption })
    }
}

const ssh2Generator: KeyGenerator = keyGenerator('ed25519')

/**
 * New ed25519 key in OpenSSH format, encrypted when a passphrase is given (like ssh-keygen).
 * ssh2's generator now and then (about 1 in 200 unencrypted keys) writes a private key that
 * neither ssh2 nor OpenSSH can read ("invalid format"), so each key is read back and, if needed,
 * made again.
 */
export function generateKey (comment: string, passphrase?: string, generate: KeyGenerator = ssh2Generator): GeneratedKey {
    for (let attempt = 0; attempt < 10; attempt++) {
        const pair = generate(comment, passphrase)
        const parsed = sshUtils.parseKey(pair.private, passphrase)
        const key = Array.isArray(parsed) ? parsed[0] : parsed
        // Readable, and the private key belongs to the public key that is installed on the server
        if (key && !(key instanceof Error) && key.getPublicSSH().toString('base64') === pair.public.trim().split(/\s+/)[1]) {
            return { privateKey: pair.private, publicKey: pair.public.trim() }
        }
    }
    throw new Error(t('Could not create a valid key'))
}

/** ~/.ssh/id_ed25519 when free, else ~/.ssh/id_ed25519_<host id> (then -2, -3…). */
export function suggestKeyPath (sshDir: string, hostId: string, exists: (p: string) => boolean): string {
    const first = path.join(sshDir, 'id_ed25519')
    if (!exists(first) && !exists(first + '.pub')) {
        return first
    }
    const base = path.join(sshDir, `id_ed25519_${hostId.replace(/[^A-Za-z0-9_-]+/g, '_')}`)
    for (let i = 1; ; i++) {
        const candidate = i === 1 ? base : `${base}-${i}`
        if (!exists(candidate) && !exists(candidate + '.pub')) {
            return candidate
        }
    }
}

export const INSTALL_MARKER = 'DARI-KEY-INSTALLED'
export const ALREADY_MARKER = 'DARI-KEY-PRESENT'

/**
 * POSIX sh script that adds the key to ~/.ssh/authorized_keys once: creates ~/.ssh (700) and the
 * file (600), makes sure the file ends with a newline before appending, and reports which case it was.
 */
export function installKeyScript (keyLine: string): string {
    return [
        'umask 077',
        `K=${shellQuote(keyLine)}`,
        'D="$HOME/.ssh"; F="$D/authorized_keys"',
        'mkdir -p "$D" && chmod 700 "$D" || exit 1',
        '[ -f "$F" ] || : > "$F" || exit 1',
        'chmod 600 "$F"',
        `if grep -qxF "$K" "$F"; then echo ${ALREADY_MARKER}; exit 0; fi`,
        '[ -s "$F" ] && [ -n "$(tail -c 1 "$F")" ] && echo >> "$F"',
        `printf '%s\\n' "$K" >> "$F" && echo ${INSTALL_MARKER}`,
    ].join('\n')
}
