import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { browserItems, typedPath } from '../../src/sftp/remoteBrowser'

describe('remote path browser (SFTP-25)', () => {
    const entries = [
        { name: 'b.txt', type: 'file' as const },
        { name: '.config', type: 'directory' as const },
        { name: 'src', type: 'directory' as const },
        { name: 'App', type: 'directory' as const },
        { name: '.env', type: 'file' as const },
        { name: 'sock', type: 'other' as const },
    ]

    it('lists "select", "..", home, then folders (dot folders last) in folder mode', () => {
        assert.deepEqual(browserItems('/srv/www', entries, 'folder', '/home/me'), [
            { kind: 'select', path: '/srv/www' },
            { kind: 'up', path: '/srv' },
            { kind: 'home', path: '/home/me' },
            { kind: 'directory', name: 'App', path: '/srv/www/App' },
            { kind: 'directory', name: 'src', path: '/srv/www/src' },
            { kind: 'directory', name: '.config', path: '/srv/www/.config' },
        ])
    })

    it('adds files in file mode and has no ".." at the root nor home when already there', () => {
        const items = browserItems('/', entries, 'file', '/')
        assert.deepEqual(items.map(i => i.kind), ['directory', 'directory', 'directory', 'file', 'file'])
        assert.deepEqual(items.filter(i => i.kind === 'file').map(i => i.path), ['/b.txt', '/.env'])
    })

    it('understands typed paths and leaves plain text as a filter', () => {
        assert.equal(typedPath('/srv/www', '/etc/nginx/', '/home/me'), '/etc/nginx/')
        assert.equal(typedPath('/srv/www', ' /etc//nginx ', '/home/me'), '/etc/nginx')
        assert.equal(typedPath('/srv/www', '~', '/home/me'), '/home/me')
        assert.equal(typedPath('/srv/www', '~/app', '/home/me'), '/home/me/app')
        assert.equal(typedPath('/srv/www', '..', '/home/me'), '/srv')
        assert.equal(typedPath('/srv/www', '../log', '/home/me'), '/srv/log')
        assert.equal(typedPath('/srv/www', 'src/lib', '/home/me'), '/srv/www/src/lib')
        assert.equal(typedPath('/srv/www', 'src', '/home/me'), undefined)
        assert.equal(typedPath('/srv/www', '', '/home/me'), undefined)
    })
})
