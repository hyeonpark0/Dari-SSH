import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    allKeys, appendKeys, AUTHKEYS_MARKER, AUTHKEYS_WRITE_MARKER, blobId, checkRemoval, findEntries, hashOf, isKey, keygenLine, KeyEntry, NoSuchUserError,
    parseAuthorizedKeys, parseKeyLine, parseNewKeys, parseOptions, parseReadOutput, parseSshdLines, parseWriteOutput, posixCksum, readScript, removeLines,
    splitNewKeys, writeScript,
} from '../../src/ssh/authorizedKeys'

// made with ssh-keygen (OpenSSH 10.6); the fingerprints are what `ssh-keygen -lf` printed
const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHWcOMSTVcFpEkM8xZoKCA6XI7JlnnBJMYAah2BzqGsy alice@laptop'
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC3Df4FqHWl17pfmPpqQ+FVmj09SqG+x8dNnPeLdIDWZp8gbYvd9Gy0vU2xHBd2Ng2u/EB/2DILnI1RopWDjkaobNE0FFaglksDR33zGLUyjzWsQRH2zNGUSbXjIPzsn9UsBXWEOY9K7Ehs51YG/5cXc+LoDwBVnN2RboksP6wd/Pb6LTDr02Jy+chG/Uylo/5F9EnF5HUSwUBU+Om4KKI9/VBK+Etdd+L38hvTpJ30JO06O1QP8cM55YUkf7m3dPd9Y5X3vxdUkNRgx/sVEoeaUEhVwUm4kjc551+4TryM46m95Bwc5Wumol21Q81M9y00bIu/0YjMPeP/M7R6aOrdrwz7X7sMhPaGOgStsEedpmCADMDcrQm2MFbtE0ZIuEN563kCyAI7sqnxeZv2j4Jev6Y9ePag4nCpOVyhhsxEHF/zN8NxBChYKh1xfH5qPyeVUTyjlxvcpdt9DaVTWhF5JHt+IRHPwXoXSsuPIDEpjApzfNPiYLGmvjLteAg3rcc= ci deploy key'
const EC = 'ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBKQcuob8IITuPoe5rAVjJiEHWAs5e/XUWQ2GspPU5NxQ6VczZGyEXNw1vLZXoUaNKh4e/WqQH2V1Sx7IRHMhL8sKxfHNF1KdloqxuJR/R6PeEvE3vawY7MS9lLjrC6Kt1w== '
const ED_FP = 'SHA256:1/UGj1wrJ3nNz5/7NwKruB+nNLLmzvNnkypviii1JtA'
const RSA_FP = 'SHA256:pGOjIcLxSaDeyxkT1hEcowgdfmuN6iioR87Qwj2F5FE'
const EC_FP = 'SHA256:1R/PSUQWz9EaboTnmi2JzTU1pGCWjk8yi8HPrWt11dE'
const blob = (line: string): string => line.split(' ')[1]

function key (line: string): KeyEntry {
    const l = parseKeyLine(line, 1)
    assert.equal(l.kind, 'key', JSON.stringify(l))
    return l as KeyEntry
}

describe('authorized_keys: lines', () => {
    it('reads plain keys with the same fingerprint and size as ssh-keygen -lf', () => {
        assert.deepEqual([ED, RSA, EC].map(l => keygenLine(key(l))), [
            `256 ${ED_FP} alice@laptop (ED25519)`,
            `3072 ${RSA_FP} ci deploy key (RSA)`,
            `384 ${EC_FP} no comment (ECDSA)`,
        ])
        const k = key(ED)
        assert.deepEqual([k.type, k.comment, k.options, k.optionsText, k.warnings], ['ssh-ed25519', 'alice@laptop', [], '', []])
    })

    it('reads options with quoted commas and spaces, escaped quotes, and restrict', () => {
        const k = key(`from="10.0.0.0/8,192.168.1.*",command="/usr/bin/backup --to \\"a b\\", now",no-pty,restrict ${ED}`)
        assert.deepEqual(k.options, [
            { name: 'from', value: '10.0.0.0/8,192.168.1.*' },
            { name: 'command', value: '/usr/bin/backup --to "a b", now' },
            { name: 'no-pty' },
            { name: 'restrict' },
        ])
        assert.equal(k.fingerprint, ED_FP)
        assert.equal(k.comment, 'alice@laptop')
        assert.deepEqual(k.warnings, [])
        assert.equal(k.optionsText, 'from="10.0.0.0/8,192.168.1.*",command="/usr/bin/backup --to \\"a b\\", now",no-pty,restrict')
    })

    it('keeps comments, blank lines, CRLF and leading spaces', () => {
        const lines = parseAuthorizedKeys(`# laptop\n\n   ${ED}\r\n\t\n${RSA}`)
        assert.deepEqual(lines.map(l => l.kind), ['comment', 'blank', 'key', 'blank', 'key'])
        assert.deepEqual(lines.map(l => l.line), [1, 2, 3, 4, 5])
        assert.equal((lines[2] as KeyEntry).comment, 'alice@laptop')
        assert.equal(lines[2].raw, `   ${ED}\r`)
    })

    it('shows broken lines with the reason instead of dropping them', () => {
        const kinds = (s: string) => {
            const l = parseKeyLine(s, 7)
            return l.kind === 'invalid' ? l.error : l.kind
        }
        assert.match(kinds('ssh-ed25519'), /no key data/)
        assert.match(kinds('ssh-ed25519 AAAA!!!'), /not base64/)
        // cut off: the blob does not start with its type
        assert.match(kinds(`ssh-rsa ${blob(ED)}`), /not a ssh-rsa key/)
        assert.match(kinds(`ssh-ed25519 ${blob(ED).slice(0, 10)}`), /not a ssh-ed25519 key/)
        assert.match(kinds(`command="echo hi ${ED}`), /double quote is not closed/)
        assert.match(kinds('no-pty'), /no key type/)
        assert.match(kinds('no-pty ssh-foo AAAA'), /unknown key type ssh-foo/)
        assert.match(kinds(`no-pty,,restrict ${ED}`), /unexpected text/)
        assert.match(kinds(`command=echo ${ED}`), /double quotes/)
        assert.match(kinds(`no-pty, ${ED}`), /unexpected text|comma/)
        assert.equal(parseKeyLine('garbage text here', 1).kind, 'invalid')
    })

    it('warns about options sshd does not know or that miss their value', () => {
        const k = key(`no-pty,frobnicate,command,pty="x" ${ED}`)
        assert.equal(k.warnings.length, 3)
        assert.match(k.warnings[0], /unknown option frobnicate/)
        assert.match(k.warnings[1], /command needs a value/)
        assert.match(k.warnings[2], /pty takes no value/)
        assert.deepEqual(parseOptions('From="x",NO-PTY'), { options: [{ name: 'From', value: 'x' }, { name: 'NO-PTY' }], warnings: [] })
    })

    it('accepts a key type it does not know when the blob names the same type', () => {
        const type = 'ssh-future@example.com'
        const b = Buffer.alloc(4 + type.length + 8)
        b.writeUInt32BE(type.length, 0)
        b.write(type, 4, 'latin1')
        const k = key(`${type} ${b.toString('base64')} new`)
        assert.deepEqual([k.type, k.label, k.bits, k.comment], [type, type, undefined, 'new'])
    })

    it('compares keys by their decoded blob', () => {
        assert.equal(blobId(blob(ED)), blobId(Buffer.from(blob(ED), 'base64')))
    })
})

describe('authorized_keys: changes', () => {
    const file = `# team\n${ED}\n\nfrom="10.0.0.1" ${RSA}\n`

    it('removes lines and keeps everything else byte for byte', () => {
        assert.equal(removeLines(file, [2]), `# team\n\nfrom="10.0.0.1" ${RSA}\n`)
        assert.equal(removeLines(file, [4]), `# team\n${ED}\n\n`)
        assert.equal(removeLines('a\r\nb\r\nc', [3]), 'a\r\nb\r')
        assert.equal(removeLines('a\nb', [2]), 'a')
        assert.equal(removeLines('a\n', [1]), '')
    })

    it('appends keys after a missing last line break', () => {
        assert.equal(appendKeys('', [ED]), `${ED}\n`)
        assert.equal(appendKeys(`# x`, [ED, RSA]), `# x\n${ED}\n${RSA}\n`)
        assert.equal(appendKeys(`# x\n`, [ED]), `# x\n${ED}\n`)
    })

    it('reads pasted keys and .pub files, rejecting anything that is not a key', () => {
        const ok = parseNewKeys(`  ${ED}\r\n\n# comment\n${RSA}\n`)
        assert.deepEqual(ok.errors, [])
        assert.deepEqual(ok.keys.map(k => k.raw), [ED, RSA])
        assert.deepEqual(parseNewKeys('restrict,command="uptime" ' + ED).keys.map(k => k.optionsText), ['restrict,command="uptime"'])
        assert.deepEqual(parseNewKeys('').errors, ['No public key found'])
        const bad = parseNewKeys(`${ED}\n-----BEGIN OPENSSH PRIVATE KEY-----\n`)
        assert.equal(bad.errors.length, 1)
        assert.match(bad.errors[0], /^line 2: /)
        // a key wrapped by an editor
        assert.equal(parseNewKeys(`${ED.slice(0, 40)}\n${ED.slice(40)}`).errors.length, 2)
    })
})

const ok = (lines: string) => ({ name: 'authorized_keys' as const, path: '/home/a/.ssh/authorized_keys', state: 'ok' as const, symlink: false, writable: true, text: lines, lines: parseAuthorizedKeys(lines) })

describe('authorized_keys: removal checks', () => {
    const sshd = (passwordLogin: 'yes' | 'no' | 'unknown') => ({ read: true, passwordLogin })
    const two = { files: [ok(`${ED}\n${RSA}\n`)], sshd: sshd('no') }
    const one = { files: [ok(`${ED}\n`)], sshd: sshd('no') }
    const edId = blobId(blob(ED))

    it('removing another key is fine', () => {
        assert.deepEqual(checkRemoval(two, [{ file: 'authorized_keys', line: 2 }], edId, false), { inUse: false, lastKey: false, passwordLogin: 'no', refuse: false, risky: false })
    })

    it('the key in use is risky without password login', () => {
        assert.deepEqual(checkRemoval(two, [{ file: 'authorized_keys', line: 1 }], edId, false), { inUse: true, lastKey: false, passwordLogin: 'no', refuse: false, risky: true })
        assert.equal(checkRemoval({ ...two, sshd: sshd('yes') }, [{ file: 'authorized_keys', line: 1 }], edId, false).risky, false)
    })

    it('the last key is refused when no password login is possible', () => {
        assert.deepEqual(checkRemoval(one, [{ file: 'authorized_keys', line: 1 }], edId, false), { inUse: true, lastKey: true, passwordLogin: 'no', refuse: true, risky: true })
        // not known how the connection logged in (agent): still refused, sshd says no passwords
        assert.equal(checkRemoval(one, [{ file: 'authorized_keys', line: 1 }], undefined, false).refuse, true)
        // logged in with a password: it works, so only a warning-free removal
        assert.deepEqual(checkRemoval(one, [{ file: 'authorized_keys', line: 1 }], undefined, true), { inUse: false, lastKey: true, passwordLogin: 'yes', refuse: false, risky: false })
        // password login unknown and the key is in use: refused
        assert.equal(checkRemoval({ ...one, sshd: sshd('unknown') }, [{ file: 'authorized_keys', line: 1 }], edId, false).refuse, true)
        // unknown, key not in use: only a warning
        const r = checkRemoval({ ...one, sshd: sshd('unknown') }, [{ file: 'authorized_keys', line: 1 }], undefined, false)
        assert.deepEqual([r.refuse, r.risky], [false, true])
    })

    it('a second copy of the key in use (also in authorized_keys2) keeps it usable', () => {
        const r = { files: [ok(`${ED}\n`), { ...ok(`${ED}\n`), name: 'authorized_keys2' as const }], sshd: sshd('no') }
        assert.deepEqual(checkRemoval(r, [{ file: 'authorized_keys', line: 1 }], edId, false), { inUse: false, lastKey: false, passwordLogin: 'no', refuse: false, risky: false })
        assert.equal(allKeys(r).length, 2)
    })
})

describe('authorized_keys: new keys and scripted removal', () => {
    const files = [ok(`# backup\n${ED}\n\n${RSA}\n`), { ...ok(`${EC}\n`), name: 'authorized_keys2' as const }]

    it('splits new keys from the ones already there, in either file and however written', () => {
        const r = splitNewKeys({ files }, parseNewKeys(`restrict ${ED.replace(' alice@laptop', ' other comment')}\n${EC}`).keys)
        assert.deepEqual([r.fresh, r.skipped], [[], [ED_FP, EC_FP]])
        const only = splitNewKeys({ files: [ok(`${RSA}\n`)] }, parseNewKeys(`${ED}\n${RSA}\n${ED}\n${EC}\n`).keys)
        // a key given twice is added once
        assert.deepEqual(only.fresh.map(k => k.fingerprint), [ED_FP, EC_FP])
        assert.deepEqual(only.skipped, [RSA_FP, ED_FP])
        assert.deepEqual(splitNewKeys({ files: [] }, parseNewKeys(ED).keys).fresh.map(k => k.raw), [ED])
    })

    const found = (q: Parameters<typeof findEntries>[1]): string[] => findEntries({ files }, q).map(x => `${x.file.name}:${x.entry.line}`)

    it('finds lines by fingerprint, narrowed by file and line', () => {
        assert.deepEqual(found({ fingerprint: RSA_FP }), ['authorized_keys:4'])
        assert.deepEqual(found({ fingerprint: EC_FP }), ['authorized_keys2:1'])
        assert.deepEqual(found({ fingerprint: EC_FP, file: 'authorized_keys' }), [])
        assert.deepEqual(found({ fingerprint: RSA_FP, line: 2 }), [])
        assert.deepEqual(found({ fingerprint: ED_FP, line: 2, file: 'authorized_keys' }), ['authorized_keys:2'])
        assert.deepEqual(found({ fingerprint: 'SHA256:nothing' }), [])
    })

    it('finds any non-blank line by number, and nothing without a fingerprint or a line', () => {
        assert.deepEqual(found({ line: 1 }), ['authorized_keys:1', 'authorized_keys2:1'])
        assert.deepEqual(found({ line: 1, file: 'authorized_keys2' }), ['authorized_keys2:1'])
        // the comment line, not the blank one
        assert.deepEqual(found({ line: 1, file: 'authorized_keys' }), ['authorized_keys:1'])
        assert.deepEqual(found({ line: 3 }), [])
        assert.deepEqual(found({}), [])
        assert.deepEqual(found({ file: 'authorized_keys' }), [])
    })
})

describe('authorized_keys: sshd settings', () => {
    const lines = (file: string, ...l: string[]) => l.map(line => ({ file, line }))
    const MAIN = '/etc/ssh/sshd_config'
    const D = '/etc/ssh/sshd_config.d/50-cloud-init.conf'

    it('first value wins, Include in place, Match ends it', () => {
        const s = parseSshdLines([
            ...lines(MAIN, 'Include /etc/ssh/sshd_config.d/*.conf', 'PasswordAuthentication yes', 'KbdInteractiveAuthentication no', 'Match User backup', '  PasswordAuthentication yes'),
            ...lines(D, 'PasswordAuthentication no'),
        ], [MAIN, D])
        assert.deepEqual([s.read, s.passwordAuthentication, s.kbdInteractiveAuthentication, s.passwordLogin], [true, false, false, 'no'])
    })

    it('defaults: password login is on', () => {
        assert.equal(parseSshdLines([], [MAIN]).passwordLogin, 'yes')
        // PasswordAuthentication no, keyboard-interactive not set (PAM may ask for the password)
        assert.equal(parseSshdLines(lines(MAIN, 'PasswordAuthentication no'), [MAIN]).passwordLogin, 'unknown')
        assert.equal(parseSshdLines(lines(MAIN, 'passwordauthentication=no', 'ChallengeResponseAuthentication no'), [MAIN]).passwordLogin, 'no')
    })

    it('not readable or not there: unknown', () => {
        assert.deepEqual([parseSshdLines([], []).read, parseSshdLines([], []).passwordLogin], [false, 'unknown'])
    })

    it('AuthenticationMethods that always need a key, and other key files', () => {
        assert.equal(parseSshdLines(lines(MAIN, 'AuthenticationMethods publickey,password publickey,keyboard-interactive'), [MAIN]).passwordLogin, 'no')
        assert.equal(parseSshdLines(lines(MAIN, 'AuthenticationMethods publickey password'), [MAIN]).passwordLogin, 'yes')
        assert.equal(parseSshdLines(lines(MAIN, 'AuthorizedKeysFile .ssh/authorized_keys %h/.ssh/authorized_keys2'), [MAIN]).otherKeyFiles, undefined)
        assert.equal(parseSshdLines(lines(MAIN, 'AuthorizedKeysFile /etc/ssh/keys/%u'), [MAIN]).otherKeyFiles, '/etc/ssh/keys/%u')
    })
})

describe('authorized_keys: scripts and output', () => {
    const nonce = 'n0nce'
    it('read script: plain sh, sudo only with -n, nothing written', () => {
        const s = readScript('bob', nonce)
        assert.ok(s.includes(`echo '${AUTHKEYS_MARKER}'`))
        assert.ok(s.includes("T='bob'"))
        assert.ok(!/\bsudo +(?!-n)[a-z]/.test(s), 'every sudo is sudo -n')
        assert.ok(!/>\s*"?\$|install|apt-get|apk add|mv |cp |rm /.test(s.replace(/2>\/dev\/null|2>&1|>\/dev\/null/g, '')))
        assert.ok(readScript(undefined, nonce).includes("T=''"))
    })

    function output (files: string, extra = ''): Buffer {
        return Buffer.from([
            'motd noise', AUTHKEYS_MARKER, '@@user alice', '@@uid 1000', '@@target alice', '@@home /home/alice',
            '@@sshdfile /etc/ssh/sshd_config', '@@sshd /etc/ssh/sshd_config\tPasswordAuthentication no', '@@sshd /etc/ssh/sshd_config\tKbdInteractiveAuthentication no',
            extra + '@@via self', files + '@@end', '',
        ].join('\n'))
    }

    it('parses the files byte for byte, with hashes for the write check', () => {
        const content = `# laptop\n${ED}\n@@end\nbroken line`
        const out = output(`@@file authorized_keys ok 600 1000 1000 0 1\n${content}\n@@end-${nonce}\n@@file authorized_keys2 missing\n`)
        const r = parseReadOutput(out, nonce)
        assert.deepEqual([r.user, r.uid, r.target, r.home, r.via, r.readOnly, r.sshd.passwordLogin], ['alice', 1000, 'alice', '/home/alice', 'self', false, 'no'])
        const f = r.files[0]
        assert.deepEqual([f.name, f.state, f.mode, f.uid, f.gid, f.symlink, f.writable, f.path], ['authorized_keys', 'ok', '600', 1000, 1000, false, true, '/home/alice/.ssh/authorized_keys'])
        assert.equal(f.text, content)
        assert.deepEqual(f.hash, hashOf(Buffer.from(content)))
        assert.deepEqual(f.lines.map(l => l.kind), ['comment', 'key', 'invalid', 'invalid'])
        assert.deepEqual([r.files[1].name, r.files[1].state, r.files[1].lines], ['authorized_keys2', 'missing', []])
    })

    it('an empty file, and a file without a last line break', () => {
        const r = parseReadOutput(output(`@@file authorized_keys ok 600 1000 1000 0 1\n\n@@end-${nonce}\n@@file authorized_keys2 ok 644 1000 1000 1 0\n${ED}\n@@end-${nonce}\n`), nonce)
        assert.deepEqual([r.files[0].text, r.files[0].lines], ['', []])
        assert.equal(r.files[0].hash?.cksum, '4294967295:0')
        assert.deepEqual([r.files[1].text, r.files[1].symlink, r.files[1].writable], [ED, true, false])
        assert.equal(r.files[1].lines.filter(isKey).length, 1)
    })

    it('another account through sudo, or a sudo error', () => {
        const base = output('@@file authorized_keys denied\n').toString().replace('@@target alice', '@@target bob').replace('/home/alice', '/home/bob')
        const r = parseReadOutput(Buffer.from(base.replace('@@via self', '@@sudoerr 1 sudo: a password is required\n@@via self')), nonce)
        assert.deepEqual([r.target, r.readOnly, r.sudoError, r.files[0].state], ['bob', true, { code: 1, message: 'sudo: a password is required' }, 'denied'])
        const s = parseReadOutput(Buffer.from(base.replace('@@via self', '@@via sudo')), nonce)
        assert.equal(s.via, 'sudo')
        assert.throws(() => parseReadOutput(Buffer.from(`${AUTHKEYS_MARKER}\n@@user a\n@@uid 1\n@@nouser zed\n@@end\n`), nonce), NoSuchUserError)
        assert.throws(() => parseReadOutput(Buffer.from('sh: not found'), nonce))
    })

    it('POSIX cksum matches the real tool', () => {
        // printf 'abc' | cksum → 1219131554 3; empty → 4294967295 0
        assert.equal(posixCksum(Buffer.from('abc')), '1219131554:3')
        assert.equal(posixCksum(Buffer.alloc(0)), '4294967295:0')
        assert.equal(posixCksum(Buffer.alloc(300, 7)).endsWith(':300'), true)
    })

    it('write script: checks the hash twice, temp file in the same folder, backup, mv', () => {
        const h = hashOf(Buffer.from('x'))
        const s = writeScript('/home/a b/.ssh/authorized_keys', h, `it's\n`)
        assert.ok(s.includes(`echo '${AUTHKEYS_WRITE_MARKER}'`))
        assert.ok(s.includes("F='/home/a b/.ssh/authorized_keys'; D='/home/a b/.ssh'"))
        assert.ok(s.includes(`ES=${h.sha256}; EC=${h.cksum}`))
        assert.ok(s.includes("N='it'\\''s\n'"))
        assert.equal(s.match(/same \|\|/g)?.length, 2)
        assert.ok(s.indexOf('authorized_keys.dari-bak') < s.indexOf('mv -f'))
        assert.ok(s.includes('mktemp "$D/'))
        assert.ok(writeScript('/r/.ssh/authorized_keys', 'missing', '').includes('ES=-; EC=-'))
        assert.ok(!/\bsudo\b/.test(s))
    })

    it('write results', () => {
        assert.deepEqual(parseWriteOutput(`${AUTHKEYS_WRITE_MARKER}\n@@result ok sha256 abc\n`), { ok: true, hash: 'sha256 abc' })
        assert.deepEqual(parseWriteOutput(`${AUTHKEYS_WRITE_MARKER}\n@@result changed\n`), { ok: false, reason: 'changed', detail: undefined })
        assert.deepEqual(parseWriteOutput(`${AUTHKEYS_WRITE_MARKER}\n@@result owner 0\n`), { ok: false, reason: 'owner', detail: '0' })
        assert.deepEqual(parseWriteOutput(`${AUTHKEYS_WRITE_MARKER}\n@@result failed mv\n`), { ok: false, reason: 'failed', detail: 'mv' })
        assert.equal(parseWriteOutput('sh: 1: syntax error').ok, false)
    })
})

