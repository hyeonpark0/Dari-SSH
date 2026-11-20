import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { CommandHistory, ghostSequence, InputLine, looksSecret, stripAnsi } from '../../src/terminal/suggest'
import { catalogCommand, commandCatalog } from '../../src/terminal/commandCatalog'

/** Types `keys` one by one with the shell echoing each letter back */
function typeEchoed (line: InputLine, keys: string, recorded: string[] = []): string[] {
    for (const k of keys) {
        recorded.push(...line.input(k).filter(d => d.record).map(d => d.line))
        recorded.push(...line.output(k === '\r' ? '\r\n' : k === '\x7f' ? '\b \b' : k))
    }
    return recorded
}

describe('command suggestions: the typed line (TERM-31)', () => {
    it('follows letters, Backspace, Ctrl+W, Ctrl+U and Ctrl+C', () => {
        const l = new InputLine()
        typeEchoed(l, 'git statsu')
        assert.equal(l.text, 'git statsu')
        typeEchoed(l, '\x7f\x7fus')
        assert.equal(l.text, 'git status')
        assert.equal(l.word, 'status')
        l.input('\x17')
        assert.equal(l.text, 'git ')
        assert.equal(l.word, '')
        l.input('\x15')
        assert.equal(l.text, '')
        typeEchoed(l, 'abc')
        l.input('\x03')
        assert.equal(l.text, '')
        assert.ok(l.certain)
    })

    it('records echoed lines when Enter is pressed, also when the echo comes after Enter', () => {
        const l = new InputLine()
        assert.deepEqual(typeEchoed(l, 'uptime -p\r'), ['uptime -p'])
        // sendText-like: the whole line and Enter in one piece, the echo later
        const done = l.input('df -h\r')
        assert.deepEqual(done, [])
        assert.deepEqual(l.output('df -h\r\n'), ['df -h'])
    })

    it('never records what the shell did not echo (passwords)', () => {
        const l = new InputLine()
        l.output('[sudo] password for me: ')
        assert.deepEqual(l.input('hunter2\r'), [])
        assert.deepEqual(l.output('\r\n'), [])
        assert.deepEqual(l.output('Sorry, try again.\r\n'), [])
        // a later echoed line is still recorded, the password never is
        assert.deepEqual(typeEchoed(l, 'ls\r'), ['ls'])
    })

    it('a password whose letters show up in later output is still not recorded', () => {
        const l = new InputLine()
        l.output('Password: ')
        for (const k of 'abc') {
            assert.deepEqual(l.input(k), [])
        }
        assert.deepEqual(l.input('\r'), [])
        assert.deepEqual(l.output('\r\nall big cats\r\n'), [], 'not the echo: something else came first')
        assert.deepEqual(l.output('abc'), [], 'too late')
        // letter by letter, the letters coming back later in other output
        const m = new InputLine()
        m.input('x')
        m.output('\r\nwaiting for x')
        m.input('\r')
        assert.deepEqual(m.output('x\r\n'), [])
    })

    it('leaves out lines starting with a space and lines with secrets', () => {
        const l = new InputLine()
        assert.deepEqual(typeEchoed(l, ' secret-cmd\r'), [])
        assert.deepEqual(typeEchoed(l, 'export API_TOKEN=abc\r'), [])
        assert.deepEqual(l.input('\r'), [], 'an empty line is nothing')
    })

    it('keys the shell handles make the line unknown until Enter', () => {
        const l = new InputLine()
        typeEchoed(l, 'cd /var/l')
        l.input('\t')
        assert.ok(!l.certain)
        l.output('og/')
        assert.ok(!l.readyForGhost)
        assert.deepEqual(l.input('\r'), [{ line: 'cd /var/l', record: false }], 'not recorded: the shell completed it')
        assert.ok(l.certain, 'known again on a new line')
        typeEchoed(l, 'ls')
        l.input('\x1b[A')
        assert.ok(!l.certain, 'history recall')
        l.input('\r')
        typeEchoed(l, 'ab')
        l.unsure()
        assert.ok(!l.certain, 'the extension typed something itself')
    })

    it('one pasted line is typed text, several lines are not followed', () => {
        const l = new InputLine()
        l.input('\x1b[200~echo hi\x1b[201~')
        assert.equal(l.text, 'echo hi')
        assert.ok(l.certain)
        l.input('\x15')
        l.input('\x1b[200~a\rb\x1b[201~')
        assert.ok(!l.certain)
    })

    it('gray text only right after the echo of a known line', () => {
        const l = new InputLine()
        l.input('u')
        assert.ok(!l.readyForGhost, 'no echo yet')
        l.output('\x1b[1mu\x1b[0m')
        assert.ok(l.readyForGhost, 'echo with colors')
        l.input('p')
        l.output('p\r\nsomething else')
        assert.ok(!l.readyForGhost, 'more output after the echo')
        const b = new InputLine()
        typeEchoed(b, 'abc')
        b.input('\x7f')
        b.output('\b\x1b[K')
        assert.ok(b.readyForGhost, 'after Backspace erased with ESC[K')
        typeEchoed(b, '\x7f\x7f')
        assert.ok(!b.readyForGhost, 'an empty line has no suggestion')
    })
})

describe('command suggestions: history (TERM-31)', () => {
    it('suggests the most recent command that starts the same way', () => {
        const h = new CommandHistory()
        h.add('git status', 1)
        h.add('git stash', 2)
        h.add('ls -la', 3)
        assert.equal(h.inline('git st'), 'git stash')
        h.add('git status', 4)
        assert.equal(h.inline('git st'), 'git status')
        assert.equal(h.inline('git status'), undefined, 'nothing longer')
        assert.equal(h.inline(''), undefined)
        assert.equal(h.inline('  '), undefined)
        assert.equal(h.inline('xyz'), undefined)
    })

    it('ranks the list by use, starting-with first, and keeps a size limit', () => {
        const day = 86400000
        const h = new CommandHistory([], 3)
        h.add('a1', 0)
        h.add('b2', day)
        h.add('b2', day)
        h.add('c3 b', 2 * day)
        h.add('d4', 3 * day)
        assert.equal(h.size, 3, 'oldest dropped')
        assert.deepEqual(h.matching('', 10, 3 * day).map(e => e.cmd), ['b2', 'd4', 'c3 b'])
        assert.deepEqual(h.matching('b', 10, 3 * day).map(e => e.cmd), ['b2', 'c3 b'], 'starting with b first')
        assert.deepEqual(new CommandHistory(h.entries()).entries(), h.entries(), 'round trip')
        assert.equal(new CommandHistory([{ cmd: '', count: 1, last: 1 }, null as never]).size, 0, 'bad stored entries are skipped')
    })

    it('recognizes lines with secrets', () => {
        for (const s of ['mysql -u root -psecret', 'export DB_PASSWORD=x', 'curl -u admin:pw http://x', 'git clone https://me:tok@github.com/a/b',
            'sshpass -p x ssh h', 'cmd --password=abc', 'cmd --token abc', 'TOKEN=abc ./run']) {
            assert.ok(looksSecret(s), s)
        }
        for (const s of ['ls -la', 'passwd', 'cat /etc/passwd', 'git push', 'mysql -u root -p', 'grep token file.txt']) {
            assert.ok(!looksSecret(s), s)
        }
    })

    it('recognizes more kinds of secrets (SEC-32)', () => {
        for (const s of ['export AWS_SECRET_ACCESS_KEY=abc', 'docker login -u me -p s3cret registry.example', 'curl -H "Authorization: Bearer eyJabc" https://x',
            'htpasswd -b .htpasswd admin pw', 'echo pw | sudo -S apt update', 'smbclient //srv/share -U me%pw', 'cloudflared access ssh --service-token-secret x']) {
            assert.ok(looksSecret(s), s)
        }
        for (const s of ['docker login registry.example', 'sudo -s', 'htpasswd .htpasswd admin', 'ssh -o PubkeyAuthentication=yes h', 'df -h /']) {
            assert.ok(!looksSecret(s), s)
        }
    })
})

describe('command suggestions: drawing and the catalog (TERM-31)', () => {
    it('gray text keeps the cursor and does not wrap', () => {
        assert.equal(ghostSequence('ime -p'), '\x1b7\x1b[?7l\x1b[90mime -p\x1b[0m\x1b[?7h\x1b8')
        assert.equal(ghostSequence('a\x1bb\r'), '\x1b7\x1b[?7l\x1b[90mab\x1b[0m\x1b[?7h\x1b8', 'no control characters')
        assert.equal(stripAnsi('\x1b]0;title\x07\x1b[1;31mred\x1b[0m \x1b(Bok'), 'red ok')
    })

    it('catalog: unique names, a description each, subcommands', () => {
        const names = commandCatalog().map(c => c.name)
        assert.equal(new Set(names).size, names.length)
        assert.ok(commandCatalog().every(c => c.description))
        assert.ok(catalogCommand('systemctl')?.sub?.includes('restart'))
        assert.ok(catalogCommand('git')?.sub?.includes('status'))
        assert.equal(catalogCommand('nope'), undefined)
    })
})
