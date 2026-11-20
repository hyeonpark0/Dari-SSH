import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { BLOCK, encodeHeader, endOfArchive, padding, paxRecord, parsePax, readNumber, TarHeader, TarReader, TarSink } from '../../src/sftp/tarFormat'
import { countEntries, isNetworkLinkTarget, linkStaysInside, LocalExtractor, packFolder, safeEntryParts, newPackStats, UnsafeArchiveError, isDiskFull } from '../../src/sftp/tarLocal'
import { classifyFailure, downloadCommand, parseTarProbe, splitRemoteFolder, stderrSummary, uploadCommand } from '../../src/sftp/tarTransfer'

let tmp: string

before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-tar-'))
})

after(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
})

async function collect (gen: AsyncIterable<Buffer>): Promise<Buffer> {
    const parts: Buffer[] = []
    for await (const b of gen) {
        parts.push(b)
    }
    return Buffer.concat(parts)
}

interface Read {
    header: TarHeader
    data: Buffer
}

/** Reads an archive in odd chunk sizes (block boundaries fall inside chunks) */
async function readArchive (archive: Buffer, chunk = 333): Promise<Read[]> {
    const out: Read[] = []
    let parts: Buffer[] = []
    const sink: TarSink = {
        entry: h => {
            out.push({ header: h, data: Buffer.alloc(0) })
            parts = []
        },
        data: d => {
            parts.push(Buffer.from(d))
        },
        endEntry: () => {
            out[out.length - 1].data = Buffer.concat(parts)
        },
    }
    const reader = new TarReader(sink)
    for (let i = 0; i < archive.length; i += chunk) {
        await reader.push(archive.subarray(i, i + chunk))
    }
    await reader.end()
    return out
}

async function extract (archive: Buffer, dest: string, opts: { root?: string, exclude?: string[], chunk?: number } = {}): Promise<LocalExtractor> {
    fs.mkdirSync(dest, { recursive: true })
    const ex = new LocalExtractor({ dest, root: opts.root, exclude: opts.exclude })
    const reader = new TarReader(ex)
    const chunk = opts.chunk ?? 1000
    for (let i = 0; i < archive.length; i += chunk) {
        await reader.push(archive.subarray(i, i + chunk))
    }
    await reader.end()
    await ex.finish()
    return ex
}

function entry (p: string, type: TarHeader['type'], extra: Partial<TarHeader> = {}): TarHeader {
    return { path: p, type, mode: type === 'directory' ? 0o755 : 0o644, size: 0, mtime: 1700000000, linkname: '', ...extra }
}

function file (p: string, content: string, mode = 0o644): Buffer {
    const data = Buffer.from(content)
    return Buffer.concat([encodeHeader(entry(p, 'file', { size: data.length, mode })), data, padding(data.length)])
}

/** A header with another type flag (FIFO, device …), checksum fixed */
function withFlag (block: Buffer, flag: string): Buffer {
    block.write(flag, 156)
    block.fill(0x20, 148, 156)
    const sum = block.reduce((s, x) => s + x, 0)
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    return block
}

const canSymlink =((): boolean => {
    const p = path.join(os.tmpdir(), `dari-tar-link-${process.pid}`)
    try {
        fs.symlinkSync('x', p, 'file')
        fs.unlinkSync(p)
        return true
    } catch {
        return false
    }
})()

const LONG_DIR = 'd'.repeat(60) + '/' + 'e'.repeat(60)
const LONG_NAME = 'n'.repeat(120) + '.txt'

describe('tar format', () => {
    it('writes PAX records whose length counts itself', () => {
        assert.equal(paxRecord('path', 'a'), '9 path=a\n')
        // the length grows from 2 to 3 digits right at the edge
        const r = paxRecord('path', 'x'.repeat(91))
        assert.equal(Buffer.byteLength(r), Number(r.split(' ')[0]))
        assert.deepEqual([...parsePax(Buffer.from(paxRecord('path', 'ü/' + 'z'.repeat(200)) + paxRecord('linkpath', 'a=b')))], [['path', 'ü/' + 'z'.repeat(200)], ['linkpath', 'a=b']])
    })

    it('writes plain ustar headers for short names and a PAX header for long ones', () => {
        const short = encodeHeader(entry('a/b.txt', 'file', { size: 5 }))
        assert.equal(short.length, BLOCK)
        assert.equal(short.subarray(257, 263).toString(), 'ustar\0')
        const long = encodeHeader(entry(`top/${LONG_DIR}/${LONG_NAME}`, 'file', { size: 5 }))
        assert.equal(long.length, BLOCK * 3) // pax header + its body block + header
        assert.equal(String.fromCharCode(long[156]), 'x')
    })

    it('reads back names, types, modes, times, link targets and data (long names included)', async () => {
        const longLink = '../' + 'l'.repeat(150)
        const archive = Buffer.concat([
            encodeHeader(entry('top/', 'directory', { mode: 0o750 })),
            file('top/run.sh', '#!/bin/sh\necho hi\n', 0o755),
            file(`top/${LONG_DIR}/${LONG_NAME}`, 'long', 0o600),
            encodeHeader(entry('top/link', 'symlink', { mode: 0o777, linkname: 'run.sh' })),
            encodeHeader(entry('top/longlink', 'symlink', { mode: 0o777, linkname: longLink })),
            encodeHeader(entry('top/hard', 'hardlink', { linkname: 'top/run.sh' })),
            file('top/한글 이름.txt', '내용'),
            file('top/empty', ''),
            endOfArchive(),
        ])
        for (const chunk of [1, 7, 511, 512, 513, 100000]) {
            const got = await readArchive(archive, chunk)
            assert.deepEqual(got.map(g => [g.header.path, g.header.type, g.header.mode.toString(8), g.header.mtime, g.header.linkname, g.data.toString()]), [
                ['top/', 'directory', '750', 1700000000, '', ''],
                ['top/run.sh', 'file', '755', 1700000000, '', '#!/bin/sh\necho hi\n'],
                [`top/${LONG_DIR}/${LONG_NAME}`, 'file', '600', 1700000000, '', 'long'],
                ['top/link', 'symlink', '777', 1700000000, 'run.sh', ''],
                ['top/longlink', 'symlink', '777', 1700000000, longLink, ''],
                ['top/hard', 'hardlink', '644', 1700000000, 'top/run.sh', ''],
                ['top/한글 이름.txt', 'file', '644', 1700000000, '', '내용'],
                ['top/empty', 'file', '644', 1700000000, '', ''],
            ])
        }
    })

    it('reads GNU long names (././@LongLink), ustar prefixes and base-256 numbers', async () => {
        const longName = `top/${'g'.repeat(130)}`
        const body = Buffer.from(longName + '\0')
        const gnu = Buffer.alloc(BLOCK)
        gnu.write('././@LongLink', 0)
        gnu.write('0000644\0', 100)
        gnu.write(body.length.toString(8).padStart(11, '0') + '\0', 124)
        gnu.write('00000000000\0', 136)
        gnu.write('L', 156)
        gnu.write('ustar  \0', 257)
        const fix = (b: Buffer): Buffer => {
            b.fill(0x20, 148, 156)
            const sum = b.reduce((s, x) => s + x, 0)
            b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
            return b
        }
        const main = encodeHeader(entry('top/short-placeholder', 'file', { size: 2 }))
        const prefixed = encodeHeader(entry('name.txt', 'file', { size: 1 }))
        prefixed.write('top/sub', 345)
        fix(prefixed)
        const got = await readArchive(Buffer.concat([fix(gnu), body, padding(body.length), main, Buffer.from('hi'), padding(2), prefixed, Buffer.from('x'), padding(1), endOfArchive()]))
        assert.deepEqual(got.map(g => [g.header.path, g.data.toString()]), [[longName, 'hi'], ['top/sub/name.txt', 'x']])

        const big = Buffer.alloc(12)
        big[0] = 0x80
        big.writeUIntBE(9 * 1024 ** 3, 6, 6)
        assert.equal(readNumber(big, 0, 12), 9 * 1024 ** 3)
    })

    it('refuses a PAX size that is negative, fractional or not a number (SEC-39)', async () => {
        const withPaxSize = (value: string): Buffer => {
            // a long name makes encodeHeader write a PAX header; its body is replaced by one size record
            const blocks = encodeHeader(entry(`top/${LONG_DIR}/${LONG_NAME}`, 'file', { size: 2 }))
            const pax = Buffer.from(blocks.subarray(0, BLOCK))
            const body = Buffer.from(paxRecord('size', value))
            pax.write(body.length.toString(8).padStart(11, '0') + '\0', 124)
            pax.fill(0x20, 148, 156)
            pax.write(pax.reduce((s, x) => s + x, 0).toString(8).padStart(6, '0') + '\0 ', 148)
            return Buffer.concat([pax, body, padding(body.length), blocks.subarray(BLOCK * 2), Buffer.from('hi'), padding(2), endOfArchive()])
        }
        for (const bad of ['-512', '1.5', 'abc', '', '1e3']) {
            await assert.rejects(readArchive(withPaxSize(bad)), /bad size/, bad)
        }
        const ok = await readArchive(withPaxSize('2'))
        assert.equal(ok[0].data.toString(), 'hi')
    })

    it('refuses a truncated archive, a damaged header and something that is no tar at all', async () => {
        const archive = Buffer.concat([file('top/a', 'x'.repeat(2000)), endOfArchive()])
        await assert.rejects(readArchive(archive.subarray(0, 1200)), /ended early/)
        await assert.rejects(readArchive(Buffer.alloc(0)), /empty/)
        const damaged = Buffer.from(archive)
        damaged[10] ^= 1
        await assert.rejects(readArchive(damaged), /not a tar archive/)
        await assert.rejects(readArchive(Buffer.from('<html>error page</html>'.padEnd(1024, ' '))), /not a tar archive/)
    })
})

describe('archive paths', () => {
    it('accepts relative paths and refuses traversal', () => {
        assert.deepEqual(safeEntryParts('./top/a/b.txt', 'linux'), ['top', 'a', 'b.txt'])
        assert.deepEqual(safeEntryParts('top/dir/', 'linux'), ['top', 'dir'])
        for (const bad of ['/etc/passwd', '../evil', 'top/../../evil', 'top/..', 'C:\\Windows\\x', 'c:/x', 'top\\..\\..\\x', '\\\\server\\share', 'a\0b', '', './']) {
            assert.throws(() => safeEntryParts(bad, 'linux'), UnsafeArchiveError, bad)
        }
        assert.throws(() => safeEntryParts('top/file.txt:stream', 'win32'), UnsafeArchiveError)
        assert.deepEqual(safeEntryParts('top/a:b', 'linux'), ['top', 'a:b'])
    })

    it('extraction stops at entries outside the folder, through symlinks or hard links outside', async () => {
        const cases: [string, Buffer][] = [
            ['dot-dot', Buffer.concat([encodeHeader(entry('top/', 'directory')), file('top/../../evil.txt', 'x'), endOfArchive()])],
            ['absolute', Buffer.concat([file('/tmp/evil.txt', 'x'), endOfArchive()])],
            ['other top folder', Buffer.concat([file('other/evil.txt', 'x'), endOfArchive()])],
            ['hard link outside', Buffer.concat([encodeHeader(entry('top/h', 'hardlink', { linkname: '../outside.txt' })), endOfArchive()])],
        ]
        for (const [name, archive] of cases) {
            const dest = path.join(tmp, `trav-${name.replace(/ /g, '-')}`)
            await assert.rejects(extract(archive, dest, { root: 'top' }), UnsafeArchiveError, name)
            assert.ok(!fs.existsSync(path.join(tmp, 'evil.txt')))
        }

        // a symlink followed by a file "inside" it: links are created last, so the file can't go through
        // it, and a link pointing outside the folder is not created at all (SEC-37)
        const dest = path.join(tmp, 'trav-link')
        const viaLink = Buffer.concat([
            encodeHeader(entry('top/', 'directory')),
            encodeHeader(entry('top/esc', 'symlink', { linkname: tmp })),
            file('top/esc/evil.txt', 'x'),
            endOfArchive(),
        ])
        const ex = await extract(viaLink, dest, { root: 'top' })
        assert.deepEqual(ex.result.linksOutside, [`top/esc → ${tmp}`])
        assert.ok(fs.existsSync(path.join(dest, 'top', 'esc', 'evil.txt')))
        assert.ok(!fs.existsSync(path.join(tmp, 'evil.txt')))
    })

    it('creates only links that point inside the downloaded folder (SEC-37)', () => {
        const root = '/dl/top'
        assert.equal(linkStaysInside('/dl/top/a/link', '../b.txt', root, 'linux'), true)
        assert.equal(linkStaysInside('/dl/top/link', '.', root, 'linux'), true)
        for (const target of ['/etc/hostname', '../other', '../../x', '../top2/x', '']) {
            assert.equal(linkStaysInside('/dl/top/link', target, root, 'linux'), false, target)
        }
        const win = 'C:\\dl\\top'
        assert.equal(linkStaysInside('C:\\dl\\top\\a\\link', '..\\b.txt', win, 'win32'), true)
        for (const target of ['C:\\Users\\me\\.ssh', 'C:foo', '\\Windows', '/etc/hostname', '\\\\srv\\share', '..\\..\\x']) {
            assert.equal(linkStaysInside('C:\\dl\\top\\link', target, win, 'win32'), false, target)
        }
    })

    it('refuses a hard link whose source goes through a symlinked folder (SEC-37)', async () => {
        const outside = path.join(tmp, 'hl-outside')
        fs.mkdirSync(outside, { recursive: true })
        fs.writeFileSync(path.join(outside, 'id_ed25519'), 'secret')
        const dest = path.join(tmp, 'hl-dest')
        fs.mkdirSync(path.join(dest, 'top'), { recursive: true })
        // left behind by an earlier archive or made by someone else; a junction works without admin rights
        fs.symlinkSync(outside, path.join(dest, 'top', 'd'), 'junction')
        const archive = Buffer.concat([
            encodeHeader(entry('top/', 'directory')),
            encodeHeader(entry('top/copy', 'hardlink', { linkname: 'top/d/id_ed25519' })),
            endOfArchive(),
        ])
        await assert.rejects(extract(archive, dest, { root: 'top' }), /hard link through a symlink/)
        assert.ok(!fs.existsSync(path.join(dest, 'top', 'copy')))
    })

    it('extraction refuses to write through a symlink or junction already in the destination', async () => {
        const dest = path.join(tmp, 'pre-link')
        const outside = path.join(tmp, 'pre-outside')
        fs.mkdirSync(path.join(dest, 'top'), { recursive: true })
        fs.mkdirSync(outside, { recursive: true })
        fs.symlinkSync(outside, path.join(dest, 'top', 'sub'), 'junction')
        const archive = Buffer.concat([encodeHeader(entry('top/', 'directory')), file('top/sub/evil.txt', 'x'), endOfArchive()])
        await assert.rejects(extract(archive, dest, { root: 'top' }), /through a symlink/)
        assert.deepEqual(fs.readdirSync(outside), [])
    })
})

describe('local folders ↔ archives', () => {
    it('packs a folder and extracts it again (nested, long names, modes, times, exclusions)', async () => {
        const src = path.join(tmp, 'src', 'proj')
        const longDir = path.join(src, ...LONG_DIR.split('/'))
        fs.mkdirSync(longDir, { recursive: true })
        fs.mkdirSync(path.join(src, 'node_modules', 'lib'), { recursive: true })
        fs.mkdirSync(path.join(src, 'empty'))
        fs.writeFileSync(path.join(src, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
        fs.writeFileSync(path.join(src, 'secret.key'), 'k', { mode: 0o600 })
        fs.writeFileSync(path.join(longDir, LONG_NAME), 'deep')
        fs.writeFileSync(path.join(src, 'node_modules', 'lib', 'index.js'), 'x')
        fs.writeFileSync(path.join(src, 'big.bin'), Buffer.alloc(3 * 1024 * 1024 + 17, 7))
        fs.utimesSync(path.join(src, 'run.sh'), 1600000000, 1600000000)

        const stats = newPackStats()
        const archive = await collect(packFolder(src, { exclude: ['node_modules'], stats }))
        assert.deepEqual([stats.files, stats.directories, stats.skipped], [4, 4, []])
        const names = (await readArchive(archive)).map(r => r.header.path)
        assert.ok(names.includes(`proj/${LONG_DIR}/${LONG_NAME}`))
        assert.ok(!names.some(n => n.includes('node_modules')))

        const dest = path.join(tmp, 'dest')
        const ex = await extract(archive, dest, { root: 'proj', chunk: 4096 })
        assert.deepEqual([ex.result.files, ex.result.directories], [4, 4])
        const out = path.join(dest, 'proj')
        assert.equal(fs.readFileSync(path.join(out, ...LONG_DIR.split('/'), LONG_NAME), 'utf8'), 'deep')
        assert.ok(fs.readFileSync(path.join(out, 'big.bin')).equals(fs.readFileSync(path.join(src, 'big.bin'))))
        assert.ok(fs.statSync(path.join(out, 'empty')).isDirectory())
        assert.equal(Math.floor(fs.statSync(path.join(out, 'run.sh')).mtimeMs / 1000), 1600000000)
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(path.join(out, 'run.sh')).mode & 0o777, 0o755)
            assert.equal(fs.statSync(path.join(out, 'secret.key')).mode & 0o777, 0o600)
        } else {
            // Windows has no permission bits: what goes to the server is 644 / 755
            const modes = new Map((await readArchive(archive)).map(r => [r.header.path, r.header.mode]))
            assert.equal(modes.get('proj/run.sh'), 0o644)
            assert.equal(modes.get('proj/empty/'), 0o755)
        }

        // extracting again over it replaces files; exclusions also apply when extracting
        const again = await extract(archive, dest, { root: 'proj', exclude: ['*.bin'] })
        assert.equal(again.result.files, 3)
    })

    it('stores symlinks as links (junctions on Windows) and recreates them when allowed', async () => {
        const src = path.join(tmp, 'links', 'proj')
        fs.mkdirSync(path.join(src, 'real'), { recursive: true })
        fs.writeFileSync(path.join(src, 'real', 'f.txt'), 'f')
        if (canSymlink) {
            fs.symlinkSync('real/f.txt', path.join(src, 'to-file'), 'file')
        }
        fs.symlinkSync(path.join(src, 'real'), path.join(src, 'to-dir'), 'junction')
        const archive = await collect(packFolder(src))
        const links = (await readArchive(archive)).filter(r => r.header.type === 'symlink')
        assert.ok(links.some(l => l.header.path === 'proj/to-dir' && l.header.linkname.endsWith('/real')), JSON.stringify(links.map(l => l.header)))
        if (canSymlink) {
            assert.ok(links.some(l => l.header.path === 'proj/to-file' && l.header.linkname === 'real/f.txt'))
        }

        const rel = Buffer.concat([encodeHeader(entry('top/', 'directory')), file('top/a.txt', 'A'), encodeHeader(entry('top/link', 'symlink', { linkname: 'a.txt' })), endOfArchive()])
        const ex = await extract(rel, path.join(tmp, 'links-out'), { root: 'top' })
        if (canSymlink) {
            assert.equal(fs.readlinkSync(path.join(tmp, 'links-out', 'top', 'link')).replace(/\\/g, '/'), 'a.txt')
            assert.equal(ex.result.symlinks, 1)
        } else {
            assert.deepEqual(ex.result.linksNotCreated, ['top/link'])
        }
    })

    it('never creates a link to a network share on Windows (SEC-19)', async () => {
        assert.equal(isNetworkLinkTarget('\\\\attacker.example\\share\\x', 'win32'), true)
        assert.equal(isNetworkLinkTarget('//attacker.example/share/x', 'win32'), true)
        assert.equal(isNetworkLinkTarget('\\\\?\\UNC\\attacker.example\\share', 'win32'), true)
        assert.equal(isNetworkLinkTarget('..\\real\\f.txt', 'win32'), false)
        assert.equal(isNetworkLinkTarget('C:\\Users', 'win32'), false)
        assert.equal(isNetworkLinkTarget('//srv/x', 'linux'), false)

        const dest = path.join(tmp, 'links-unc')
        fs.mkdirSync(dest, { recursive: true })
        const ex = new LocalExtractor({ dest, root: 'top', platform: 'win32' })
        const reader = new TarReader(ex)
        await reader.push(Buffer.concat([
            encodeHeader(entry('top/', 'directory')),
            encodeHeader(entry('top/smb', 'symlink', { linkname: '\\\\attacker.example\\share\\x' })),
            encodeHeader(entry('top/smb2', 'symlink', { linkname: '//attacker.example/share/x' })),
            endOfArchive(),
        ]))
        await reader.end()
        const result = await ex.finish()
        assert.deepEqual(result.linksOutside, ['top/smb → \\\\attacker.example\\share\\x', 'top/smb2 → //attacker.example/share/x'])
        assert.deepEqual(result.linksNotCreated, [])
        assert.equal(result.symlinks, 0)
        assert.ok(!fs.existsSync(path.join(dest, 'top', 'smb')) && !fs.existsSync(path.join(dest, 'top', 'smb2')))
    })

    it('copies hard-linked files and skips devices', async () => {
        const archive = Buffer.concat([
            encodeHeader(entry('top/', 'directory')),
            file('top/a.txt', 'A'),
            encodeHeader(entry('top/b.txt', 'hardlink', { linkname: 'top/a.txt' })),
            withFlag(encodeHeader(entry('top/fifo', 'file')), '6'),
            endOfArchive(),
        ])
        const ex = await extract(archive, path.join(tmp, 'hard'), { root: 'top' })
        assert.equal(fs.readFileSync(path.join(tmp, 'hard', 'top', 'b.txt'), 'utf8'), 'A')
        assert.deepEqual(ex.result.skipped, ['top/fifo'])
    })

    it('counts entries up to a limit', async () => {
        const dir = path.join(tmp, 'count')
        fs.mkdirSync(path.join(dir, 'a', 'node_modules'), { recursive: true })
        for (let i = 0; i < 30; i++) {
            fs.writeFileSync(path.join(dir, 'a', `f${i}`), '')
            fs.writeFileSync(path.join(dir, 'a', 'node_modules', `m${i}`), '')
        }
        assert.equal(await countEntries(dir, 1000), 62)
        assert.equal(await countEntries(dir, 1000, ['node_modules']), 31)
        assert.equal(await countEntries(dir, 10), 10)
    })

    it('reads archives made by the system tar and the system tar reads ours', async t => {
        if (spawnSync('tar', ['--version']).status !== 0) {
            t.skip('no tar on this PC')
            return
        }
        const work = path.join(tmp, 'systar')
        const src = path.join(work, 'proj', ...LONG_DIR.split('/'))
        fs.mkdirSync(src, { recursive: true })
        fs.writeFileSync(path.join(src, LONG_NAME), 'from system tar')
        const made = spawnSync('tar', ['-cf', '-', 'proj'], { cwd: work, maxBuffer: 1 << 26 })
        assert.equal(made.status, 0, made.stderr?.toString())
        const got = await readArchive(made.stdout)
        assert.ok(got.some(g => g.header.path === `proj/${LONG_DIR}/${LONG_NAME}` && g.data.toString() === 'from system tar'), got.map(g => g.header.path).join(', '))

        const ours = await collect(packFolder(path.join(work, 'proj')))
        const listed = spawnSync('tar', ['-tvf', '-'], { input: ours })
        assert.equal(listed.status, 0, listed.stderr?.toString())
        assert.match(listed.stdout.toString(), new RegExp(`proj/${LONG_DIR}/${LONG_NAME}`))
    })
})

describe('archive transfer commands', () => {
    it('builds quoted tar commands', () => {
        assert.equal(downloadCommand('/srv/my app/', { gzip: true }), `tar -C '/srv' -czf - -- 'my app'`)
        assert.equal(downloadCommand("/home/o'neil/x", { gzip: false, exclude: ['node_modules', '*.log'] }),
            `tar -C '/home/o'\\''neil' -cf - --exclude='node_modules' --exclude='*.log' -- 'x'`)
        assert.equal(downloadCommand('/-rf', { gzip: true }), `tar -C '/' -czf - -- '-rf'`)
        assert.throws(() => splitRemoteFolder('/'))
        assert.throws(() => splitRemoteFolder('relative/x'))
        assert.equal(uploadCommand('/srv/a b', { gzip: true }), `mkdir -p -- '/srv/a b' && tar -C '/srv/a b' -xpzf -`)
        assert.equal(uploadCommand('/srv', { gzip: false }), `mkdir -p -- '/srv' && tar -C '/srv' -xpf -`)
    })

    it('reads the probe output of GNU, BusyBox and bsdtar servers', () => {
        assert.deepEqual(parseTarProbe('@@dari-tar\ntar=1\ngzip=1\ntar (GNU tar) 1.34\nUsage: tar [OPTION...]\n'), { tar: true, gzip: true, flavor: 'gnu' })
        assert.deepEqual(parseTarProbe('@@dari-tar\ntar=1\ngzip=1\ntar: unrecognized option \'--version\'\nBusyBox v1.36.1 multi-call binary.\n'), { tar: true, gzip: true, flavor: 'busybox' })
        assert.deepEqual(parseTarProbe('@@dari-tar\ntar=1\nbsdtar 3.5.3 - libarchive 3.5.3\n'), { tar: true, gzip: false, flavor: 'bsd' })
        assert.deepEqual(parseTarProbe('@@dari-tar\nsh: tar: not found\n'), { tar: false, gzip: false, flavor: 'unknown' })
    })

    it('tells disk full, missing tar and permission problems apart', () => {
        assert.equal(classifyFailure(2, 'tar: proj/a: Cannot write: No space left on device\ntar: Exiting with failure status due to previous errors\n'), 'remoteDiskFull')
        assert.equal(classifyFailure(1, 'tar: write error: No space left on device'), 'remoteDiskFull')
        // GNU tar 1.34 on a full tmpfs (scenario 31)
        assert.equal(classifyFailure(2, 'tar: big/random.bin: Wrote only 5120 of 10240 bytes\ntar: Exiting with failure status due to previous errors\n'), 'remoteDiskFull')
        assert.equal(classifyFailure(127, 'sh: tar: not found'), 'missing')
        assert.equal(classifyFailure(2, "tar: proj: Cannot mkdir: Permission denied"), 'permission')
        assert.equal(classifyFailure(2, 'gzip: stdin: unexpected end of file'), 'other')
        assert.equal(stderrSummary('tar: a: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n'), 'tar: a: Cannot open: Permission denied')
        assert.ok(isDiskFull(Object.assign(new Error('x'), { code: 'ENOSPC' })))
        assert.ok(!isDiskFull(new Error('x')))
    })
})
