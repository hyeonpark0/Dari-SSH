/**
 * sudo for files (SFTP-36) against a local POSIX sh, with a fake `sudo` in front: it takes the
 * password line from stdin like `sudo -S` (or, "cached", leaves it unread like a sudo with cached
 * credentials would) and runs the rest of the command. Real sudo is covered by test/docker
 * (scenario 38). Skipped when no sh with `stat -c` is available.
 */
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { spawn, spawnSync } from 'child_process'
import type { ExecResult } from '../../src/ssh/connection'
import type { RemoteHost } from '../../src/sftp/remoteFs'
import { SFTP_STATUS } from '../../src/sftp/sftpOps'
import { probeSudo, SudoError, SudoRemoteFs } from '../../src/sftp/sudoFs'

const available = spawnSync('sh', ['-c', 'stat -c %f / >/dev/null']).status === 0

interface FakeSudo {
    /** null: passwordless */
    password: string | null
    /** sudo has cached credentials and does not read the password line */
    cached?: boolean
    commands: string[]
}

function runSh (command: string, stdin: Buffer): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
        const child = spawn('sh', ['-c', command])
        const out: Buffer[] = []
        const err: Buffer[] = []
        child.stdout.on('data', (d: Buffer) => out.push(d))
        child.stderr.on('data', (d: Buffer) => err.push(d))
        child.on('error', reject)
        child.on('close', code => resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString(), code, truncated: false }))
        // A command that does not read its input (stat, cat of a file) may end before the input is
        // written: an SSH server drops such input too, so only that case is ignored
        child.stdin.on('error', (e: NodeJS.ErrnoException) => {
            if (e.code !== 'EPIPE' && e.code !== 'EOF') {
                reject(e)
            }
        })
        child.stdin.end(stdin)
    })
}

function fakeHost (sudo: FakeSudo): RemoteHost {
    return {
        sftp: () => Promise.reject(new Error('not used')),
        exec: async (command, opts = {}) => {
            sudo.commands.push(command)
            const stdin = Buffer.from(opts.stdin ?? Buffer.alloc(0))
            const fail = (stderr: string): ExecResult => ({ stdout: Buffer.alloc(0), stderr, code: 1, truncated: false })
            let m = /^sudo -n (.*)$/s.exec(command)
            if (m) {
                return sudo.password === null ? runSh(m[1], stdin) : fail('sudo: a password is required\n')
            }
            m = /^sudo -k -S -p '' (.*)$/s.exec(command)
            if (!m) {
                return fail(`not a sudo command: ${command}`)
            }
            if (sudo.password === null || sudo.cached) {
                return runSh(m[1], stdin)
            }
            const nl = stdin.indexOf(10)
            const line = (nl < 0 ? stdin : stdin.subarray(0, nl)).toString('utf8')
            if (line !== sudo.password) {
                return fail('Sorry, try again.\nsudo: 1 incorrect password attempt\n')
            }
            return runSh(m[1], nl < 0 ? Buffer.alloc(0) : stdin.subarray(nl + 1))
        },
    }
}

function sh (script: string): string {
    return spawnSync('sh', ['-c', script]).stdout.toString().trim()
}

let root = ''

describe('sudo for files (SFTP-36)', { skip: available ? false : 'no POSIX sh with stat -c' }, () => {
    before(() => {
        root = sh('mktemp -d')
    })

    after(() => {
        if (root) {
            spawnSync('sh', ['-c', `rm -rf '${root}'`])
        }
    })

    it('finds out whether sudo needs a password and whether it accepts one', async () => {
        assert.deepEqual(await probeSudo(fakeHost({ password: null, commands: [] })), { ok: true, auth: { kind: 'nopasswd' } })
        const sudo: FakeSudo = { password: 'pw 1', commands: [] }
        assert.deepEqual(await probeSudo(fakeHost(sudo)), { ok: false, problem: 'password' })
        assert.deepEqual(await probeSudo(fakeHost(sudo), 'wrong'), { ok: false, problem: 'wrong-password' })
        assert.deepEqual(await probeSudo(fakeHost(sudo), 'pw 1'), { ok: true, auth: { kind: 'password', password: 'pw 1' } })
        assert.deepEqual(await probeSudo(fakeHost(sudo), 'two\nlines'), { ok: false, problem: 'wrong-password' })
        assert.ok(sudo.commands.every(c => !c.includes('pw 1')), 'the password never appears in a command line')
    })

    for (const mode of ['nopasswd', 'password'] as const) {
        it(`reads, lists and writes through sudo (${mode})`, async () => {
            const sudo: FakeSudo = { password: mode === 'password' ? 'secret' : null, commands: [] }
            const rfs = new SudoRemoteFs(fakeHost(sudo), mode === 'password' ? { kind: 'password', password: 'secret' } : { kind: 'nopasswd' })
            assert.equal(rfs.kind, 'sudo')
            const dir = `${root}/${mode}`
            await rfs.mkdir(dir)
            const bytes = Buffer.concat([Buffer.from('한글 line\n'), Buffer.from([0, 1, 2, 255, 13, 10])])
            assert.equal(await rfs.writeFile(`${dir}/new.bin`, bytes), 'atomic', 'a new file is created')
            assert.deepEqual(await rfs.readFile(`${dir}/new.bin`), bytes)
            assert.equal((await rfs.stat(`${dir}/new.bin`)).size, bytes.length)
            assert.equal(await rfs.writeFile(`${dir}/new.bin`, Buffer.from('second')), 'in-place', 'an existing file is overwritten in place')
            assert.equal((await rfs.readFile(`${dir}/new.bin`)).toString(), 'second')
            assert.deepEqual((await rfs.list(dir)).map(e => e.name), ['new.bin'], 'no temp file left')
            assert.equal(await rfs.exists(`${dir}/missing`), false)
            await assert.rejects(rfs.readFile(`${dir}/missing`), (e: { code?: number }) => e.code === SFTP_STATUS.NO_SUCH_FILE)
            assert.ok(sudo.commands.every(c => !c.includes('secret')), 'the password never appears in a command line')
        })
    }

    it('keeps the mode of a file it overwrites (in place)', async (t) => {
        if (sh(`touch '${root}/m'; chmod 640 '${root}/m'; ln '${root}/m' '${root}/m-link'; stat -c %a '${root}/m'`) !== '640') {
            t.skip('file modes are not supported here')
            return
        }
        const rfs = new SudoRemoteFs(fakeHost({ password: null, commands: [] }), { kind: 'nopasswd' })
        await rfs.writeFile(`${root}/m`, Buffer.from('x'))
        assert.equal((await rfs.stat(`${root}/m`)).permissions, 0o640)
        assert.equal(sh(`cat '${root}/m-link'`), 'x', 'the same file (hard link) — not replaced')
    })

    it('never writes the password into a file when sudo does not read it', async () => {
        const sudo: FakeSudo = { password: 'hunter2', cached: true, commands: [] }
        const rfs = new SudoRemoteFs(fakeHost(sudo), { kind: 'password', password: 'hunter2' })
        await rfs.mkdir(`${root}/cached`).catch(() => undefined)
        sh(`printf old > '${root}/cached/f'`)
        await assert.rejects(rfs.writeFile(`${root}/cached/f`, Buffer.from('new')), /unexpected input/)
        await assert.rejects(rfs.writeFile(`${root}/cached/g`, Buffer.from('new')), /unexpected input/)
        assert.equal(sh(`cat '${root}/cached/f'`), 'old', 'the file is untouched')
        assert.equal(sh(`ls -a '${root}/cached' | grep -v '^\\.\\.\\?$' | tr '\\n' ' '`), 'f', 'no new file, no temp file')
        assert.equal(sh(`grep -rl hunter2 '${root}' || true`), '')
    })

    it('reports sudo refusing as a permission error of its own', async () => {
        const rfs = new SudoRemoteFs(fakeHost({ password: 'right', commands: [] }), { kind: 'password', password: 'wrong' })
        await assert.rejects(rfs.readFile(`${root}/m`), (e: unknown) =>
            e instanceof SudoError && e.problem === 'wrong-password' && e.code === SFTP_STATUS.PERMISSION_DENIED)
        const noPw = new SudoRemoteFs(fakeHost({ password: 'right', commands: [] }), { kind: 'nopasswd' })
        await assert.rejects(noPw.stat(`${root}/m`), (e: unknown) => e instanceof SudoError && e.problem === 'password')
    })
})
