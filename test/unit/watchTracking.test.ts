import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { diffListing, entrySignature, globToRegExp, isBelow, listingOf, TrackedFolders, WatchExcludes } from '../../src/sftp/watchTracking'

const file = (size: number, mtimeMs = 1000) => ({ kind: 'file', size, mtimeMs })
const dir = (mtimeMs = 1000) => ({ kind: 'directory', size: 4096, mtimeMs })

describe('change polling of remote folders (SFTP-18)', () => {
    it('compares two listings: created, changed (size, mtime, kind) and deleted children', () => {
        const before = listingOf([
            { name: 'same.txt', stat: file(1) },
            { name: 'grown.txt', stat: file(1) },
            { name: 'touched.txt', stat: file(1, 1000) },
            { name: 'sub', stat: dir(1000) },
            { name: 'gone.txt', stat: file(1) },
            { name: 'was-file', stat: file(1) },
        ])
        const now = listingOf([
            { name: 'same.txt', stat: file(1) },
            { name: 'grown.txt', stat: file(2) },
            { name: 'touched.txt', stat: file(1, 2000) },
            { name: 'sub', stat: dir(3000) },
            { name: 'new.txt', stat: file(5) },
            { name: 'was-file', stat: dir(1000) },
        ])
        assert.deepEqual(diffListing(before, now), {
            created: ['new.txt'],
            changed: ['grown.txt', 'touched.txt', 'sub', 'was-file'],
            deleted: ['gone.txt'],
        })
        assert.deepEqual(diffListing(now, now), { created: [], changed: [], deleted: [] })
        assert.equal(entrySignature({ kind: null, size: 0, mtimeMs: 0 }), '?:0:0')
    })

    it('knows what is below a root', () => {
        assert.ok(isBelow('/home/ops', '/home/ops/a'))
        assert.ok(isBelow('/home/ops/', '/home/ops/a/b'))
        assert.ok(isBelow('/', '/etc'))
        assert.equal(isBelow('/home/ops', '/home/ops'), false)
        assert.equal(isBelow('/home/ops', '/home/opsx/a'), false)
        assert.equal(isBelow('/home/ops', '/home'), false)
    })

    it('reads VS Code watcher exclude globs', () => {
        const nm = globToRegExp('**/node_modules/*/**')
        assert.ok(nm.test('/srv/app/node_modules/left-pad'), 'a package folder')
        assert.ok(nm.test('/srv/app/node_modules/left-pad/lib'))
        assert.ok(nm.test('node_modules/x'), 'leading **/ may match nothing')
        assert.equal(nm.test('/srv/app/node_modules'), false, 'node_modules itself is still polled')
        const git = globToRegExp('**/.git/objects/**')
        assert.ok(git.test('/srv/app/.git/objects'), 'trailing /** also matches the folder itself')
        assert.ok(git.test('/srv/app/.git/objects/ab'))
        assert.equal(git.test('/srv/app/.git'), false)
        assert.equal(git.test('/srv/app/xgit/objects'), false, 'the dot is literal')
        const braces = globToRegExp('**/{dist,build}/**')
        assert.ok(braces.test('/a/dist') && braces.test('/a/build/x'))
        assert.equal(braces.test('/a/distx'), false)
        assert.ok(globToRegExp('logs/*.l?g').test('logs/app.log'))
        assert.equal(globToRegExp('logs/*.log').test('logs/a/b.log'), false, '* stays in one segment')
        assert.ok(globToRegExp('**/cache[0-9]').test('/x/cache7'))
        assert.ok(globToRegExp('**').test('/anything/at/all'))
    })

    it('keeps excluded folders out, matching relative globs below the root', () => {
        const ex = new WatchExcludes(['**/node_modules/*/**', '**/.git/objects/**', 'tmp/**'])
        assert.ok(ex.excludes('/srv/app', '/srv/app/node_modules/express'))
        assert.ok(ex.excludes('/srv/app', '/srv/app/.git/objects'))
        assert.ok(ex.excludes('/srv/app', '/srv/app/tmp'), 'relative to the watch root')
        assert.ok(ex.excludes('/srv/app', '/srv/app/tmp/x'))
        assert.equal(ex.excludes('/srv/app', '/srv/app/src'), false)
        assert.equal(ex.excludes('/srv/app', '/srv/app/node_modules'), false)
        assert.equal(ex.excludes('/srv/app', '/srv/app/src/tmp'), false, 'relative glob only from the root')
        assert.equal(new WatchExcludes().excludes('/a', '/a/b'), false)
    })

    it('reads the relative excludes VS Code passes for an opened folder (default files.watcherExclude)', () => {
        // what VS Code 1.10x passes to watch(): the defaults relative to the folder, and one level down
        const ex = new WatchExcludes(['.git/objects/**', '.git/subtree-cache/**', '.hg/store/**', '*/.git/objects/**', '*/.git/subtree-cache/**', '*/.hg/store/**'])
        assert.ok(ex.excludes('/home/ops/proj', '/home/ops/proj/.git/objects'))
        assert.ok(ex.excludes('/home/ops/proj', '/home/ops/proj/.git/objects/ab'))
        assert.ok(ex.excludes('/home/ops/proj', '/home/ops/proj/sub/.git/objects'), 'a repository one level down')
        assert.equal(ex.excludes('/home/ops/proj', '/home/ops/proj/.git'), false)
        assert.equal(ex.excludes('/home/ops/proj', '/home/ops/proj/.git/refs'), false)
        assert.equal(ex.excludes('/home/ops/proj', '/home/ops/proj/src'), false)
    })

    it('tracks the most recently listed folders up to a limit, with their baselines', () => {
        const t = new TrackedFolders(3)
        const l1 = listingOf([{ name: 'a', stat: file(1) }])
        t.touch('/r/a', l1)
        t.touch('/r/b', undefined)
        t.touch('/r/c', undefined)
        t.touch('/r/a', l1) // listed again: now the most recent
        t.touch('/r/d', undefined)
        assert.deepEqual(t.list(), ['/r/c', '/r/a', '/r/d'], 'the oldest (/r/b) dropped')
        assert.equal(t.baseline('/r/a'), l1)

        t.setBaseline('/r/c', l1)
        assert.equal(t.baseline('/r/c'), l1)
        assert.deepEqual(t.list(), ['/r/c', '/r/a', '/r/d'], 'a new baseline does not reorder')
        t.setBaseline('/r/zzz', l1)
        assert.equal(t.has('/r/zzz'), false, 'setBaseline never adds')

        t.forget('/r/a')
        assert.ok(t.has('/r/a'))
        assert.equal(t.baseline('/r/a'), undefined, 'our own change: the next poll is the baseline')
    })

    it('stops polling a folder that is gone and everything below it', () => {
        const t = new TrackedFolders(10)
        for (const d of ['/r/a', '/r/a/x', '/r/a/x/y', '/r/ab', '/r/b']) {
            t.touch(d, undefined)
        }
        t.remove('/r/a')
        assert.deepEqual(t.list(), ['/r/ab', '/r/b'])
        assert.equal(t.size, 2)
    })
})
