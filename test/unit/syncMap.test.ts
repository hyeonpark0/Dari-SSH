import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { DEFAULT_IGNORE, findLink, globToRegExp, isIgnored, linkAt, linkToSetting, parseSyncLinks, relativeInside, remotePathFor } from '../../src/sync/syncMap'

describe('local ↔ server folder links', () => {
    it('reads the setting, with defaults and invalid entries skipped', () => {
        const links = parseSyncLinks([
            { local: 'C:\\proj', host: 'web', remote: '/srv/app/' },
            { local: '/home/me/x', host: 'db', remote: '/opt/x', uploadOnSave: false, ignore: ['*.log'] },
            { local: 'C:\\y', host: 'web', remote: 'relative/path' },
            { host: 'web', remote: '/a' },
            'junk',
        ])
        assert.deepEqual(links, [
            { local: 'C:\\proj', host: 'web', remote: '/srv/app', uploadOnSave: true, ignore: DEFAULT_IGNORE },
            { local: '/home/me/x', host: 'db', remote: '/opt/x', uploadOnSave: false, ignore: ['*.log'] },
        ])
        assert.deepEqual(linkToSetting(links[0]), { local: 'C:\\proj', host: 'web', remote: '/srv/app' })
        assert.deepEqual(linkToSetting(links[1]), { local: '/home/me/x', host: 'db', remote: '/opt/x', uploadOnSave: false, ignore: ['*.log'] })
    })

    it('finds paths inside a folder (case-insensitive on Windows) and not in look-alike folders', () => {
        if (process.platform === 'win32') {
            assert.equal(relativeInside('D:\\proj', 'd:\\Proj\\src\\a.ts', 'win32'), 'src/a.ts')
            assert.equal(relativeInside('D:\\proj', 'D:\\project\\a.ts', 'win32'), undefined)
            assert.equal(relativeInside('D:\\proj\\', 'D:\\proj', 'win32'), '')
        } else {
            assert.equal(relativeInside('/home/me/proj', '/home/me/proj/src/a.ts', 'linux'), 'src/a.ts')
            assert.equal(relativeInside('/home/me/proj', '/home/me/project/a.ts', 'linux'), undefined)
            assert.equal(relativeInside('/home/me/proj/', '/home/me/proj', 'linux'), '')
        }
    })

    it('uses the innermost link and maps to the remote path', () => {
        const base = process.platform === 'win32' ? 'C:\\w' : '/w'
        const sep = process.platform === 'win32' ? '\\' : '/'
        const links = parseSyncLinks([
            { local: base, host: 'a', remote: '/srv' },
            { local: `${base}${sep}sub`, host: 'b', remote: '/other' },
        ])
        const found = findLink(links, `${base}${sep}sub${sep}x${sep}f.txt`, process.platform)!
        assert.equal(found.link.host, 'b')
        assert.equal(found.relative, 'x/f.txt')
        assert.equal(remotePathFor(found.link, found.relative), '/other/x/f.txt')
        assert.equal(remotePathFor(found.link, ''), '/other')
        assert.equal(findLink(links, process.platform === 'win32' ? 'C:\\elsewhere\\f' : '/elsewhere/f', process.platform), undefined)
    })

    it('finds the link of exactly this folder (Explorer decorations), not of its contents', () => {
        const base = process.platform === 'win32' ? 'C:\\w' : '/w'
        const sep = process.platform === 'win32' ? '\\' : '/'
        const links = parseSyncLinks([
            { local: base, host: 'a', remote: '/srv' },
            { local: `${base}${sep}sub`, host: 'b', remote: '/other', uploadOnSave: false },
        ])
        assert.equal(linkAt(links, base + sep, process.platform)?.host, 'a')
        assert.equal(linkAt(links, `${base}${sep}sub`, process.platform)?.host, 'b')
        assert.equal(linkAt(links, `${base}${sep}other`, process.platform), undefined)
        assert.equal(linkAt(links, `${base}${sep}sub${sep}x`, process.platform), undefined)
        if (process.platform === 'win32') {
            assert.equal(linkAt(links, 'c:\\W\\SUB', 'win32')?.host, 'b', 'case-insensitive on Windows')
        }
    })

    it('turns globs into patterns', () => {
        assert.ok(globToRegExp('*.log').test('app.log'))
        assert.ok(!globToRegExp('*.log').test('dir/app.log'))
        assert.ok(globToRegExp('dist/**/*.map').test('dist/a/b/x.map'))
        assert.ok(globToRegExp('dist/**/*.map').test('dist/x.map'))
        assert.ok(globToRegExp('a?c').test('abc'))
        assert.ok(!globToRegExp('a.c').test('abc'), 'dots are literal')
    })

    it('ignores names at any depth and paths with their contents', () => {
        assert.equal(isIgnored('node_modules/x/index.js', DEFAULT_IGNORE), true)
        assert.equal(isIgnored('src/.git/HEAD', DEFAULT_IGNORE), true)
        assert.equal(isIgnored('src/app.ts', DEFAULT_IGNORE), false)
        assert.equal(isIgnored('logs/a.log', ['*.log']), true)
        assert.equal(isIgnored('build/out/x.js', ['build/**']), true)
        assert.equal(isIgnored('build/out/x.js', ['build/out']), true, 'a folder path covers its contents')
        assert.equal(isIgnored('rebuild/x.js', ['build/**']), false)
    })
})
