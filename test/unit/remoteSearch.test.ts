import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    buildFileSearchCommand, buildTextSearchCommand, fileNameGlob, parseFileSearchOutput, parseSearchInput,
    parseTextSearchOutput, previewLine, relativeTo,
} from '../../src/sftp/remoteSearch'

describe('remote search queries (SFTP-33/34)', () => {
    it('uses smart case and /regex/', () => {
        assert.deepEqual(parseSearchInput('hello'), { pattern: 'hello', regex: false, caseSensitive: false })
        assert.deepEqual(parseSearchInput('Hello'), { pattern: 'Hello', regex: false, caseSensitive: true })
        assert.deepEqual(parseSearchInput(' /fo+[0-9]/ '), { pattern: 'fo+[0-9]', regex: true, caseSensitive: false })
        assert.equal(parseSearchInput('   '), undefined)
        assert.deepEqual(parseSearchInput('/'), { pattern: '/', regex: false, caseSensitive: false })
    })

    it('builds a text search that prunes excluded folders', () => {
        const cmd = buildTextSearchCommand(
            { pattern: 'needle', regex: false, caseSensitive: false },
            { root: '/srv/app', exclude: ['.git', 'node_modules'], maxResults: 100 },
        )
        assert.match(cmd, /^sh -c '/)
        assert.ok(cmd.includes('-prune -o -type f'), cmd)
        assert.ok(cmd.includes('-F -i -e'), cmd)
        assert.ok(cmd.includes('head -n 101'), cmd)
        assert.ok(!cmd.includes(' -E '), cmd)
    })

    it('uses -E for regex and no -i when case-sensitive', () => {
        const cmd = buildTextSearchCommand({ pattern: 'A+', regex: true, caseSensitive: true }, { root: '/', exclude: [], maxResults: 10 })
        assert.ok(cmd.includes('-n -H -s -E -e'), cmd)
        assert.ok(!cmd.includes('-prune'), cmd)
    })

    it('builds a file name search with a glob', () => {
        assert.equal(fileNameGlob('conf'), '*conf*')
        assert.equal(fileNameGlob('*.log'), '*.log')
        const cmd = buildFileSearchCommand({ pattern: 'Conf', regex: false, caseSensitive: true }, { root: '/etc', exclude: ['.git'], maxResults: 5 })
        assert.ok(cmd.includes('-type f -name'), cmd)
        assert.ok(cmd.includes('*Conf*'), cmd)
        assert.ok(cmd.includes('head -n 6'), cmd)
        const ci = buildFileSearchCommand({ pattern: 'conf', regex: false, caseSensitive: false }, { root: '/etc', exclude: [], maxResults: 5 })
        assert.ok(ci.includes('-iname'), ci)
    })

    it('parses grep output, skipping lines outside root and binary notices', () => {
        const out = [
            '/srv/app/a.txt:3:hello: world',
            '/srv/app/dir/b:c.txt:10:x',
            'Binary file /srv/app/bin.dat matches',
            '/etc/passwd:1:root',
            '/srv/app/w.txt:7:windows line\r',
            '',
        ].join('\n')
        const r = parseTextSearchOutput(out, '/srv/app', 10)
        assert.deepEqual(r.items, [
            { path: '/srv/app/a.txt', line: 3, text: 'hello: world' },
            { path: '/srv/app/dir/b:c.txt', line: 10, text: 'x' },
            { path: '/srv/app/w.txt', line: 7, text: 'windows line' },
        ])
        assert.equal(r.truncated, false)
    })

    it('reports truncation when there are more results than the limit', () => {
        const r = parseTextSearchOutput(['/r/a:1:x', '/r/a:2:y', '/r/a:3:z'].join('\n'), '/r', 2)
        assert.equal(r.items.length, 2)
        assert.equal(r.truncated, true)
        assert.deepEqual(parseFileSearchOutput('/r/a\n/r/b\n/r/c\n/x/d\n', '/r', 2), { items: ['/r/a', '/r/b'], truncated: true })
        assert.deepEqual(parseFileSearchOutput('/a\n/b\n', '/', 10).items, ['/a', '/b'])
    })

    it('formats results', () => {
        assert.equal(relativeTo('/srv/app', '/srv/app/src/x.ts'), 'src/x.ts')
        const long = 'a'.repeat(300) + 'NEEDLE' + 'b'.repeat(300)
        const p = previewLine(long, { pattern: 'needle', regex: false, caseSensitive: false }, 60)
        assert.ok(p.includes('NEEDLE'), p)
        assert.ok(p.startsWith('…') && p.endsWith('…'), p)
        assert.equal(previewLine('\tshort  ', { pattern: 'x', regex: false, caseSensitive: false }), 'short')
    })
})
