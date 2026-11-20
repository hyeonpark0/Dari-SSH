import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { classifySudoFailure, sudoCommand, sudoScripts, sudoStdin, SudoSymlinkError, SUDO_INPUT_HEADER, SUDO_SYMLINK_EXIT, symlinkRefusal, usablePassword } from '../../src/sftp/sudoFs'

const sh = spawnSync('sh', ['-c', 'exit 0'])

describe('sudo for files (SFTP-36)', () => {
    it('runs the shell scripts through sudo, the password never on the command line', () => {
        assert.equal(sudoCommand('cat -- \'/etc/shadow\'', { kind: 'nopasswd' }), `sudo -n sh -c 'LC_ALL=C; export LC_ALL\ncat -- '\\''/etc/shadow'\\'''`)
        const withPw = sudoCommand('id -u', { kind: 'password', password: 'p@ss' })
        assert.ok(withPw.startsWith('sudo -k -S -p \'\' sh -c '), withPw)
        assert.ok(!withPw.includes('p@ss'))
    })

    it('sends the password line first, then a header and the data', () => {
        assert.equal(sudoStdin({ kind: 'nopasswd' }), undefined)
        assert.equal(Buffer.from(sudoStdin({ kind: 'password', password: '비밀' })!).toString('utf8'), '비밀\n')
        assert.equal(Buffer.from(sudoStdin({ kind: 'nopasswd' }, Buffer.from('x'))!).toString(), `${SUDO_INPUT_HEADER}\nx`)
        assert.equal(Buffer.from(sudoStdin({ kind: 'password', password: 'pw' }, Buffer.from([0, 10]))!).toString('latin1'), `pw\n${SUDO_INPUT_HEADER}\n\u0000\n`)
        assert.ok(usablePassword('a b'))
        assert.equal(usablePassword(''), false)
        assert.equal(usablePassword('a\nb'), false)
        assert.equal(usablePassword('a\rb'), false)
    })

    it('checks the header before it touches the file, and overwrites existing files in place', () => {
        const s = sudoScripts.write('/etc/a b.conf')
        const lines = s.split('\n')
        assert.equal(lines[0], 'IFS= read -r H || exit 98')
        assert.ok(lines[1].includes(`[ "$H" = ${SUDO_INPUT_HEADER} ]`))
        assert.ok(s.indexOf('[ "$H"') < s.indexOf('cat >'), 'nothing is written before the header check')
        assert.ok(s.includes(`P='/etc/a b.conf'`) && s.includes(`T='/etc/.a b.conf.dari-'$R.tmp`))
        assert.ok(s.includes('cat -- "$T" > "$P"'), 'in place: owner, group, mode and labels stay')
    })

    it('never writes through a symbolic link or a prepared temp name (SEC-28)', () => {
        const s = sudoScripts.write('/etc/a.conf')
        // the link check comes after the content arrived, right before the in-place write
        assert.ok(s.indexOf('[ -L "$P" ]; then rm') > s.indexOf('cat > "$T"'))
        assert.ok(s.indexOf('[ -L "$P" ]; then rm') < s.indexOf('cat -- "$T" > "$P"'))
        assert.ok(s.includes(`exit ${SUDO_SYMLINK_EXIT}`))
        assert.ok(s.includes('oflag=nofollow'), 'GNU dd refuses a link swapped in after the check')
        // the temp name is random on the server (the script is visible in ps) and created exclusively
        assert.ok(s.includes('/dev/urandom'))
        assert.ok(s.includes('( set -C; cat > "$T" )'))
        assert.ok(!/dari-[0-9a-f]{8}/.test(s), 'no client-chosen temp name')
        assert.ok(!s.includes('chmod'), 'no chmod by name: a new file gets its mode from umask')
    })

    it('reads a symlink refusal and names the link and its target (SEC-28)', () => {
        assert.equal(symlinkRefusal(97, 'dari-symlink\n../sudoers\n'), '../sudoers')
        assert.equal(symlinkRefusal(97, Buffer.from('dari-symlink\n')), '')
        assert.equal(symlinkRefusal(97, 'dari-symlink\na\nb\n'), 'a\nb')
        assert.equal(symlinkRefusal(0, 'dari-symlink\nx\n'), undefined)
        assert.equal(symlinkRefusal(97, 'in-place\n'), undefined)
        const e = new SudoSymlinkError('/srv/app/site.conf', '../../etc/sudoers')
        assert.equal(e.problem, 'symlink')
        assert.equal(e.target, '/etc/sudoers')
        assert.ok(e.message.includes('/srv/app/site.conf') && e.message.includes('open /etc/sudoers instead'), e.message)
        assert.equal(new SudoSymlinkError('/a/b', '/c/d').target, '/c/d')
        const unknown = new SudoSymlinkError('/a/b', '')
        assert.equal(unknown.target, '')
        assert.ok(unknown.message.includes('/a/b') && unknown.message.includes('open its target'), unknown.message)
    })

    it('tells why sudo refused', () => {
        assert.equal(classifySudoFailure(1, 'sudo: a password is required\n'), 'password')
        assert.equal(classifySudoFailure(1, 'sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper\n'), 'password')
        assert.equal(classifySudoFailure(1, 'Sorry, try again.\nsudo: 1 incorrect password attempt\n'), 'wrong-password')
        assert.equal(classifySudoFailure(1, 'sudo: no password was provided\n'), 'wrong-password')
        assert.equal(classifySudoFailure(1, 'sudo: sorry, you must have a tty to run sudo\n'), 'tty')
        assert.equal(classifySudoFailure(1, 'ops is not in the sudoers file.  This incident will be reported.\n'), 'denied')
        assert.equal(classifySudoFailure(1, 'Sorry, user ops is not allowed to execute \'/bin/sh -c x\' as root on web.\n'), 'denied')
        assert.equal(classifySudoFailure(127, 'sh: sudo: not found\n'), 'missing')
        assert.equal(classifySudoFailure(1, 'cat: /x: No such file or directory\n'), 'other')
    })
})

describe('sudo write script in a real sh (SEC-28)', { skip: sh.status !== 0 ? 'no sh' : false }, () => {
    const posix = process.platform !== 'win32'
    // `noNofollow`: a dd without oflag=nofollow, like BusyBox (the check-then-cat path)
    const write = (file: string, content: string, noNofollow = false, header = SUDO_INPUT_HEADER): { code: number | null, stdout: string, stderr: string } => {
        const script = (noNofollow ? 'dd () { return 1; }\n' : '') + sudoScripts.write(file.replace(/\\/g, '/'))
        const r = spawnSync('sh', ['-c', script], { input: Buffer.from(`${header}\n${content}`), encoding: 'utf8' })
        return { code: r.status, stdout: r.stdout, stderr: r.stderr }
    }
    const folder = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'dari-sudofs-'))
    const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter(n => n.includes('.dari-'))
    const canSymlink = (() => {
        const dir = folder()
        try {
            fs.symlinkSync('x', path.join(dir, 'l'))
            return true
        } catch {
            return false
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })()

    for (const noNofollow of [false, true]) {
        const mode = noNofollow ? ' (dd without nofollow)' : ''

        it(`overwrites an existing file in place${mode}`, () => {
            const dir = folder()
            try {
                const file = path.join(dir, 'site.conf')
                fs.writeFileSync(file, 'a much longer old content\n')
                const ino = fs.statSync(file).ino
                const r = write(file, 'new\n', noNofollow)
                assert.equal(r.code, 0, r.stderr)
                assert.equal(r.stdout.trim(), 'in-place')
                assert.equal(fs.readFileSync(file, 'utf8'), 'new\n')
                if (posix) {
                    assert.equal(fs.statSync(file).ino, ino, 'the same file, not a replacement')
                }
                assert.deepEqual(leftovers(dir), [])
            } finally {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        })

        it(`refuses a symbolic link and leaves its target alone${mode}`, { skip: canSymlink ? false : 'no symlinks on this PC' }, () => {
            const dir = folder()
            try {
                const target = path.join(dir, 'sudoers')
                fs.writeFileSync(target, 'root ALL=(ALL) ALL\n')
                const link = path.join(dir, 'site.conf')
                fs.symlinkSync('sudoers', link)
                const r = write(link, 'evil\n', noNofollow)
                assert.equal(r.code, SUDO_SYMLINK_EXIT, r.stderr)
                assert.equal(symlinkRefusal(r.code, r.stdout), 'sudoers')
                assert.equal(fs.readFileSync(target, 'utf8'), 'root ALL=(ALL) ALL\n')
                assert.equal(fs.readlinkSync(link), 'sudoers', 'the link stays')
                assert.deepEqual(leftovers(dir), [])
            } finally {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        })
    }

    it('creates a new file by renaming the temp file (mode 644)', () => {
        const dir = folder()
        try {
            const file = path.join(dir, 'new.conf')
            const r = write(file, 'fresh\n')
            assert.equal(r.code, 0, r.stderr)
            assert.equal(r.stdout.trim(), 'atomic')
            assert.equal(fs.readFileSync(file, 'utf8'), 'fresh\n')
            if (posix) {
                assert.equal(fs.statSync(file).mode & 0o777, 0o644)
            }
            assert.deepEqual(leftovers(dir), [])
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('touches nothing when the header is wrong (a password line sudo did not read)', () => {
        const dir = folder()
        try {
            const file = path.join(dir, 'site.conf')
            fs.writeFileSync(file, 'old\n')
            const r = write(file, 'new\n', false, 'secret-password')
            assert.equal(r.code, 98)
            assert.equal(fs.readFileSync(file, 'utf8'), 'old\n')
            assert.deepEqual(leftovers(dir), [])
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
