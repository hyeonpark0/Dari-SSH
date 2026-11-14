/**
 * Shell-command file backend (SFTP-35) run against a local POSIX sh (Linux, macOS, Git Bash on
 * Windows): the same commands the extension sends to servers without SFTP. Skipped when no sh with
 * `stat -c` is available. A real BusyBox server is covered by test/docker (scenario 10).
 */
import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { spawn, spawnSync } from 'child_process'
import type { ExecResult } from '../../src/ssh/connection'
import { openRemoteFs, RemoteFs, RemoteHost } from '../../src/sftp/remoteFs'
import { SFTP_STATUS } from '../../src/sftp/sftpOps'

const available = spawnSync('sh', ['-c', 'stat -c %f / >/dev/null']).status === 0

const host: RemoteHost = {
    sftp: () => Promise.reject(new Error('Unable to start subsystem: sftp')),
    exec: (command, opts = {}) => new Promise<ExecResult>((resolve, reject) => {
        const child = spawn('sh', ['-c', command], { cwd: undefined })
        const out: Buffer[] = []
        const err: Buffer[] = []
        child.stdout.on('data', (d: Buffer) => out.push(d))
        child.stderr.on('data', (d: Buffer) => err.push(d))
        child.on('error', reject)
        child.on('close', code => resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString(), code, truncated: false }))
        child.stdin.end(opts.stdin ? Buffer.from(opts.stdin) : undefined)
    }),
}

function sh (script: string): string {
    return spawnSync('sh', ['-c', script]).stdout.toString().trim()
}

let rfs: RemoteFs
let root = ''

describe('shell file backend (SFTP-35)', { skip: available ? false : 'no POSIX sh with stat -c' }, () => {
    before(async () => {
        rfs = await openRemoteFs(host)
        root = sh('mktemp -d')
    })

    after(() => {
        if (root) {
            spawnSync('sh', ['-c', `rm -rf '${root}'`])
        }
    })

    it('is chosen when the server has no SFTP', () => {
        assert.equal(rfs.kind, 'shell')
    })

    it('writes, reads and stats files, keeping bytes exact', async () => {
        const bytes = Buffer.concat([Buffer.from('한글 line\n'), Buffer.from([0, 1, 2, 255, 13, 10])])
        assert.equal(await rfs.writeFile(`${root}/a file.bin`, bytes), 'atomic')
        assert.deepEqual(await rfs.readFile(`${root}/a file.bin`), bytes)
        const st = await rfs.stat(`${root}/a file.bin`)
        assert.equal(st.kind, 'file')
        assert.equal(st.size, bytes.length)
        assert.ok(st.mtimeMs > Date.now() - 600_000)
        assert.equal(await rfs.exists(`${root}/a file.bin`), true)
        assert.equal(await rfs.exists(`${root}/missing`), false)
        assert.deepEqual(await rfs.readFile(`${root}/empty`).catch(e => e.code), SFTP_STATUS.NO_SUCH_FILE)
        assert.equal(await rfs.writeFile(`${root}/empty`, Buffer.alloc(0)), 'atomic')
        assert.equal((await rfs.readFile(`${root}/empty`)).length, 0)
    })

    it('keeps the permissions of a file it overwrites and leaves no temp files', async (t) => {
        if (sh(`touch '${root}/m'; chmod 750 '${root}/m'; stat -c %a '${root}/m'`) !== '750') {
            t.skip('file modes are not supported here')
            return
        }
        await rfs.chmod(`${root}/m`, 0o640)
        await rfs.writeFile(`${root}/m`, Buffer.from('x'))
        assert.equal((await rfs.stat(`${root}/m`)).permissions, 0o640)
        assert.equal(sh(`ls -a '${root}' | grep -c dari- || true`), '0')
    })

    it('lists folders including dot files and names with spaces', async () => {
        await rfs.mkdir(`${root}/dir`)
        await rfs.writeFile(`${root}/dir/.hidden`, Buffer.from('h'))
        await rfs.writeFile(`${root}/dir/with space.txt`, Buffer.from('w'))
        await rfs.mkdir(`${root}/dir/sub`)
        const list = await rfs.list(`${root}/dir`)
        assert.deepEqual(list.map(e => `${e.name}:${e.stat.kind}`).sort(), ['.hidden:file', 'sub:directory', 'with space.txt:file'])
        assert.deepEqual(await rfs.list(`${root}/dir/sub`), [])
        await assert.rejects(rfs.list(`${root}/nope`), (e: { code?: number }) => e.code === SFTP_STATUS.NO_SUCH_FILE)
    })

    it('renames with and without overwrite', async () => {
        await rfs.writeFile(`${root}/r1`, Buffer.from('1'))
        await rfs.writeFile(`${root}/r2`, Buffer.from('2'))
        await assert.rejects(rfs.rename(`${root}/r1`, `${root}/r2`, false), (e: { code?: number }) => e.code === SFTP_STATUS.FILE_ALREADY_EXISTS)
        await rfs.rename(`${root}/r1`, `${root}/r2`, true)
        assert.equal((await rfs.readFile(`${root}/r2`)).toString(), '1')
        await rfs.rename(`${root}/r2`, `${root}/r3`, false)
        assert.equal(await rfs.exists(`${root}/r2`), false)
    })

    it('removes files, empty folders and trees', async () => {
        await rfs.mkdir(`${root}/t`)
        await rfs.mkdir(`${root}/t/u`)
        await rfs.writeFile(`${root}/t/u/f`, Buffer.from('f'))
        await assert.rejects(rfs.remove(`${root}/t`, false))
        await rfs.remove(`${root}/t`, true)
        assert.equal(await rfs.exists(`${root}/t`), false)
        await assert.rejects(rfs.remove(`${root}/t`, true), (e: { code?: number }) => e.code === SFTP_STATUS.NO_SUCH_FILE)
        await assert.rejects(rfs.mkdir(`${root}/r3`), (e: { code?: number }) => e.code === SFTP_STATUS.FILE_ALREADY_EXISTS)
    })

    it('resolves real paths', async () => {
        assert.equal(await rfs.realpath(`${root}/dir/../dir`), sh(`cd '${root}/dir' && pwd -P`))
        assert.ok((await rfs.realpath('.')).startsWith('/'))
    })
})
