import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { bar, canDelete, deleteCommand, diskUsageScript, DU_MARKER, formatKb, normalizeDir, parseDiskUsage } from '../../src/ssh/diskUsage'

// Real output of diskUsageScript('/tmp/t') (same on BusyBox and GNU): a name with a newline in it
// ("new\nline") splits its du line
const OUT = [
    'motd noise', DU_MARKER,
    '@@df', 'overlay              1055762868   5279004 996780392   1% /',
    '@@dirs', '/tmp/t/b', '/tmp/t/a dir', '/tmp/t/data',
    '@@mounts', '/', '/proc', '/tmp/t/data', '/mnt/with\\040space',
    '@@du',
    '0\t/tmp/t/new', 'line',
    '52\t/tmp/t/top.log',
    '4\t/tmp/t/b',
    '0\t/tmp/t/link',
    '300\t/tmp/t/a dir',
    '4\t/tmp/t/data',
    '364\t/tmp/t',
    '@@end', '',
].join('\n')

describe('disk usage', () => {
    it('reads du -akx -d 1: largest first, folders, other disks, the disk it is on', () => {
        const u = parseDiskUsage('/tmp/t/', OUT, "du: can't open '/tmp/t/b/secret': Permission denied\n")
        assert.equal(u.path, '/tmp/t')
        assert.equal(u.totalKb, 364)
        assert.deepEqual(u.entries.map(e => [e.name, e.kb, e.dir, e.mount]), [
            ['a dir', 300, true, false],
            ['top.log', 52, false, false],
            ['b', 4, true, false],
            ['data', 4, true, true],
            ['link', 0, false, false],
            // the first half of "new\nline": harmless (size 0, a path that does not exist)
            ['new', 0, false, false],
        ])
        assert.deepEqual(u.disk, { sizeKb: 1055762868, usedKb: 5279004, availKb: 996780392, mount: '/' })
        assert.equal(u.unreadable, 1)
    })

    it('measures the root folder', () => {
        const u = parseDiskUsage('/', [DU_MARKER, '@@dirs', '/var', '@@du', '900\t/var', '12\t/etc/x', '1000\t/', '@@end'].join('\n'))
        assert.deepEqual(u.entries.map(e => [e.path, e.dir]), [['/var', true]])
        assert.equal(u.totalKb, 1000)
    })

    it('tells a path that is not a folder, and output without the marker', () => {
        assert.throws(() => parseDiskUsage('/etc/hosts', `${DU_MARKER}\n@@notdir\n`), /not a folder/)
        assert.throws(() => parseDiskUsage('/x', 'sh: du: not found'), /unexpected output/)
    })

    it('the script quotes the folder and finds the depth option the server has', () => {
        const s = diskUsageScript("/srv/it's here/")
        assert.match(s, /^D='\/srv\/it'\\''s here'$/m)
        assert.match(s, /--max-depth=1/)
        assert.match(s, /^echo '@@du'; du -akx \$DEPTH -- "\$D"$/m)
        assert.equal(normalizeDir('var//log/'), '/var/log')
    })

    it('deletes only two levels down or deeper, never in /proc, /sys, /dev, /run', () => {
        for (const p of ['/', '/var', '/home/', '/proc/1', '/sys/kernel', '/dev/shm', '/run/user', '/var/../etc']) {
            assert.ok(!canDelete(p), p)
            assert.throws(() => deleteCommand(p), /refusing/)
        }
        assert.ok(canDelete('/var/log/old'))
        assert.equal(deleteCommand("/home/me/it's big/"), "rm -rf -- '/home/me/it'\\''s big'")
    })

    it('formats sizes and bars', () => {
        assert.equal(formatKb(512), '512 KB')
        assert.equal(formatKb(1536), '1.5 MB')
        assert.equal(formatKb(300 * 1024 * 1024), '300 GB')
        assert.equal(bar(0.5, 4), '██░░')
        assert.equal(bar(2, 2), '██')
    })
})
