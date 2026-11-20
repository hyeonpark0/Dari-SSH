/**
 * Local side of archive transfers: packs a local folder into tar blocks and extracts a tar stream
 * into a local folder — safely: entries with absolute paths, ".." or a path through a symlink are
 * refused (path traversal), symlinks are created last so nothing is ever written through one.
 * No `vscode` import (unit tested).
 */
import * as fs from 'fs'
import * as path from 'path'
import { isIgnored } from '../sync/syncMap'
import { encodeHeader, endOfArchive, padding, TarHeader, TarSink } from './tarFormat'

/** Files up to this size are read / written in one call (faster for many small files) */
const SMALL_FILE = 1024 * 1024
/** Small files written at the same time when extracting */
const WRITERS = 16

export class UnsafeArchiveError extends Error {
    constructor (readonly entry: string, reason: string) {
        super(`${reason}: ${entry}`)
        this.name = 'UnsafeArchiveError'
    }
}

/** The local disk ran out of space (ENOSPC / EDQUOT) */
export function isDiskFull (e: unknown): boolean {
    const code = (e as { code?: unknown })?.code
    return code === 'ENOSPC' || code === 'EDQUOT'
}

/**
 * SEC-19: a symlink target on a network share (\\server\share, //server/share). On Windows such a
 * link connects there, and sends the user's NTLM hash, as soon as it is looked at.
 */
export function isNetworkLinkTarget (linkname: string, platform: NodeJS.Platform = process.platform): boolean {
    return platform === 'win32' && /^[\\/]{2}/.test(linkname)
}

/**
 * SEC-37: true when a symlink at `linkPath` with target `linkname` (as it will be written on this
 * PC) points into `root`, the downloaded folder. Links that point elsewhere — absolute targets,
 * network shares, `../..` out of the folder — are not created: a later write or sync through them
 * would land outside, and an archive from the server decides where they point.
 */
export function linkStaysInside (linkPath: string, linkname: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
    const api = platform === 'win32' ? path.win32 : path.posix
    if (!linkname || isNetworkLinkTarget(linkname, platform) || api.isAbsolute(linkname) || (platform === 'win32' && /^([a-zA-Z]:|[\\/])/.test(linkname))) {
        return false
    }
    const rel = api.relative(root, api.resolve(api.dirname(linkPath), linkname))
    return rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel)
}

/**
 * Checks an archive entry path and returns its components. Refuses absolute paths ("/x", "C:\x",
 * "\\server"), "..", backslashes and NUL; on Windows also ":" (drive letters, alternate data streams).
 */
export function safeEntryParts (entry: string, platform: NodeJS.Platform = process.platform): string[] {
    if (entry.includes('\0')) {
        throw new UnsafeArchiveError(entry, 'NUL in path')
    }
    if (entry.startsWith('/') || /^[a-zA-Z]:/.test(entry)) {
        throw new UnsafeArchiveError(entry, 'absolute path')
    }
    if (entry.includes('\\')) {
        throw new UnsafeArchiveError(entry, 'backslash in path')
    }
    const parts = entry.split('/').filter(p => p !== '' && p !== '.')
    if (parts.some(p => p === '..')) {
        throw new UnsafeArchiveError(entry, '".." in path')
    }
    if (platform === 'win32' && parts.some(p => p.includes(':'))) {
        throw new UnsafeArchiveError(entry, '":" in path')
    }
    if (!parts.length) {
        throw new UnsafeArchiveError(entry, 'empty path')
    }
    return parts
}

// ---------------------------------------------------------------- packing

export interface PackStats {
    files: number
    directories: number
    symlinks: number
    /** File data bytes */
    bytes: number
    /** Sockets, devices, unreadable entries … (relative paths) */
    skipped: string[]
}

export interface PackOptions {
    /** Glob patterns relative to the folder (see syncMap `isIgnored`) */
    exclude?: string[]
    platform?: NodeJS.Platform
    stats?: PackStats
}

export function newPackStats (): PackStats {
    return { files: 0, directories: 0, symlinks: 0, bytes: 0, skipped: [] }
}

/** Children looked at ahead while packing (lstat + reading small files) */
const LOOKAHEAD = 16

type Prepared =
    | { kind: 'skip', rel: string }
    | { kind: 'symlink', abs: string, rel: string, st: fs.Stats, target: string }
    | { kind: 'directory', abs: string, rel: string, st: fs.Stats }
    | { kind: 'file', abs: string, rel: string, st: fs.Stats, data?: Buffer }

/** Windows has no permission bits: files 644, folders 755 */
function modeOf (st: fs.Stats, platform: NodeJS.Platform): number {
    if (platform === 'win32') {
        return st.isDirectory() ? 0o755 : 0o644
    }
    return st.mode & 0o7777
}

/**
 * Tar blocks of `folder` (entries named "<folder name>/…"), then the end marker. Symlinks are stored
 * as links (not followed), modes and modification times are kept.
 */
export async function * packFolder (folder: string, opts: PackOptions = {}): AsyncGenerator<Buffer> {
    const platform = opts.platform ?? process.platform
    const stats = opts.stats ?? newPackStats()
    const exclude = opts.exclude ?? []
    const rootName = path.basename(path.resolve(folder))
    const rootStat = await fs.promises.stat(folder)
    if (!rootStat.isDirectory()) {
        throw new Error(`${folder} is not a folder`)
    }

    async function * walk (abs: string, rel: string, st: fs.Stats): AsyncGenerator<Buffer> {
        const name = rel ? `${rootName}/${rel}` : rootName
        stats.directories++
        yield encodeHeader({ path: name + '/', type: 'directory', mode: modeOf(st, platform), size: 0, mtime: Math.floor(st.mtimeMs / 1000), linkname: '' })
        let children: string[]
        try {
            children = (await fs.promises.readdir(abs)).sort()
        } catch {
            stats.skipped.push(rel || '.')
            return
        }
        // the next children are looked at (lstat, small files read) while earlier ones are sent
        const queue = children.map(child => ({ child, rel: rel ? `${rel}/${child}` : child }))
            .filter(c => !(exclude.length && isIgnored(c.rel, exclude)))
        const pending: Promise<Prepared>[] = []
        let next = 0
        const startNext = (): void => {
            if (next < queue.length) {
                const c = queue[next++]
                pending.push(prepare(path.join(abs, c.child), c.rel))
            }
        }
        for (let i = 0; i < LOOKAHEAD; i++) {
            startNext()
        }
        while (pending.length) {
            const p = await pending.shift()!
            startNext()
            if (p.kind === 'skip') {
                stats.skipped.push(p.rel)
                continue
            }
            const entryPath = `${rootName}/${p.rel}`
            const mtime = Math.floor(p.st.mtimeMs / 1000)
            if (p.kind === 'symlink') {
                stats.symlinks++
                yield encodeHeader({ path: entryPath, type: 'symlink', mode: 0o777, size: 0, mtime, linkname: p.target })
            } else if (p.kind === 'directory') {
                yield * walk(p.abs, p.rel, p.st)
            } else {
                yield * packFile(p.abs, p.rel, entryPath, p.st, p.data)
            }
        }
    }

    async function prepare (abs: string, rel: string): Promise<Prepared> {
        try {
            const st = await fs.promises.lstat(abs)
            if (st.isSymbolicLink()) {
                return { kind: 'symlink', abs, rel, st, target: (await fs.promises.readlink(abs)).replace(/\\/g, '/') }
            }
            if (st.isDirectory()) {
                return { kind: 'directory', abs, rel, st }
            }
            if (st.isFile()) {
                return { kind: 'file', abs, rel, st, data: st.size <= SMALL_FILE ? await fs.promises.readFile(abs) : undefined }
            }
        } catch { /* unreadable: skipped */ }
        return { kind: 'skip', rel }
    }

    async function * packFile (abs: string, rel: string, entryPath: string, st: fs.Stats, data?: Buffer): AsyncGenerator<Buffer> {
        const header: TarHeader = { path: entryPath, type: 'file', mode: modeOf(st, platform), size: st.size, mtime: Math.floor(st.mtimeMs / 1000), linkname: '' }
        if (data) {
            // the size in the header is what counts: a file that changed meanwhile is cut / zero-filled
            const body = data.length === st.size ? data : Buffer.concat([data.subarray(0, st.size), Buffer.alloc(Math.max(0, st.size - data.length))])
            stats.files++
            stats.bytes += st.size
            yield Buffer.concat([encodeHeader(header), body, padding(st.size)])
            return
        }
        let handle: fs.promises.FileHandle
        try {
            handle = await fs.promises.open(abs, 'r')
        } catch {
            stats.skipped.push(rel)
            return
        }
        try {
            yield encodeHeader(header)
            let left = st.size
            const buf = Buffer.alloc(256 * 1024)
            while (left > 0) {
                const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, left), null)
                if (bytesRead === 0) {
                    yield Buffer.alloc(left) // the file shrank while reading
                    break
                }
                left -= bytesRead
                yield Buffer.from(buf.subarray(0, bytesRead))
            }
            yield padding(st.size)
            stats.files++
            stats.bytes += st.size
        } finally {
            await handle.close()
        }
    }

    yield * walk(path.resolve(folder), '', rootStat)
    yield endOfArchive()
}

/**
 * Number of files and folders in `folder` (not following symlinks), stopping at `limit` —
 * enough to decide whether an archive transfer is worth offering.
 */
export async function countEntries (folder: string, limit: number, exclude: string[] = []): Promise<number> {
    let n = 0
    const queue: [string, string][] = [[folder, '']]
    while (queue.length && n < limit) {
        const [abs, rel] = queue.pop()!
        let children: fs.Dirent[]
        try {
            children = await fs.promises.readdir(abs, { withFileTypes: true })
        } catch {
            continue
        }
        for (const c of children) {
            const childRel = rel ? `${rel}/${c.name}` : c.name
            if (exclude.length && isIgnored(childRel, exclude)) {
                continue
            }
            n++
            if (c.isDirectory()) {
                queue.push([path.join(abs, c.name), childRel])
            }
        }
    }
    return Math.min(n, limit)
}

// ---------------------------------------------------------------- extracting

export interface ExtractOptions {
    /** Existing local folder the archive's entries are created in */
    dest: string
    /** When set, every entry must be inside this top folder name (what we asked tar to pack) */
    root?: string
    /** Glob patterns relative to the top folder: matching entries are skipped */
    exclude?: string[]
    platform?: NodeJS.Platform
    /** Called for every entry written (for progress) */
    onEntry?: (header: TarHeader) => void
}

export interface ExtractResult {
    files: number
    directories: number
    symlinks: number
    bytes: number
    /** Symlinks that could not be created (Windows without Developer Mode / admin rights) */
    linksNotCreated: string[]
    /** SEC-37: symlinks not created because they point outside the downloaded folder ("path → target") */
    linksOutside: string[]
    /** Devices, FIFOs and other entries that were not extracted */
    skipped: string[]
}

interface PendingLink {
    rel: string
    target: string
    linkname: string
}

/**
 * A tar sink that writes into `opts.dest`. Call `finish()` after the reader ended: it creates the
 * symlinks and applies folder modes and times (last, so read-only folders can still be filled).
 */
export class LocalExtractor implements TarSink {
    private readonly dest: string
    private readonly platform: NodeJS.Platform
    private readonly safeDirs = new Set<string>()
    private readonly dirs: { abs: string, mode: number, mtime: number }[] = []
    private readonly links: PendingLink[] = []
    private current?: { abs: string, header: TarHeader, parts: Buffer[], handle?: fs.promises.FileHandle } | { skip: true }
    readonly result: ExtractResult = { files: 0, directories: 0, symlinks: 0, bytes: 0, linksNotCreated: [], linksOutside: [], skipped: [] }

    constructor (private readonly opts: ExtractOptions) {
        this.dest = path.resolve(opts.dest)
        this.platform = opts.platform ?? process.platform
        this.safeDirs.add(this.dest)
    }

    /** Local path for an entry; throws for unsafe ones, undefined when excluded */
    private target (entry: string): { abs: string, rel: string } | undefined {
        const parts = safeEntryParts(entry, this.platform)
        if (this.opts.root !== undefined && parts[0] !== this.opts.root) {
            throw new UnsafeArchiveError(entry, `outside the folder ${this.opts.root}`)
        }
        const inner = parts.slice(1).join('/')
        if (inner && this.opts.exclude?.length && isIgnored(inner, this.opts.exclude)) {
            return undefined
        }
        const abs = path.join(this.dest, ...parts)
        const relative = path.relative(this.dest, abs)
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            throw new UnsafeArchiveError(entry, 'outside the destination')
        }
        return { abs, rel: parts.join('/') }
    }

    /** Makes sure no folder between dest and `dir` is a symlink (an existing one could point anywhere) */
    private async ensureDir (dir: string, entry: string): Promise<void> {
        if (this.safeDirs.has(dir)) {
            return
        }
        await this.ensureDir(path.dirname(dir), entry)
        let st: fs.Stats | undefined
        try {
            st = await fs.promises.lstat(dir)
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw e
            }
        }
        if (!st) {
            await fs.promises.mkdir(dir)
        } else if (st.isSymbolicLink()) {
            throw new UnsafeArchiveError(entry, 'path goes through a symlink')
        } else if (!st.isDirectory()) {
            throw new Error(`${dir} exists and is not a folder`)
        }
        this.safeDirs.add(dir)
    }

    /** Throws when a folder between dest and `abs` is a symlink (without creating anything) */
    private async assertNoLinkedFolder (abs: string, entry: string): Promise<void> {
        for (let dir = path.dirname(abs); dir !== this.dest && dir.startsWith(this.dest); dir = path.dirname(dir)) {
            if (this.safeDirs.has(dir)) {
                return
            }
            const st = await fs.promises.lstat(dir).catch(() => undefined)
            if (st?.isSymbolicLink()) {
                throw new UnsafeArchiveError(entry, 'hard link through a symlink')
            }
        }
    }

    /** Removes a symlink or file in the way (never a folder), so nothing is written through a link */
    private async clear (abs: string): Promise<void> {
        let st: fs.Stats
        try {
            st = await fs.promises.lstat(abs)
        } catch {
            return
        }
        if (st.isDirectory()) {
            throw new Error(`${abs} is a folder`)
        }
        await fs.promises.unlink(abs)
    }

    async entry (header: TarHeader): Promise<void> {
        const t = this.target(header.path)
        if (!t) {
            this.current = { skip: true }
            return
        }
        const { abs, rel } = t
        switch (header.type) {
            case 'directory': {
                await this.ensureDir(abs, header.path)
                this.dirs.push({ abs, mode: header.mode, mtime: header.mtime })
                this.result.directories++
                this.current = { skip: true }
                break
            }
            case 'file': {
                await this.ensureDir(path.dirname(abs), header.path)
                this.current = { abs, header, parts: [] }
                if (header.size > SMALL_FILE) {
                    await this.inflight.get(abs)
                    await this.clear(abs)
                    this.current.handle = await fs.promises.open(abs, 'wx', 0o600)
                }
                break
            }
            case 'symlink': {
                await this.ensureDir(path.dirname(abs), header.path)
                this.links.push({ rel, target: abs, linkname: header.linkname })
                this.current = { skip: true }
                break
            }
            case 'hardlink': {
                await this.drain()
                const from = this.target(header.linkname)
                await this.ensureDir(path.dirname(abs), header.path)
                await this.clear(abs)
                if (from) {
                    // SEC-37: the source is read through no symlinked folder either (one left by an earlier archive)
                    await this.assertNoLinkedFolder(from.abs, header.path)
                    const st = await fs.promises.lstat(from.abs)
                    if (!st.isFile()) {
                        throw new UnsafeArchiveError(header.path, 'hard link to something that is not a file')
                    }
                    await fs.promises.copyFile(from.abs, abs)
                    this.result.files++
                }
                this.current = { skip: true }
                break
            }
            default:
                this.result.skipped.push(rel)
                this.current = { skip: true }
        }
        this.opts.onEntry?.(header)
    }

    async data (chunk: Buffer): Promise<void> {
        const c = this.current
        if (!c || 'skip' in c) {
            return
        }
        if (c.handle) {
            await c.handle.write(chunk)
        } else {
            c.parts.push(Buffer.from(chunk))
        }
        this.result.bytes += chunk.length
    }

    async endEntry (): Promise<void> {
        const c = this.current
        this.current = undefined
        if (!c || 'skip' in c) {
            return
        }
        this.result.files++
        if (c.handle) {
            await c.handle.close()
            await this.applyMode(c.abs, c.header.mode, c.header.mtime)
            return
        }
        const data = Buffer.concat(c.parts)
        await this.schedule(c.abs, async () => {
            // O_EXCL never follows a symlink: anything in the way is removed first, then written again
            try {
                await fs.promises.writeFile(c.abs, data, { flag: 'wx', mode: 0o600 })
            } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
                    throw e
                }
                await this.clear(c.abs)
                await fs.promises.writeFile(c.abs, data, { flag: 'wx', mode: 0o600 })
            }
            await this.applyMode(c.abs, c.header.mode, c.header.mtime)
        })
    }

    /** Small files are written up to WRITERS at a time (many small files are the point of this) */
    private readonly inflight = new Map<string, Promise<void>>()
    private failure?: unknown

    private async schedule (abs: string, task: () => Promise<void>): Promise<void> {
        await this.inflight.get(abs) // the same path twice in one archive: keep the order
        if (this.failure) {
            throw this.failure
        }
        const p: Promise<void> = task().catch(e => {
            this.failure ??= e
        }).finally(() => {
            if (this.inflight.get(abs) === p) {
                this.inflight.delete(abs)
            }
        })
        this.inflight.set(abs, p)
        if (this.inflight.size >= WRITERS) {
            await Promise.race(this.inflight.values())
        }
        if (this.failure) {
            throw this.failure
        }
    }

    private async drain (): Promise<void> {
        await Promise.all(this.inflight.values())
        if (this.failure) {
            throw this.failure
        }
    }

    private async applyMode (abs: string, mode: number, mtime: number): Promise<void> {
        if (this.platform !== 'win32') {
            // no setuid / setgid / sticky bits from an archive
            await fs.promises.chmod(abs, mode & 0o777)
        }
        await fs.promises.utimes(abs, mtime, mtime).catch(() => undefined)
    }

    /** Closes an open file after an error or cancel */
    async abort (): Promise<void> {
        const c = this.current
        this.current = undefined
        if (c && !('skip' in c) && c.handle) {
            await c.handle.close().catch(() => undefined)
        }
        await Promise.all(this.inflight.values())
    }

    async finish (): Promise<ExtractResult> {
        await this.drain()
        // The downloaded folder: links must point inside it (SEC-37)
        const linkRoot = this.opts.root !== undefined ? path.join(this.dest, this.opts.root) : this.dest
        for (const link of this.links) {
            const linkname = this.platform === 'win32' && !link.linkname.startsWith('/') ? link.linkname.replace(/\//g, '\\') : link.linkname
            // SEC-19, SEC-37: never created, and the target is never looked at (a network share would be contacted)
            if (!linkStaysInside(link.target, linkname, linkRoot, this.platform)) {
                this.result.linksOutside.push(`${link.rel} → ${link.linkname}`)
                continue
            }
            await this.clear(link.target)
            let type: 'file' | 'dir' = 'file'
            const resolved = path.resolve(path.dirname(link.target), linkname)
            try {
                type = (await fs.promises.stat(resolved)).isDirectory() ? 'dir' : 'file'
            } catch { /* dangling links are created as file links */ }
            try {
                await fs.promises.symlink(linkname, link.target, type)
                this.result.symlinks++
            } catch (e) {
                const code = (e as NodeJS.ErrnoException).code
                if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') {
                    throw e
                }
                this.result.linksNotCreated.push(link.rel)
            }
        }
        // deepest first, so setting a folder's time is not undone by changes inside it
        for (const d of [...this.dirs].reverse()) {
            await this.applyMode(d.abs, d.mode, d.mtime)
        }
        return this.result
    }
}
