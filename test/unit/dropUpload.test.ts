import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { dropItemNames, droppedPaths, dropUploadMode, expandHome, remoteTarget, titleFolder, uriList } from '../../src/terminal/dropUpload'

describe('drop to upload: dropped paths (TERM-30)', () => {
    const posixFiles = new Set(['/home/me/a.txt', '/home/me/my file.txt', '/home/me/dir', '/tmp/x', '/tmp/x y'])
    const posix = (data: string): string[] | undefined => droppedPaths(data, p => posixFiles.has(p), 'linux')
    const winFiles = new Set(['C:\\Users\\me\\a.txt', 'C:\\Users\\me\\My Docs', 'C:\\Users\\me\\My Docs\\b c.txt', 'D:\\x', '\\\\srv\\share\\f.txt'])
    const win = (data: string): string[] | undefined => droppedPaths(data, p => winFiles.has(p), 'win32')

    it('takes input that is only existing local paths', () => {
        assert.deepEqual(posix('/home/me/a.txt'), ['/home/me/a.txt'])
        assert.deepEqual(posix('/home/me/a.txt '), ['/home/me/a.txt'], 'a trailing space')
        assert.deepEqual(posix('/home/me/my file.txt'), ['/home/me/my file.txt'], 'spaces without quotes')
        assert.deepEqual(posix('/home/me/a.txt /home/me/my file.txt /home/me/dir'), ['/home/me/a.txt', '/home/me/my file.txt', '/home/me/dir'])
        assert.deepEqual(posix('/tmp/x y /tmp/x'), ['/tmp/x y', '/tmp/x'], 'longest name first, then the rest')
        assert.deepEqual(posix('\x1b[200~/home/me/a.txt\x1b[201~'), ['/home/me/a.txt'], 'bracketed paste')
        assert.deepEqual(posix('/home/me/a.txt /home/me/a.txt'), ['/home/me/a.txt'], 'once each')
    })

    it('understands quoting and backslash escapes', () => {
        assert.deepEqual(posix('\'/home/me/my file.txt\''), ['/home/me/my file.txt'])
        assert.deepEqual(posix('"/home/me/my file.txt" \'/tmp/x\''), ['/home/me/my file.txt', '/tmp/x'])
        assert.deepEqual(posix('/home/me/my\\ file.txt'), ['/home/me/my file.txt'])
        assert.deepEqual(win('\'C:\\Users\\me\\My Docs\\b c.txt\''), ['C:\\Users\\me\\My Docs\\b c.txt'], 'PowerShell style')
    })

    it('Windows paths with either slash, drives and shares', () => {
        assert.deepEqual(win('C:\\Users\\me\\a.txt'), ['C:\\Users\\me\\a.txt'])
        assert.deepEqual(win('C:/Users/me/a.txt'), ['C:\\Users\\me\\a.txt'], 'VS Code may send forward slashes')
        assert.deepEqual(win('C:\\Users\\me\\My Docs D:\\x'), ['C:\\Users\\me\\My Docs', 'D:\\x'])
        assert.deepEqual(win('\\\\srv\\share\\f.txt'), ['\\\\srv\\share\\f.txt'])
    })

    it('leaves everything else to the shell', () => {
        for (const data of ['l', 'ls -l /home/me/a.txt', '/home/me/a.txt\r', 'cat /home/me/a.txt', '/home/me/missing', 'home/me/a.txt',
            '/home/me/a.txt /nope', '/home/me/a.txt\x1b[A', '', ' ', '/', '\'/home/me/a.txt', '/home/me/a.txt\\']) {
            assert.equal(posix(data), undefined, JSON.stringify(data))
        }
        assert.equal(win('/home/me/a.txt'), undefined, 'not absolute on Windows')
        assert.equal(win('C:\\Users\\me\\a.txt\r'), undefined)
        assert.equal(droppedPaths('/x'.repeat(40000), () => true, 'linux'), undefined, 'too long')
    })

    it('a space after a quoted path is required', () => {
        assert.equal(posix('\'/tmp/x\'/tmp/x'), undefined)
    })
})

describe('drop to upload: the shell folder (TERM-30)', () => {
    it('reads user@host: dir titles', () => {
        assert.deepEqual(titleFolder('me@web1: ~/src/app'), { user: 'me', dir: '~/src/app' })
        assert.deepEqual(titleFolder('me@web1: ~'), { user: 'me', dir: '~' })
        assert.deepEqual(titleFolder('root@web1:/etc/nginx/'), { user: 'root', dir: '/etc/nginx' })
        assert.deepEqual(titleFolder('me@web1: /'), { user: 'me', dir: '/' })
        assert.deepEqual(titleFolder('me@web1: /srv/my files'), { user: 'me', dir: '/srv/my files' })
        for (const title of [undefined, '', 'vim notes.txt', 'me@web1', 'web1: /etc', 'me@web1: src', 'top - 10:00:01 up 3 days']) {
            assert.equal(titleFolder(title), undefined, String(title))
        }
    })

    it('expands ~ and builds the remote path', () => {
        assert.equal(expandHome('~', '/home/me'), '/home/me')
        assert.equal(expandHome('~/src', '/home/me'), '/home/me/src')
        assert.equal(expandHome('/etc', '/home/me'), '/etc')
        assert.equal(remoteTarget('/home/me', 'C:\\Users\\me\\a b.txt', 'win32'), '/home/me/a b.txt')
        assert.equal(remoteTarget('/', '/tmp/x', 'linux'), '/x')
    })
})

describe('drop to upload: confirm before uploading (SEC-27)', () => {
    it('asks by default: unknown or missing settings are ask, and package.json says so', () => {
        assert.equal(dropUploadMode(undefined), 'ask')
        assert.equal(dropUploadMode('ask'), 'ask')
        assert.equal(dropUploadMode('Upload'), 'ask')
        assert.equal(dropUploadMode(true), 'ask')
        assert.equal(dropUploadMode('upload'), 'upload', 'set on purpose: kept')
        assert.equal(dropUploadMode('off'), 'off')
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pkg = require('../../../package.json') as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } }
        assert.equal(pkg.contributes.configuration.properties['dari.terminal.dropUpload'].default, 'ask')
    })

    it('names the dropped items, a few at most, with how many more', () => {
        assert.deepEqual(dropItemNames(['/home/me/.ssh'], 5, 'linux'), { names: ['.ssh'], more: 0 })
        assert.deepEqual(dropItemNames(['C:\\Users\\me\\a b.txt', 'D:\\'], 5, 'win32'), { names: ['a b.txt', 'D:\\'], more: 0 })
        assert.deepEqual(dropItemNames(['/a', '/b', '/c', '/d'], 2, 'linux'), { names: ['a', 'b'], more: 2 })
        assert.deepEqual(dropItemNames(['/'], 5, 'linux'), { names: ['/'], more: 0 })
    })
})

describe('drop on a host: the dropped list (TERM-32)', () => {
    it('reads one URI per line, without comments or blank lines', () => {
        assert.deepEqual(uriList('# from the Explorer\r\nfile:///c%3A/a%20b.txt\r\n\r\n  file:///home/u/dir  \nsftp://h/x\n'),
            ['file:///c%3A/a%20b.txt', 'file:///home/u/dir', 'sftp://h/x'])
        assert.deepEqual(uriList(''), [])
    })
})
