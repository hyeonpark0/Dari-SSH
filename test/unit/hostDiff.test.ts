import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
    finishFolderDiff, groupByHash, hashScript, listScript, parseHashes, parseListing, pickTool, planFolderDiff, shortHash, TreeListing,
} from '../../src/sftp/hostDiff'

const SHA_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

// Output shapes as GNU findutils 4.9 (Debian 12) and BusyBox 1.36 (Alpine) print them
const GNU_LIST = [
    'Warning: Permanently added …', '@@dari-hostdiff-list 1', '@@tools sha256sum sha1sum md5sum cksum', '@@list gnu',
    'f 120 1794760208.1234567890 nginx.conf',
    'f 30 1794760000.0000000000 conf.d/a b.conf',
    'l 0 1794760100.5000000000 sites-enabled/default', '> ../sites-available/default',
    'find: ‘./private’: Permission denied',
    '@@end', '',
].join('\n')
const BUSYBOX_LIST = [
    '@@dari-hostdiff-list 1', '@@tools sha256sum md5sum cksum', '@@deep', '@@list stat',
    'f 121 1794760300 ./nginx.conf',
    'f 30 1794760000 ./conf.d/a b.conf',
    'f 5 1794760000 ./only-b.txt',
    'l 0 0 ./sites-enabled/default', '> ../sites-available/other',
    '@@end',
].join('\n')

function listing (entries: Record<string, [number, number] | string>, tools = ['sha256sum', 'md5sum', 'cksum']): TreeListing {
    const out = ['@@dari-hostdiff-list 1', `@@tools ${tools.join(' ')}`, '@@list gnu']
    for (const [p, v] of Object.entries(entries)) {
        out.push(typeof v === 'string' ? `l 0 0 ${p}\n> ${v}` : `f ${v[0]} ${v[1]} ${p}`)
    }
    return parseListing([...out, '@@end'].join('\n'))
}

describe('host diff: listings', () => {
    it('GNU find -printf: files, links with targets, errors, fractional times', () => {
        const r = parseListing(GNU_LIST)
        assert.equal(r.status, 'ok')
        assert.equal(r.method, 'gnu')
        assert.deepEqual(r.tools, ['sha256sum', 'sha1sum', 'md5sum', 'cksum'])
        assert.deepEqual([...r.entries.keys()], ['nginx.conf', 'conf.d/a b.conf', 'sites-enabled/default'])
        assert.deepEqual(r.entries.get('nginx.conf'), { type: 'file', size: 120, mtime: 1794760208 })
        assert.deepEqual(r.entries.get('sites-enabled/default'), { type: 'link', size: 0, mtime: 1794760100, target: '../sites-available/default' })
        assert.equal(r.errorCount, 1)
        assert.match(r.errors[0], /Permission denied/)
        assert.equal(r.deep, false)
        assert.equal(r.truncated, false)
    })

    it('BusyBox find -exec stat: "./" prefix stripped, depth limit flagged, tools in best-first order', () => {
        const r = parseListing(BUSYBOX_LIST)
        assert.equal(r.method, 'stat')
        assert.equal(r.deep, true)
        assert.deepEqual(r.tools, ['sha256sum', 'md5sum', 'cksum'])
        assert.deepEqual([...r.entries.keys()].sort(), ['conf.d/a b.conf', 'nginx.conf', 'only-b.txt', 'sites-enabled/default'])
        assert.equal(r.entries.get('sites-enabled/default')?.target, '../sites-available/other')
    })

    it('missing folder, a file instead of a folder, no access; no output at all throws', () => {
        assert.equal(parseListing('@@dari-hostdiff-list 1\n@@nodir\n@@end\n').status, 'missing')
        assert.equal(parseListing('@@dari-hostdiff-list 1\n@@notdir\n@@end\n').status, 'notFolder')
        assert.equal(parseListing('@@dari-hostdiff-list 1\n@@noaccess\n@@end\n').status, 'noAccess')
        assert.throws(() => parseListing('sh: not found'))
        assert.throws(() => parseListing('@@dari-hostdiff-list 1\n@@list gnu\nf 1 1 a'), 'cut off before @@end')
    })

    it('stops at maxFiles and says so; the target line of a dropped link is not an error', () => {
        const r = parseListing(['@@dari-hostdiff-list 1', '@@list gnu', 'f 1 1 a', 'f 1 1 b', 'l 0 0 c', '> x', '@@end'].join('\n'), 2)
        assert.equal(r.truncated, true)
        assert.deepEqual([...r.entries.keys()], ['a', 'b'])
        assert.equal(r.errorCount, 0)
    })

    it('script: quoted root, prune list with the newline guard, GNU and BusyBox branches, bounded output', () => {
        const s = listScript('/etc/it\'s here', { maxDepth: 3, maxFiles: 100, exclude: ['.git', '*.log'] })
        assert.ok(s.includes(`R='/etc/it'\\''s here'`))
        assert.ok(s.includes(`\\( -name '.git' -o -name '*.log' -o -name "*$NL*" \\) -prune -o`))
        assert.ok(s.includes('-maxdepth 3'))
        assert.ok(s.includes('-printf \'f %s %T@ %P\\n\''))
        assert.ok(s.includes('-exec stat -c \'f %s %Y %n\' {} +'))
        assert.ok(s.includes('head -n 202'))
        assert.ok(!/\b(apt|apk|yum|install)\b/.test(s))
    })
})

describe('host diff: hashes', () => {
    it('parses sha256sum / md5sum / cksum from stdin, sizes, missing, folders, unreadable', () => {
        const out = [
            '@@dari-hostdiff-hash 1', '@@tools sha256sum md5sum cksum',
            '@@f nginx.conf', '@@size 0', `@@h sha256sum ${SHA_EMPTY}  -`, '@@h md5sum D41D8CD98F00B204E9800998ECF8427E  -', '@@h cksum 4294967295 0',
            '@@f gone.conf', '@@missing',
            '@@f conf.d', '@@dir',
            '@@f shadow', '@@unreadable',
            '@@f racy', '@@size 3', '@@herr sha256sum',
            '@@end',
        ].join('\n')
        const r = parseHashes(out)
        assert.deepEqual(r.tools, ['sha256sum', 'md5sum', 'cksum'])
        assert.deepEqual(r.files.get('nginx.conf'), {
            state: 'ok', size: 0, values: { sha256sum: SHA_EMPTY, md5sum: 'd41d8cd98f00b204e9800998ecf8427e', cksum: '4294967295 0' },
        })
        assert.equal(r.files.get('gone.conf')?.state, 'missing')
        assert.equal(r.files.get('conf.d')?.state, 'folder')
        assert.equal(r.files.get('shadow')?.state, 'unreadable')
        assert.equal(r.files.get('racy')?.state, 'unreadable')
        assert.equal(parseHashes('@@dari-hostdiff-hash 1\n@@nodir\n@@end').noRoot, true)
        assert.throws(() => parseHashes('nothing'))
    })

    it('script: paths in a quoted here-document with a delimiter no path can be, tools only those asked for', () => {
        const s = hashScript('/srv/app', ['a b.txt', '$(reboot)', '@@DARI_PATHS_x'], ['md5sum'])
        const eof = /<<'(@@DARI_PATHS_[a-z0-9]+)'/.exec(s)![1]
        assert.ok(s.includes(`\n$(reboot)\n`))
        assert.equal(s.split('\n').filter(l => l === eof).length, 1)
        assert.ok(s.includes('for t in md5sum;'))
        assert.ok(s.includes('"$t" < "$f"'))
    })

    it('picks the best tool all sides have', () => {
        assert.equal(pickTool(['sha256sum', 'md5sum', 'cksum'], ['md5sum', 'cksum']), 'md5sum')
        assert.equal(pickTool(['sha256sum'], ['cksum']), undefined)
        assert.equal(shortHash(`sha256sum:${SHA_EMPTY}`), 'sha256 e3b0c44298fc')
        assert.equal(shortHash('cksum:4294967295 0'), 'cksum 4294967295')
    })
})

describe('host diff: two folders', () => {
    it('only on A / only on B, size and type and link changes; same size+time is identical without hashing', () => {
        const a = listing({ 'same.conf': [10, 100], 'touched.conf': [10, 100], 'bigger.conf': [10, 100], onlyA: [1, 1], link: '../x', link2: '../y', kind: [1, 1] })
        const b = listing({ 'same.conf': [10, 100], 'touched.conf': [10, 200], 'bigger.conf': [11, 100], onlyB: [1, 1], link: '../x', link2: '../z', kind: '../k' }, ['md5sum', 'cksum'])
        const plan = planFolderDiff(a, b)
        assert.equal(plan.diff.tool, 'md5sum')
        assert.deepEqual(plan.toHash, ['touched.conf'])
        assert.deepEqual(plan.diff.onlyA.map(e => e.path), ['onlyA'])
        assert.deepEqual(plan.diff.onlyB.map(e => e.path), ['onlyB'])
        assert.deepEqual(plan.diff.changed.map(e => `${e.path}:${e.reason}`), ['bigger.conf:size', 'kind:type', 'link2:link'])
        assert.equal(plan.diff.identical, 2)
        assert.equal(plan.diff.identicalBySizeTime, 1)
        assert.deepEqual(planFolderDiff(a, b, { verifyAll: true }).toHash, ['same.conf', 'touched.conf'])
    })

    it('hashes decide the rest: equal → identical, different → content, unreadable / vanished → unknown', () => {
        const a = listing({ x: [5, 1], y: [5, 1], z: [5, 1], w: [5, 1] })
        const b = listing({ x: [5, 2], y: [5, 2], z: [5, 2], w: [5, 2] })
        const plan = planFolderDiff(a, b)
        assert.deepEqual(plan.toHash, ['w', 'x', 'y', 'z'])
        const hashes = (vals: Record<string, string>): string => ['@@dari-hostdiff-hash 1', '@@tools sha256sum',
            ...Object.entries(vals).flatMap(([p, v]) => [`@@f ${p}`, v.startsWith('@@') ? v : `@@h sha256sum ${v}  -`]), '@@end'].join('\n')
        const ha = parseHashes(hashes({ x: 'a'.repeat(64), y: 'b'.repeat(64), z: 'c'.repeat(64), w: 'd'.repeat(64) }))
        const hb = parseHashes(hashes({ x: 'a'.repeat(64), y: 'f'.repeat(64), z: '@@unreadable', w: '@@missing' }))
        const d = finishFolderDiff(plan, a, b, ha, hb)
        assert.equal(d.hashed, 2)
        assert.equal(d.identical, 1)
        assert.deepEqual(d.changed.map(e => `${e.path}:${e.reason}`), ['y:content'])
        assert.deepEqual(d.unknown.map(e => `${e.path}:${e.why}`), ['w:missing', 'z:unreadable'])
    })

    it('no hash tool in common: same-size files with other times stay undecided', () => {
        const plan = planFolderDiff(listing({ x: [5, 1] }, ['sha256sum']), listing({ x: [5, 2] }, ['cksum']))
        assert.deepEqual(plan.toHash, [])
        assert.deepEqual(plan.diff.unknown.map(e => `${e.path}:${e.why}`), ['x:noTool'])
    })
})

describe('host diff: many hosts', () => {
    const ok = (values: Record<string, string>, size = 10) => ({ state: 'ok' as const, size, values })
    it('groups by the best common tool, largest group first; missing, unreadable, errors apart', () => {
        const r = groupByHash([
            { host: 'web1', hash: ok({ sha256sum: 'aa', md5sum: 'm1', cksum: '1 10' }) },
            { host: 'web2', hash: ok({ sha256sum: 'bb', md5sum: 'm2', cksum: '2 10' }) },
            { host: 'web3', hash: ok({ md5sum: 'm2', cksum: '2 10' }) },
            { host: 'web4', hash: ok({ sha256sum: 'bb', md5sum: 'm2', cksum: '2 10' }) },
            { host: 'web5', hash: { state: 'missing', values: {} } },
            { host: 'web6', hash: { state: 'unreadable', values: {} } },
            { host: 'web7', error: 'connection refused' },
        ])
        assert.equal(r.tool, 'md5sum')
        assert.deepEqual(r.groups.map(g => [g.hash, g.hosts]), [['md5sum:m2', ['web2', 'web3', 'web4']], ['md5sum:m1', ['web1']]])
        assert.deepEqual(r.missing, ['web5'])
        assert.deepEqual(r.problems, [{ host: 'web6', message: 'cannot be read' }, { host: 'web7', message: 'connection refused' }])
    })

    it('no tool everyone has: the most common one, the others are problems', () => {
        const r = groupByHash([
            { host: 'a', hash: ok({ sha256sum: 'x' }) },
            { host: 'b', hash: ok({ sha256sum: 'x' }) },
            { host: 'c', hash: ok({ cksum: '1 1' }) },
        ])
        assert.equal(r.tool, 'sha256sum')
        assert.deepEqual(r.groups.map(g => g.hosts), [['a', 'b']])
        assert.deepEqual(r.problems, [{ host: 'c', message: 'no hash tool in common' }])
    })
})

// The scripts themselves with a local POSIX shell and GNU tools (Linux, macOS with GNU find, Git Bash)
const sh = spawnSync('sh', ['-c', 'find . -maxdepth 0 -printf "" && command -v sha256sum'], { encoding: 'utf8' })
describe('host diff: scripts in a real shell', { skip: sh.status !== 0 ? 'no sh with GNU find' : false }, () => {
    const run = (script: string): string => {
        const r = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8' })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout
    }
    // MSYS / Git Bash wants /c/… paths
    const posix = (p: string): string => process.platform === 'win32' ? p.replace(/^([A-Za-z]):\\/, (_m, d: string) => `/${d.toLowerCase()}/`).replace(/\\/g, '/') : p

    it('lists, excludes, limits depth and hashes two folders', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-hostdiff-'))
        try {
            const put = (rel: string, text: string, mtime = 1700000000): void => {
                const f = path.join(tmp, ...rel.split('/'))
                fs.mkdirSync(path.dirname(f), { recursive: true })
                fs.writeFileSync(f, text)
                fs.utimesSync(f, mtime, mtime)
            }
            put('a/nginx.conf', 'worker_processes 2;\n')
            put('b/nginx.conf', 'worker_processes 4;\n', 1700000500)
            put('a/conf.d/x y.conf', 'same\n')
            put('b/conf.d/x y.conf', 'same\n', 1700000900)
            put('a/mime.types', 'types\n')
            put('b/mime.types', 'types\n')
            put('a/only-a', '1')
            put('b/only-b', '22')
            put('a/.git/HEAD', 'ref')
            put('a/d1/d2/d3/deep.txt', 'deep')
            const la = parseListing(run(listScript(posix(path.join(tmp, 'a')), { maxDepth: 3 })))
            const lb = parseListing(run(listScript(posix(path.join(tmp, 'b')), { maxDepth: 3 })))
            assert.equal(la.method, 'gnu')
            assert.ok(la.tools.includes('sha256sum'))
            assert.deepEqual([...la.entries.keys()].sort(), ['conf.d/x y.conf', 'mime.types', 'nginx.conf', 'only-a'])
            assert.equal(la.deep, true, 'd1/d2/d3 is at the depth limit')
            assert.equal(lb.deep, false)
            const plan = planFolderDiff(la, lb)
            assert.deepEqual(plan.toHash, ['conf.d/x y.conf', 'nginx.conf'])
            const ha = parseHashes(run(hashScript(posix(path.join(tmp, 'a')), plan.toHash, [plan.diff.tool!])))
            const hb = parseHashes(run(hashScript(posix(path.join(tmp, 'b')), plan.toHash, [plan.diff.tool!])))
            const d = finishFolderDiff(plan, la, lb, ha, hb)
            assert.deepEqual(d.changed.map(e => `${e.path}:${e.reason}`), ['nginx.conf:content'])
            assert.deepEqual(d.onlyA.map(e => e.path), ['only-a'])
            assert.deepEqual(d.onlyB.map(e => e.path), ['only-b'])
            assert.equal(d.identical, 2)
            assert.equal(d.identicalBySizeTime, 1)
            const one = parseHashes(run(hashScript(posix(path.join(tmp, 'a')), ['mime.types', 'nope'])))
            assert.equal(one.files.get('mime.types')?.size, 6)
            assert.match(one.files.get('mime.types')?.values.sha256sum ?? '', /^[0-9a-f]{64}$/)
            assert.match(one.files.get('mime.types')?.values.cksum ?? '', /^\d+ 6$/)
            assert.equal(one.files.get('nope')?.state, 'missing')
            assert.equal(parseListing(run(listScript(posix(path.join(tmp, 'zzz'))))).status, 'missing')
            assert.equal(parseListing(run(listScript(posix(path.join(tmp, 'a', 'mime.types'))))).status, 'notFolder')
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true })
        }
    })
})
