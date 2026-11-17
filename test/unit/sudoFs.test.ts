import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { classifySudoFailure, sudoCommand, sudoScripts, sudoStdin, SUDO_INPUT_HEADER, usablePassword } from '../../src/sftp/sudoFs'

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
        const s = sudoScripts.write('/etc/a b.conf', '.a b.conf.dari-1.tmp')
        const lines = s.split('\n')
        assert.equal(lines[0], 'IFS= read -r H || exit 98')
        assert.ok(lines[1].includes(`[ "$H" = ${SUDO_INPUT_HEADER} ]`))
        assert.ok(s.indexOf('[ "$H"') < s.indexOf('cat >'), 'nothing is written before the header check')
        assert.ok(s.includes(`P='/etc/a b.conf'`) && s.includes(`T='/etc/.a b.conf.dari-1.tmp'`))
        assert.ok(s.includes('cat -- "$T" > "$P"'), 'in place: owner, group, mode and labels stay')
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
