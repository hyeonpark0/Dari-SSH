/**
 * authorized_keys manager: reads ~/.ssh/authorized_keys (and authorized_keys2) of the login account
 * — or, read-only, of another account as root / with passwordless `sudo -n` — parses every line
 * the way sshd does (options with quoted commas, comments, blank and invalid lines are all kept),
 * computes the SHA256 fingerprints locally (the same text as `ssh-keygen -lf`) and writes changes
 * back safely: a temp file in the same folder with the old mode and group, a backup
 * `authorized_keys.dari-bak`, a hash check right before `mv` so a file changed since it was read
 * is never overwritten. Nothing is installed: only sh, cat, stat, cksum / sha256sum, cp, mv.
 * No `vscode` import (unit tested).
 */
import * as crypto from 'crypto'
import { t } from '../core/l10n'
import { shellQuote } from '../core/util'

export const AUTHKEYS_MARKER = '@@dari-authkeys 1'
export const AUTHKEYS_WRITE_MARKER = '@@dari-authkeys-write 1'
export const BACKUP_SUFFIX = '.dari-bak'
export const KEY_FILE_NAMES = ['authorized_keys', 'authorized_keys2'] as const
export type KeyFileName = typeof KEY_FILE_NAMES[number]

/** Key types sshd knows (OpenSSH 9), with the label `ssh-keygen -l` prints */
const KEY_TYPES: Record<string, string> = {
    'ssh-ed25519': 'ED25519',
    'ssh-rsa': 'RSA',
    'ssh-dss': 'DSA',
    'ecdsa-sha2-nistp256': 'ECDSA',
    'ecdsa-sha2-nistp384': 'ECDSA',
    'ecdsa-sha2-nistp521': 'ECDSA',
    'sk-ssh-ed25519@openssh.com': 'ED25519-SK',
    'sk-ecdsa-sha2-nistp256@openssh.com': 'ECDSA-SK',
    'ssh-ed25519-cert-v01@openssh.com': 'ED25519-CERT',
    'ssh-rsa-cert-v01@openssh.com': 'RSA-CERT',
    'ssh-dss-cert-v01@openssh.com': 'DSA-CERT',
    'ecdsa-sha2-nistp256-cert-v01@openssh.com': 'ECDSA-CERT',
    'ecdsa-sha2-nistp384-cert-v01@openssh.com': 'ECDSA-CERT',
    'ecdsa-sha2-nistp521-cert-v01@openssh.com': 'ECDSA-CERT',
    'sk-ssh-ed25519-cert-v01@openssh.com': 'ED25519-SK-CERT',
    'sk-ecdsa-sha2-nistp256-cert-v01@openssh.com': 'ECDSA-SK-CERT',
}

/** Options of OpenSSH 9 (sshd(8) AUTHORIZED_KEYS FILE FORMAT); true: takes a "value" */
const OPTIONS: Record<string, boolean> = {
    'agent-forwarding': false,
    'cert-authority': false,
    command: true,
    environment: true,
    'expiry-time': true,
    from: true,
    'no-agent-forwarding': false,
    'no-port-forwarding': false,
    'no-pty': false,
    'no-user-rc': false,
    'no-x11-forwarding': false,
    permitlisten: true,
    permitopen: true,
    'port-forwarding': false,
    principals: true,
    pty: false,
    'no-touch-required': false,
    'verify-required': false,
    restrict: false,
    tunnel: true,
    'user-rc': false,
    'x11-forwarding': false,
}

export interface KeyOption {
    /** As written (sshd compares case-insensitively) */
    name: string
    /** Without the quotes, \" turned into " */
    value?: string
}

interface LineBase {
    /** 1-based line number in the file */
    line: number
    /** The line as written (without the line break) */
    raw: string
}

export interface KeyEntry extends LineBase {
    kind: 'key'
    options: KeyOption[]
    /** The option text as written ('' when none) */
    optionsText: string
    type: string
    /** The base64 blob as written */
    blob: string
    comment: string
    /** SHA256:… like ssh-keygen -l */
    fingerprint: string
    /** Key size as ssh-keygen -l prints it; undefined when not known (certificates of RSA / DSA, unknown types) */
    bits?: number
    /** ED25519, RSA, ECDSA… */
    label: string
    /** Things sshd may not accept (unknown option, missing value) */
    warnings: string[]
}

export interface OtherLine extends LineBase {
    kind: 'blank' | 'comment'
}

export interface InvalidLine extends LineBase {
    kind: 'invalid'
    error: string
}

export type AuthorizedKeyLine = KeyEntry | OtherLine | InvalidLine

/** A length-prefixed SSH string (RFC 4251) at `off`; undefined when the buffer is too short */
function sshString (buf: Buffer, off: number): { data: Buffer, next: number } | undefined {
    if (off + 4 > buf.length) {
        return undefined
    }
    const len = buf.readUInt32BE(off)
    if (off + 4 + len > buf.length) {
        return undefined
    }
    return { data: buf.subarray(off + 4, off + 4 + len), next: off + 4 + len }
}

function bitLength (mpint: Buffer): number {
    let i = 0
    while (i < mpint.length && mpint[i] === 0) {
        i++
    }
    if (i === mpint.length) {
        return 0
    }
    return (mpint.length - i - 1) * 8 + (32 - Math.clz32(mpint[i]))
}

/** The key size `ssh-keygen -l` prints */
export function keyBits (type: string, blob: Buffer): number | undefined {
    const base = type.replace(/-cert-v01@openssh\.com$/, '')
    if (base === 'ssh-ed25519' || base === 'sk-ssh-ed25519@openssh.com' || base === 'sk-ecdsa-sha2-nistp256@openssh.com') {
        return 256
    }
    const ec = /^ecdsa-sha2-nistp(\d+)$/.exec(base)
    if (ec) {
        return Number(ec[1])
    }
    if (base !== type) {
        return undefined
    }
    // ssh-rsa: string type, mpint e, mpint n; ssh-dss: string type, mpint p, …
    const head = sshString(blob, 0)
    const first = head && sshString(blob, head.next)
    if (type === 'ssh-rsa') {
        const n = first && sshString(blob, first.next)
        return n ? bitLength(n.data) : undefined
    }
    if (type === 'ssh-dss') {
        return first ? bitLength(first.data) : undefined
    }
    return undefined
}

/** SHA256:… of the key blob, like ssh-keygen -l (base64 without padding) */
export function fingerprintOf (blob: Buffer): string {
    return 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
}

/** The line `ssh-keygen -lf` prints for a key */
export function keygenLine (k: KeyEntry): string {
    return `${k.bits ?? '?'} ${k.fingerprint} ${k.comment || 'no comment'} (${k.label})`
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The fields after the type string, per key type (a cut-off or padded blob does not parse) */
const BLOB_FIELDS: Record<string, number> = {
    'ssh-ed25519': 1,
    'ssh-rsa': 2,
    'ssh-dss': 4,
    'ecdsa-sha2-nistp256': 2,
    'ecdsa-sha2-nistp384': 2,
    'ecdsa-sha2-nistp521': 2,
    'sk-ssh-ed25519@openssh.com': 2,
    'sk-ecdsa-sha2-nistp256@openssh.com': 3,
}

/** The blob has exactly the fields of its type (certificates: at least a nonce) */
function completeBlob (type: string, bytes: Buffer): boolean {
    let field = sshString(bytes, 0)
    const fields: Buffer[] = []
    while (field && field.next <= bytes.length) {
        const next = field.next
        if (next === bytes.length) {
            break
        }
        field = sshString(bytes, next)
        if (!field) {
            return false
        }
        fields.push(field.data)
    }
    const want = BLOB_FIELDS[type]
    if (want === undefined) {
        return fields.length >= 1
    }
    if (fields.length !== want) {
        return false
    }
    return !type.includes('ed25519') || fields[0].length === 32
}

/** `type blob [comment]` → key fields, an error, or undefined when `type` is not a key type */
function readKey (text: string, known: boolean): Omit<KeyEntry, 'line' | 'raw' | 'kind' | 'options' | 'optionsText' | 'warnings'> | string | undefined {
    const m = /^(\S+)(?:[ \t]+(\S+))?(?:[ \t]+(.*))?$/.exec(text)
    if (!m) {
        return undefined
    }
    const [, type, blob, comment] = m
    if (known && !(type in KEY_TYPES)) {
        return undefined
    }
    if (!blob) {
        return known ? t('no key data after the key type {0}', type) : undefined
    }
    if (!BASE64.test(blob)) {
        return known ? t('the key data is not base64') : undefined
    }
    const bytes = Buffer.from(blob, 'base64')
    const inner = sshString(bytes, 0)
    if (!inner || inner.data.toString('latin1') !== type || (known && !completeBlob(type, bytes))) {
        // unknown types only count as a key when the blob names the same type
        return known ? t('the key data is not a {0} key (damaged or cut off?)', type) : undefined
    }
    return {
        type,
        blob,
        comment: (comment ?? '').trim(),
        fingerprint: fingerprintOf(bytes),
        bits: keyBits(type, bytes),
        label: KEY_TYPES[type] ?? type,
    }
}

/**
 * The options part (up to the first space or tab outside double quotes), as sshd skips it;
 * undefined when a quote is not closed.
 */
function splitOptions (text: string): { optionsText: string, rest: string } | undefined {
    let quoted = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (c === '\\' && quoted && text[i + 1] === '"') {
            i++
        } else if (c === '"') {
            quoted = !quoted
        } else if (!quoted && (c === ' ' || c === '\t')) {
            return { optionsText: text.slice(0, i), rest: text.slice(i).replace(/^[ \t]+/, '') }
        }
    }
    return quoted ? undefined : { optionsText: text, rest: '' }
}

/** Comma-separated options, commas inside "…" belong to the value */
export function parseOptions (text: string): { options: KeyOption[], warnings: string[] } | string {
    const options: KeyOption[] = []
    const warnings: string[] = []
    let i = 0
    while (i < text.length) {
        const name = /^[A-Za-z0-9-]+/.exec(text.slice(i))?.[0]
        if (!name) {
            return t('unexpected text in the options at {0}', text.slice(i, i + 20))
        }
        i += name.length
        let value: string | undefined
        if (text[i] === '=') {
            if (text[i + 1] !== '"') {
                return t('the value of {0} must be in double quotes', name)
            }
            let j = i + 2
            let v = ''
            while (j < text.length && text[j] !== '"') {
                if (text[j] === '\\' && text[j + 1] === '"') {
                    v += '"'
                    j += 2
                } else {
                    v += text[j++]
                }
            }
            if (j >= text.length) {
                return t('a double quote is not closed')
            }
            value = v
            i = j + 1
        }
        const lower = name.toLowerCase()
        if (!(lower in OPTIONS)) {
            warnings.push(t('unknown option {0}: sshd ignores the whole line if it does not know it', name))
        } else if (OPTIONS[lower] && value === undefined) {
            warnings.push(t('{0} needs a value: sshd ignores the line', name))
        } else if (!OPTIONS[lower] && value !== undefined) {
            warnings.push(t('{0} takes no value: sshd ignores the line', name))
        }
        options.push(value === undefined ? { name } : { name, value })
        if (i < text.length) {
            if (text[i] !== ',') {
                return t('unexpected text in the options at {0}', text.slice(i, i + 20))
            }
            i++
            if (i === text.length) {
                return t('the options end with a comma')
            }
        }
    }
    return { options, warnings }
}

/** One line of an authorized_keys file */
export function parseKeyLine (raw: string, line: number): AuthorizedKeyLine {
    const text = raw.replace(/^[ \t]+/, '').replace(/[ \t\r]+$/, '')
    if (!text) {
        return { line, raw, kind: 'blank' }
    }
    if (text.startsWith('#')) {
        return { line, raw, kind: 'comment' }
    }
    const invalid = (error: string): InvalidLine => ({ line, raw, kind: 'invalid', error })
    const key = (k: Exclude<ReturnType<typeof readKey>, string | undefined>, optionsText: string, options: KeyOption[], warnings: string[]): KeyEntry =>
        ({ line, raw, kind: 'key', options, optionsText, warnings, ...k })
    // like sshd: a key at the start of the line, else options first
    const plain = readKey(text, true) ?? readKey(text, false)
    if (typeof plain === 'string') {
        return invalid(plain)
    }
    if (plain) {
        return key(plain, '', [], [])
    }
    const split = splitOptions(text)
    if (!split) {
        return invalid(t('a double quote is not closed'))
    }
    if (!split.rest) {
        return invalid(t('not a key: no key type found'))
    }
    const opts = parseOptions(split.optionsText)
    if (typeof opts === 'string') {
        return invalid(opts)
    }
    const k = readKey(split.rest, true) ?? readKey(split.rest, false)
    if (typeof k === 'string') {
        return invalid(k)
    }
    if (!k) {
        return invalid(t('unknown key type {0}', split.rest.split(/[ \t]/)[0].slice(0, 40)))
    }
    return key(k, split.optionsText, opts.options, opts.warnings)
}

/** Lines of a file (the last line break does not start an empty line) */
export function splitLines (text: string): string[] {
    if (!text) {
        return []
    }
    const lines = text.split('\n')
    if (lines[lines.length - 1] === '') {
        lines.pop()
    }
    return lines
}

export function parseAuthorizedKeys (text: string): AuthorizedKeyLine[] {
    return splitLines(text).map((raw, i) => parseKeyLine(raw, i + 1))
}

export const isKey = (l: AuthorizedKeyLine): l is KeyEntry => l.kind === 'key'

/** The decoded key blob as base64 (the same key compares equal however it was written) */
export function blobId (blob: string | Buffer): string {
    return (typeof blob === 'string' ? Buffer.from(blob, 'base64') : blob).toString('base64')
}

/** Short summary of the options, e.g. `from="10.0.0.0/8", no-pty` */
export function optionsSummary (k: KeyEntry): string {
    return k.options.map(o => o.value === undefined ? o.name : `${o.name}="${o.value}"`).join(', ')
}

/** Options that limit what the key can do (shown with a lock) */
export function isRestricted (k: KeyEntry): boolean {
    return k.options.some(o => /^(restrict|command|from|no-pty|no-port-forwarding|permitopen|permitlisten|expiry-time|principals)$/i.test(o.name))
}

// ---------------------------------------------------------------- hashes

const CRC_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
        let c = i << 24
        for (let j = 0; j < 8; j++) {
            c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1
        }
        table[i] = c >>> 0
    }
    return table
})()

/** POSIX `cksum` (CRC and size), e.g. `1219131554:3` for "abc" */
export function posixCksum (buf: Buffer): string {
    let crc = 0
    const step = (b: number): void => {
        crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0
    }
    for (const b of buf) {
        step(b)
    }
    for (let n = buf.length; n > 0; n = Math.floor(n / 256)) {
        step(n & 0xff)
    }
    return `${(~crc) >>> 0}:${buf.length}`
}

/** What the write script compares with the file on the server (sha256sum where there is one, else cksum) */
export interface FileHash {
    sha256: string
    cksum: string
}

export function hashOf (buf: Buffer): FileHash {
    return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), cksum: posixCksum(buf) }
}

// ---------------------------------------------------------------- reading

/** Prints one section per file; run as `sh -c "$FS" sh <home> <nonce>` (as the account, root, or sudo -n) */
const FILES_SCRIPT = [
    'for n in authorized_keys authorized_keys2; do',
    '  F="$1/.ssh/$n"',
    '  if [ -L "$F" ] && ! [ -e "$F" ]; then echo "@@file $n dangling"',
    '  elif ! [ -e "$F" ]; then',
    '    if { [ -d "$1/.ssh" ] && ! [ -x "$1/.ssh" ]; } || { [ -d "$1" ] && ! [ -x "$1" ]; }; then echo "@@file $n denied"; else echo "@@file $n missing"; fi',
    '  elif ! [ -f "$F" ]; then echo "@@file $n notfile"',
    '  elif ! [ -r "$F" ]; then echo "@@file $n denied"',
    '  else',
    // GNU and BusyBox stat, else BSD stat
    "    S=$(stat -c '%a %u %g' \"$F\" 2>/dev/null || stat -f '%Lp %u %g' \"$F\" 2>/dev/null)",
    '    L=0; [ -L "$F" ] && L=1',
    '    [ -w "$F" ] && W=1 || W=0',
    '    echo "@@file $n ok ${S:-? ? ?} $L $W"',
    "    cat \"$F\"; printf '\\n@@end-%s\\n' \"$2\"",
    '  fi',
    'done',
].join('\n')

/** sshd settings that matter here (first value wins, as in sshd) */
const SSHD_KEYWORDS = 'include|match|passwordauthentication|kbdinteractiveauthentication|challengeresponseauthentication|pubkeyauthentication|authorizedkeysfile|authenticationmethods'

/**
 * Sent on stdin of `sh -s`: the keys of `user` (default: the login account). Another account's
 * files are read as root or with `sudo -n` (never a password prompt); `nonce` ends each file's
 * content, so the content is passed on byte for byte.
 */
export function readScript (user: string | undefined, nonce: string): string {
    return [
        'export LC_ALL=C',
        `echo '${AUTHKEYS_MARKER}'`,
        'U=$(id -un 2>/dev/null); I=$(id -u)',
        'echo "@@user $U"; echo "@@uid $I"',
        `T=${shellQuote(user ?? '')}; [ -n "$T" ] || T=$U`,
        `N=${shellQuote(nonce)}`,
        'P=; command -v getent >/dev/null 2>&1 && P=$(getent passwd "$T" 2>/dev/null | head -n 1)',
        '[ -n "$P" ] || P=$(awk -F: -v u="$T" \'$1 == u\' /etc/passwd 2>/dev/null | head -n 1)',
        "H=$(printf '%s' \"$P\" | cut -d: -f6)",
        'if [ -z "$H" ]; then',
        '  if [ "$T" = "$U" ]; then H=$HOME; else echo "@@nouser $T"; echo \'@@end\'; exit 0; fi',
        'fi',
        'echo "@@target $T"; echo "@@home $H"',
        'for f in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; do',
        '  [ -e "$f" ] || continue',
        `  if [ -r "$f" ]; then echo "@@sshdfile $f"; awk -v f="$f" 'tolower($0) ~ /^[ \\t]*(${SSHD_KEYWORDS})([ \\t]*=|[ \\t]|$)/ { printf "@@sshd %s\\t%s\\n", f, $0 }' "$f"`,
        '  else echo "@@sshdunreadable $f"',
        '  fi',
        'done',
        `FS=${shellQuote(FILES_SCRIPT)}`,
        'if [ "$T" = "$U" ] || [ "$I" = 0 ]; then echo \'@@via self\'; sh -c "$FS" sh "$H" "$N"',
        "elif ! command -v sudo >/dev/null 2>&1; then echo '@@sudoerr 127 sudo: command not found'; echo '@@via self'; sh -c \"$FS\" sh \"$H\" \"$N\"",
        'elif E=$(sudo -n true 2>&1); then echo \'@@via sudo\'; sudo -n sh -c "$FS" sh "$H" "$N"',
        "else C=$?; echo \"@@sudoerr $C $(printf '%s' \"$E\" | head -n 1)\"; echo '@@via self'; sh -c \"$FS\" sh \"$H\" \"$N\"",
        'fi',
        "echo '@@end'",
        '',
    ].join('\n')
}

export type FileState = 'ok' | 'missing' | 'denied' | 'notfile' | 'dangling'

export interface KeyFile {
    name: KeyFileName
    path: string
    state: FileState
    /** Octal permission bits, e.g. "600" */
    mode?: string
    uid?: number
    gid?: number
    symlink: boolean
    /** The account that read it may write it */
    writable: boolean
    text: string
    hash?: FileHash
    lines: AuthorizedKeyLine[]
}

export type PasswordLogin = 'yes' | 'no' | 'unknown'

export interface SshdSettings {
    /** The main sshd_config was readable */
    read: boolean
    passwordAuthentication?: boolean
    kbdInteractiveAuthentication?: boolean
    pubkeyAuthentication?: boolean
    authorizedKeysFile?: string
    authenticationMethods?: string
    /** Whether a login without a key is possible, from the settings above */
    passwordLogin: PasswordLogin
    /** AuthorizedKeysFile names other files than ~/.ssh/authorized_keys(2): the value */
    otherKeyFiles?: string
}

export interface AuthorizedKeys {
    /** The login account */
    user: string
    uid: number
    /** Whose keys these are */
    target: string
    home: string
    /** How the files were read: as the account itself (or root), or with sudo -n */
    via: 'self' | 'sudo'
    /** Another account than the login account: only shown, never changed */
    readOnly: boolean
    /** Why sudo -n did not work (another account's keys) */
    sudoError?: { code: number, message: string }
    files: KeyFile[]
    sshd: SshdSettings
}

export class NoSuchUserError extends Error { }

/** Glob of sshd's Include → RegExp */
function globRegex (glob: string): RegExp {
    return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$')
}

/** The settings sshd uses for everyone (before the first Match), following Include like sshd */
export function parseSshdLines (lines: { file: string, line: string }[], files: string[]): SshdSettings {
    const byFile = new Map<string, string[]>(files.map(f => [f, []]))
    for (const l of lines) {
        byFile.set(l.file, [...(byFile.get(l.file) ?? []), l.line])
    }
    const MAIN = '/etc/ssh/sshd_config'
    const seen: Record<string, string> = {}
    let stopped = false
    const walk = (file: string, depth: number): void => {
        for (const line of byFile.get(file) ?? []) {
            if (stopped) {
                return
            }
            const m = /^\s*([^\s=]+)\s*(?:=\s*)?(.*?)\s*$/.exec(line)
            if (!m || m[1].startsWith('#')) {
                continue
            }
            const key = m[1].toLowerCase()
            if (key === 'match') {
                // a Match block lasts to the end of the file it is in
                if (file === MAIN) {
                    stopped = true
                }
                return
            }
            if (key === 'include') {
                if (depth > 8) {
                    continue
                }
                for (const pattern of m[2].split(/\s+/).filter(Boolean)) {
                    const abs = pattern.startsWith('/') ? pattern : `/etc/ssh/${pattern}`
                    const re = globRegex(abs)
                    for (const f of [...byFile.keys()].filter(f => re.test(f)).sort()) {
                        walk(f, depth + 1)
                    }
                }
                continue
            }
            if (!(key in seen)) {
                seen[key] = m[2]
            }
        }
    }
    walk(MAIN, 0)
    const yes = (v: string | undefined): boolean | undefined => v === undefined ? undefined : /^yes$/i.test(v)
    // not readable or somewhere else (/usr/etc/ssh on openSUSE): the defaults are not known to apply
    const read = byFile.has(MAIN)
    const s: SshdSettings = {
        read,
        passwordAuthentication: yes(seen.passwordauthentication),
        kbdInteractiveAuthentication: yes(seen.kbdinteractiveauthentication ?? seen.challengeresponseauthentication),
        pubkeyAuthentication: yes(seen.pubkeyauthentication),
        authorizedKeysFile: seen.authorizedkeysfile,
        authenticationMethods: seen.authenticationmethods,
        passwordLogin: 'unknown',
    }
    if (read) {
        const methods = s.authenticationMethods && s.authenticationMethods !== 'any' ? s.authenticationMethods.split(/\s+/) : undefined
        if (methods?.every(list => list.split(',').some(m => m.startsWith('publickey')))) {
            s.passwordLogin = 'no'
        } else if (s.passwordAuthentication === false) {
            // keyboard-interactive (PAM) may still ask for the password
            s.passwordLogin = s.kbdInteractiveAuthentication === false ? 'no' : 'unknown'
        } else {
            s.passwordLogin = 'yes'
        }
    }
    if (s.authorizedKeysFile) {
        const files = s.authorizedKeysFile.split(/\s+/).map(f => f.replace(/^%h\//, '').replace(/^~\//, ''))
        if (files.some(f => f !== '.ssh/authorized_keys' && f !== '.ssh/authorized_keys2')) {
            s.otherKeyFiles = s.authorizedKeysFile
        }
    }
    return s
}

/** Parses the output of readScript; throws when the marker is missing */
export function parseReadOutput (out: Buffer, nonce: string): AuthorizedKeys {
    if (!out.includes(AUTHKEYS_MARKER)) {
        throw new Error('no authorized_keys output')
    }
    const r: Partial<AuthorizedKeys> & { files: KeyFile[] } = { files: [], via: 'self' }
    const sshd: { file: string, line: string }[] = []
    const sshdFiles: string[] = []
    const endMark = Buffer.from(`\n@@end-${nonce}\n`)
    let pos = out.indexOf(AUTHKEYS_MARKER)
    while (pos < out.length) {
        let nl = out.indexOf(0x0a, pos)
        if (nl < 0) {
            nl = out.length
        }
        const line = out.subarray(pos, nl).toString('utf8').replace(/\r$/, '')
        pos = nl + 1
        const m = /^@@(\w+)(?: (.*))?$/.exec(line)
        if (!m) {
            continue
        }
        const [, tag, rest = ''] = m
        switch (tag) {
            case 'user': r.user = rest; break
            case 'uid': r.uid = Number(rest); break
            case 'target': r.target = rest; break
            case 'home': r.home = rest; break
            case 'via': r.via = rest === 'sudo' ? 'sudo' : 'self'; break
            case 'nouser': throw new NoSuchUserError(t('There is no account {0} on the server', rest))
            case 'sudoerr': {
                const s = /^(\d+) ?(.*)$/.exec(rest)
                r.sudoError = { code: s ? Number(s[1]) : 1, message: s ? s[2] : rest }
                break
            }
            case 'sshd': {
                const tab = rest.indexOf('\t')
                if (tab > 0) {
                    sshd.push({ file: rest.slice(0, tab), line: rest.slice(tab + 1) })
                }
                break
            }
            case 'sshdfile': sshdFiles.push(rest); break
            case 'file': {
                const [name, state, mode, uid, gid, link, writable] = rest.split(' ')
                if (!(KEY_FILE_NAMES as readonly string[]).includes(name)) {
                    break
                }
                const f: KeyFile = {
                    name: name as KeyFileName,
                    path: `${r.home ?? '~'}/.ssh/${name}`,
                    state: (['ok', 'missing', 'denied', 'notfile', 'dangling'].includes(state) ? state : 'denied') as FileState,
                    symlink: link === '1' || state === 'dangling',
                    writable: writable === '1',
                    text: '',
                    lines: [],
                }
                if (state === 'ok') {
                    if (/^[0-7]+$/.test(mode ?? '')) {
                        f.mode = mode
                    }
                    if (/^\d+$/.test(uid ?? '')) {
                        f.uid = Number(uid)
                    }
                    if (/^\d+$/.test(gid ?? '')) {
                        f.gid = Number(gid)
                    }
                    // the content starts right after the header line; an empty file gives "\n@@end-…" at once
                    const end = out.indexOf(endMark, pos)
                    const content = out.subarray(pos, end >= 0 ? end : out.length)
                    f.text = content.toString('utf8')
                    f.hash = hashOf(content)
                    f.lines = parseAuthorizedKeys(f.text)
                    pos = end >= 0 ? end + endMark.length : out.length
                }
                r.files.push(f)
                break
            }
            case 'end': pos = out.length; break
        }
    }
    if (r.user === undefined || r.uid === undefined || r.home === undefined) {
        throw new Error('incomplete authorized_keys output')
    }
    const target = r.target ?? r.user
    return {
        user: r.user,
        uid: r.uid,
        target,
        home: r.home,
        via: r.via ?? 'self',
        readOnly: target !== r.user,
        sudoError: r.sudoError,
        files: r.files,
        sshd: parseSshdLines(sshd, sshdFiles),
    }
}

/** Every key of both files */
export function allKeys (r: Pick<AuthorizedKeys, 'files'>): { file: KeyFile, key: KeyEntry }[] {
    return r.files.flatMap(file => file.lines.filter(isKey).map(key => ({ file, key })))
}

// ---------------------------------------------------------------- changes

/** The keys in pasted text or a .pub file: every non-blank, non-comment line must be a key */
export function parseNewKeys (text: string): { keys: KeyEntry[], errors: string[] } {
    const keys: KeyEntry[] = []
    const errors: string[] = []
    // a pasted key may have been wrapped: lines are only joined back by the user, never guessed
    for (const l of parseAuthorizedKeys(text.replace(/\r\n/g, '\n'))) {
        if (l.kind === 'key') {
            keys.push({ ...l, raw: l.raw.replace(/^[ \t]+/, '').replace(/[ \t\r]+$/, '') })
        } else if (l.kind === 'invalid') {
            errors.push(t('line {0}: {1}', String(l.line), l.error))
        }
    }
    if (!keys.length && !errors.length) {
        errors.push(t('No public key found'))
    }
    return { keys, errors }
}

/**
 * The parsed keys not in the files yet (a key given twice counts once), and the fingerprints of
 * the ones that are already there
 */
export function splitNewKeys (existing: Pick<AuthorizedKeys, 'files'>, parsed: KeyEntry[]): { fresh: KeyEntry[], skipped: string[] } {
    const present = new Set(allKeys(existing).map(k => blobId(k.key.blob)))
    const fresh: KeyEntry[] = []
    const skipped: string[] = []
    for (const k of parsed) {
        if (present.has(blobId(k.blob))) {
            skipped.push(k.fingerprint)
        } else {
            present.add(blobId(k.blob))
            fresh.push(k)
        }
    }
    return { fresh, skipped }
}

/** Which lines a scripted `remove` means */
export interface EntryQuery {
    file?: KeyFileName
    line?: number
    fingerprint?: string
}

/**
 * The lines matching `q`: by fingerprint (narrowed by file and line when given), else by line
 * number (any non-blank line, narrowed by file); nothing without a fingerprint or a line
 */
export function findEntries (r: Pick<AuthorizedKeys, 'files'>, q: EntryQuery): { file: KeyFile, entry: AuthorizedKeyLine }[] {
    return r.files.flatMap(file => file.lines.filter(x =>
        (q.file === undefined || file.name === q.file) && (q.line === undefined || x.line === q.line) &&
        (q.fingerprint === undefined ? q.line !== undefined && x.kind !== 'blank' : isKey(x) && x.fingerprint === q.fingerprint),
    ).map(entry => ({ file, entry })))
}

/** The file with the key lines appended (a missing last line break is added first) */
export function appendKeys (text: string, lines: string[]): string {
    if (!lines.length) {
        return text
    }
    const base = text && !text.endsWith('\n') ? text + '\n' : text
    return base + lines.map(l => l + '\n').join('')
}

/** The file without the given lines (1-based); everything else stays byte for byte */
export function removeLines (text: string, lineNumbers: number[]): string {
    const drop = new Set(lineNumbers)
    const parts = text.split('\n')
    // the piece after the last \n is not a line of its own when empty
    const kept = parts.filter((_p, i) => !drop.has(i + 1) || (i === parts.length - 1 && parts[i] === ''))
    return kept.join('\n')
}

export interface RemovalCheck {
    /** One of the keys is the key this connection logged in with */
    inUse: boolean
    /** No key would be left in authorized_keys and authorized_keys2 */
    lastKey: boolean
    passwordLogin: PasswordLogin
    /** New SSH logins would surely fail (no key left and no password login): refused */
    refuse: boolean
    /** Worth a strong warning */
    risky: boolean
}

/**
 * What removing these keys does to logins. `inUseBlob`: the key of this connection (base64),
 * undefined when it logged in otherwise; `connectedWithPassword`: proves password login works.
 */
export function checkRemoval (
    r: Pick<AuthorizedKeys, 'files' | 'sshd'>, remove: { file: KeyFileName, line: number }[], inUseBlob: string | undefined, connectedWithPassword: boolean,
): RemovalCheck {
    const removed = (file: KeyFile, key: KeyEntry): boolean => remove.some(x => x.file === file.name && x.line === key.line)
    const keys = allKeys(r)
    const gone = keys.filter(k => removed(k.file, k.key))
    const left = keys.filter(k => !removed(k.file, k.key))
    const inUse = inUseBlob !== undefined && gone.some(k => blobId(k.key.blob) === inUseBlob) && !left.some(k => blobId(k.key.blob) === inUseBlob)
    const lastKey = gone.length > 0 && left.length === 0
    const passwordLogin: PasswordLogin = connectedWithPassword ? 'yes' : r.sshd.passwordLogin
    return {
        inUse,
        lastKey,
        passwordLogin,
        refuse: lastKey && (passwordLogin === 'no' || (inUse && passwordLogin !== 'yes')),
        risky: (inUse || lastKey) && passwordLogin !== 'yes',
    }
}

export type WriteResult =
    | { ok: true, hash: string }
    | { ok: false, reason: 'changed' | 'symlink' | 'readonly' | 'owner' | 'failed', detail?: string }

/**
 * Replaces `path` with `content` safely: refuses when the file is not what was read (`expected`,
 * 'missing' when it did not exist), a symlink, not writable or owned by someone else; writes a
 * temp file in the same folder with the old mode (no group / other write) and group, keeps the old
 * file as `<path>.dari-bak`, checks the hash again and renames over it.
 */
export function writeScript (path: string, expected: FileHash | 'missing', content: string): string {
    const dir = path.replace(/\/[^/]*$/, '') || '/'
    return [
        'umask 077',
        'export LC_ALL=C',
        `echo '${AUTHKEYS_WRITE_MARKER}'`,
        `F=${shellQuote(path)}; D=${shellQuote(dir)}`,
        `ES=${expected === 'missing' ? '-' : expected.sha256}; EC=${expected === 'missing' ? '-' : expected.cksum}`,
        `N=${shellQuote(content)}`,
        'hash () { if command -v sha256sum >/dev/null 2>&1; then echo "sha256 $(sha256sum < "$1" | cut -c1-64)"; else echo "cksum $(cksum < "$1" | awk \'{ print $1 ":" $2 }\')"; fi; }',
        // the file is still what was read (or still missing)
        'same () {',
        '  if [ -e "$F" ] || [ -L "$F" ]; then',
        '    [ "$ES" != - ] || return 1',
        '    set -- $(hash "$F")',
        '    if [ "$1" = sha256 ]; then [ "$2" = "$ES" ]; else [ "$2" = "$EC" ]; fi',
        '  else [ "$ES" = - ]',
        '  fi',
        '}',
        "same || { echo '@@result changed'; exit 0; }",
        "[ -L \"$F\" ] && { echo '@@result symlink'; exit 0; }",
        'M=600; G=',
        'if [ -e "$F" ]; then',
        "  [ -w \"$F\" ] || { echo '@@result readonly'; exit 0; }",
        "  O=$(stat -c %u \"$F\" 2>/dev/null || stat -f %u \"$F\" 2>/dev/null)",
        '  [ -z "$O" ] || [ "$O" = "$(id -u)" ] || { echo "@@result owner $O"; exit 0; }',
        "  M=$(stat -c %a \"$F\" 2>/dev/null || stat -f %Lp \"$F\" 2>/dev/null); [ -n \"$M\" ] || M=600",
        "  G=$(stat -c %g \"$F\" 2>/dev/null || stat -f %g \"$F\" 2>/dev/null)",
        'else',
        "  [ -d \"$D\" ] || { mkdir -p \"$D\" && chmod 700 \"$D\"; } || { echo '@@result failed mkdir'; exit 0; }",
        'fi',
        'T=$(mktemp "$D/.authorized_keys.dari-XXXXXX" 2>/dev/null) || { T="$D/.authorized_keys.dari-$$"; ( set -C; : > "$T" ) 2>/dev/null; } || { echo \'@@result failed temp\'; exit 0; }',
        "printf '%s' \"$N\" > \"$T\" || { rm -f \"$T\"; echo '@@result failed write'; exit 0; }",
        'chmod "$M" "$T" && chmod go-w "$T" || { rm -f "$T"; echo \'@@result failed chmod\'; exit 0; }',
        '[ -z "$G" ] || chgrp "$G" "$T" 2>/dev/null',
        'if [ -e "$F" ]; then',
        `  cp -p "$F" "$F${BACKUP_SUFFIX}" 2>/dev/null || cp "$F" "$F${BACKUP_SUFFIX}" || { rm -f "$T"; echo '@@result failed backup'; exit 0; }`,
        'fi',
        // once more right before the rename: someone may have written it meanwhile
        "same || { rm -f \"$T\"; echo '@@result changed'; exit 0; }",
        "mv -f \"$T\" \"$F\" || { rm -f \"$T\"; echo '@@result failed mv'; exit 0; }",
        'command -v restorecon >/dev/null 2>&1 && restorecon "$F" 2>/dev/null',
        'echo "@@result ok $(hash "$F")"',
        '',
    ].join('\n')
}

export function parseWriteOutput (out: string): WriteResult {
    if (!out.includes(AUTHKEYS_WRITE_MARKER)) {
        return { ok: false, reason: 'failed', detail: out.trim().slice(0, 200) }
    }
    const m = /^@@result (\S+)(?: (.*))?$/m.exec(out)
    if (!m) {
        return { ok: false, reason: 'failed' }
    }
    if (m[1] === 'ok') {
        return { ok: true, hash: (m[2] ?? '').trim() }
    }
    const reason = (['changed', 'symlink', 'readonly', 'owner'].includes(m[1]) ? m[1] : 'failed') as Exclude<WriteResult, { ok: true }>['reason']
    return { ok: false, reason, detail: m[2]?.trim() }
}

/** The local hash in the format the write script prints after `@@result ok` */
export function serverHash (buf: Buffer, tool: 'sha256' | 'cksum'): string {
    const h = hashOf(buf)
    return tool === 'sha256' ? `sha256 ${h.sha256}` : `cksum ${h.cksum}`
}
