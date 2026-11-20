import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { escapeMarkdown, hasControlChars, mapLimit, plainLabel, SerialQueue, shellQuote, TimeoutError, typedCdLine } from '../../src/core/util'
import { selectNextAuthMethod, updateAuthPlanAfterFailure } from '../../src/ssh/authSelection'
import { isEncryptedKeyError, jumpFailureMessage } from '../../src/ssh/connection'
import { describeHostKey } from '../../src/ssh/hostKey'
import { checkHostKey, formatKnownHostsLine, hostFieldMatches, KnownHostsStore, parseKnownHosts } from '../../src/ssh/knownHosts'
import { kindFromMode } from '../../src/sftp/sftpOps'

describe('auth method selection (TEST-02)', () => {
    type M = { t: string, n: number }
    const typeOf = (m: M) => m.t
    const methods: M[] = [{ t: 'none', n: 0 }, { t: 'publickey', n: 1 }, { t: 'password', n: 2 }, { t: 'keyboard-interactive', n: 3 }]

    it('takes the first method when the server has not said anything yet', () => {
        assert.equal(selectNextAuthMethod(methods, [], typeOf)?.n, 0)
    })

    it('skips methods the server does not allow', () => {
        assert.equal(selectNextAuthMethod(methods, ['password', 'keyboard-interactive'], typeOf)?.n, 2)
        assert.equal(selectNextAuthMethod(methods, ['gssapi-with-mic'], typeOf), undefined)
    })

    it('re-adds keyboard-interactive on partial success when it was already used', () => {
        const remaining = methods.filter(m => m.t !== 'keyboard-interactive')
        const plan = updateAuthPlanAfterFailure(remaining, { partialSuccess: true, remainingMethods: ['keyboard-interactive'] }, typeOf,
            t => (t === 'keyboard-interactive' ? { t, n: 99 } : null))
        assert.deepEqual(plan.allowedMethods, ['keyboard-interactive'])
        assert.equal(selectNextAuthMethod(plan.remainingMethods, plan.allowedMethods, typeOf)?.n, 99)
    })

    it('does not add fallbacks without partial success', () => {
        const plan = updateAuthPlanAfterFailure([], { remainingMethods: ['keyboard-interactive'] }, typeOf, t => ({ t, n: 99 }))
        assert.equal(plan.remainingMethods.length, 0)
    })
})

describe('known_hosts (TEST-05)', () => {
    const key = (s: string) => Buffer.from(s).toString('base64')
    const hashed = (name: string) => {
        const salt = crypto.randomBytes(20)
        return `|1|${salt.toString('base64')}|${crypto.createHmac('sha1', salt).update(name).digest('base64')}`
    }

    it('parses markers, comments and blank lines', () => {
        const e = parseKnownHosts(`# comment\n\nh1 ssh-ed25519 AAA c\n@revoked h2 ssh-rsa BBB\n@bogus h3 x y\nbad line\n`)
        assert.equal(e.length, 2)
        assert.equal(e[1].marker, 'revoked')
        assert.equal(e[0].line, 3)
    })

    it('matches plain, comma lists, wildcards, negation and [host]:port', () => {
        assert.ok(hostFieldMatches('a,b,c', 'b'))
        assert.ok(hostFieldMatches('*.example.com', 'web.example.com'))
        assert.ok(!hostFieldMatches('*.example.com,!bad.example.com', 'bad.example.com'))
        assert.ok(hostFieldMatches('[h]:2222', '[h]:2222'))
        assert.ok(!hostFieldMatches('h', '[h]:2222'))
        assert.ok(hostFieldMatches('HOST', 'host'))
        assert.ok(!hostFieldMatches('a.b', 'aXb'), 'dot is literal')
    })

    it('matches hashed host names', () => {
        assert.ok(hostFieldMatches(hashed('[srv]:2200'), '[srv]:2200'))
        assert.ok(!hostFieldMatches(hashed('srv'), 'other'))
    })

    it('reports known / unknown / changed / revoked', () => {
        const entries = parseKnownHosts([
            `srv ssh-ed25519 ${key('k1')}`,
            `[srv]:2200 ssh-ed25519 ${key('k2')}`,
            `srv ssh-rsa ${key('rsa')}`,
            `@revoked * ssh-ed25519 ${key('bad')}`,
        ].join('\n'))
        assert.equal(checkHostKey(entries, 'srv', 22, 'ssh-ed25519', key('k1')), 'known')
        assert.equal(checkHostKey(entries, 'srv', 22, 'ssh-ed25519', key('other')), 'changed')
        assert.equal(checkHostKey(entries, 'srv', 2200, 'ssh-ed25519', key('k2')), 'known')
        assert.equal(checkHostKey(entries, 'srv', 22, 'ecdsa-sha2-nistp256', key('x')), 'unknown', 'other key type is not a change')
        assert.equal(checkHostKey(entries, 'new', 22, 'ssh-ed25519', key('k1')), 'unknown')
        assert.equal(checkHostKey(entries, 'any', 22, 'ssh-ed25519', key('bad')), 'revoked')
    })

    it('formats lines OpenSSH can read', () => {
        assert.equal(formatKnownHostsLine('h', 22, 't', 'K'), 'h t K')
        assert.equal(formatKnownHostsLine('h', 2222, 't', 'K'), '[h]:2222 t K')
    })

    it('store appends with a newline and falls back when the file is not writable', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-'))
        const file = path.join(dir, 'sub', 'known_hosts')
        const store = new KnownHostsStore(file)
        assert.equal(await store.check('h', 22, 't', 'K'), 'unknown')
        assert.equal(await store.add('h', 22, 't', 'K'), 'file')
        fs.appendFileSync(file, 'x t2 K2') // no trailing newline
        await store.add('y', 22, 't', 'K3')
        assert.equal(fs.readFileSync(file, 'utf8'), 'h t K\nx t2 K2\ny t K3\n')
        assert.equal(await store.check('h', 22, 't', 'K'), 'known')

        let saved: string[] = []
        const blocked = new KnownHostsStore(path.join(file, 'not-a-dir', 'known_hosts'), { get: () => saved, set: async l => { saved = l } })
        assert.equal(await blocked.add('z', 22, 't', 'K'), 'fallback')
        assert.equal(await blocked.check('z', 22, 't', 'K'), 'known')
        fs.rmSync(dir, { recursive: true, force: true })
    })

    it('describes host keys like OpenSSH', () => {
        const name = Buffer.from('ssh-ed25519')
        const blob = Buffer.concat([Buffer.from([0, 0, 0, name.length]), name, Buffer.alloc(36, 1)])
        const info = describeHostKey(blob)
        assert.equal(info.type, 'ssh-ed25519')
        assert.match(info.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/)
        assert.equal(describeHostKey(Buffer.from([1])).type, 'unknown')
    })
})

describe('jump failure messages (checked against OpenSSH in test/docker)', () => {
    const p = { host: '10.0.0.5', port: 22, readyTimeout: 20000 }
    const openFailure = (reason: number, description: string) => Object.assign(new Error(`(SSH) Channel open failure: ${description}`), { reason })

    it('explains a timeout as a blocked path and suggests nc', () => {
        const m = jumpFailureMessage(new TimeoutError(), 'bastion', p)
        assert.match(m, /no response for 20 seconds/)
        assert.match(m, /nc -vz 10\.0\.0\.5 22/)
    })

    it('explains AllowTcpForwarding=no (reason 1)', () => {
        assert.match(jumpFailureMessage(openFailure(1, 'open failed'), 'bastion', p), /AllowTcpForwarding/)
    })

    it('explains a refused port (reason 2)', () => {
        const m = jumpFailureMessage(openFailure(2, 'Connection refused'), 'bastion', p)
        assert.match(m, /: Connection refused\./)
        assert.match(m, /No SSH server is listening/)
    })

    it('falls back to the raw error', () => {
        assert.match(jumpFailureMessage(new Error('weird'), 'bastion', p), /weird/)
    })
})

describe('utilities', () => {
    it('shellQuote survives quotes, spaces and $ (TEST-08)', () => {
        assert.equal(shellQuote(`/srv/it's here/$HOME`), `'/srv/it'\\''s here/$HOME'`)
        assert.equal(shellQuote(''), `''`)
    })

    it('a folder name with control characters is never typed as a cd (SEC-16)', () => {
        assert.equal(typedCdLine(`/srv/it's here`), ` cd -- '/srv/it'\\''s here'\n`)
        for (const dir of ['/tmp/x\x03curl evil|sh #', '/tmp/a\nb', '/tmp/a\rb', '/tmp/\x15id', '/tmp/\x7f', '/tmp/\u009b0m']) {
            assert.equal(hasControlChars(dir), true, JSON.stringify(dir))
            assert.equal(typedCdLine(dir), undefined, JSON.stringify(dir))
        }
        assert.equal(hasControlChars('/home/me/été dir'), false)
    })

    it('server text in a picker label never becomes an icon (SEC-43)', () => {
        const shown = plainLabel('$(check) Trusted $(shield) key.txt')
        assert.doesNotMatch(shown, /\$\(/)
        assert.equal(shown.replace(/\u200b/g, ''), '$(check) Trusted $(shield) key.txt', 'looks the same')
        assert.equal(plainLabel('report.pdf'), 'report.pdf')
    })

    it('Markdown text never becomes an image, a link or HTML (SEC-24)', () => {
        const shown = escapeMarkdown('![x](https://evil.example/p.png) [a](command:x) <img src=x>\n# h')
        assert.doesNotMatch(shown, /(^|[^\\])[![\]()<>#]/)
        assert.ok(!shown.includes('\n'))
        assert.equal(escapeMarkdown('web-1.example'), 'web\\-1\\.example')
    })

    it('streaming UTF-8 decode keeps characters split across chunks (TEST-07)', () => {
        const bytes = Buffer.from('한글 😀 ok', 'utf8')
        const decoder = new TextDecoder('utf-8')
        let out = ''
        for (let i = 0; i < bytes.length; i += 1) {
            out += decoder.decode(bytes.subarray(i, i + 1), { stream: true })
        }
        out += decoder.decode()
        assert.equal(out, '한글 😀 ok')
    })

    it('detects encrypted-key parse errors', () => {
        assert.ok(isEncryptedKeyError('Encrypted private OpenSSH key detected, but no passphrase given'))
        assert.ok(isEncryptedKeyError('OpenSSH key integrity check failed -- bad passphrase?'))
        assert.ok(!isEncryptedKeyError('Unsupported key format'))
    })

    it('SerialQueue runs tasks one at a time, in order, even after failures', async () => {
        const q = new SerialQueue()
        const log: string[] = []
        const task = (name: string, ms: number, fail = false) => q.run(async () => {
            log.push(`start ${name}`)
            await new Promise(r => setTimeout(r, ms))
            log.push(`end ${name}`)
            if (fail) {
                throw new Error(name)
            }
            return name
        })
        const results = await Promise.allSettled([task('a', 20, true), task('b', 5), task('c', 1)])
        assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c'])
        assert.equal(results[0].status, 'rejected')
        assert.equal((results[2] as PromiseFulfilledResult<string>).value, 'c')
    })

    it('mapLimit keeps order and limits concurrency', async () => {
        let running = 0
        let peak = 0
        const out = await mapLimit([5, 1, 3, 2, 4], 2, async n => {
            running++
            peak = Math.max(peak, running)
            await new Promise(r => setTimeout(r, n))
            running--
            return n * 10
        })
        assert.deepEqual(out, [50, 10, 30, 20, 40])
        assert.equal(peak, 2)
    })

    it('kindFromMode reads the file type bits', () => {
        assert.equal(kindFromMode(0o040755), 'directory')
        assert.equal(kindFromMode(0o100644), 'file')
        assert.equal(kindFromMode(0o120777), 'symlink')
        assert.equal(kindFromMode(0o020666), 'other')
    })
})
