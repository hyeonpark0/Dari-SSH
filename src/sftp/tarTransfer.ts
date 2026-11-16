/**
 * Folder transfers as one tar stream over an SSH exec channel (`dari.downloadArchive` /
 * `dari.uploadArchive`): much faster than file-by-file SFTP for many small files. Uses the server's
 * own tar (GNU, BusyBox or bsdtar; nothing is installed), gzip when the server has it.
 * No `vscode` import (unit / integration tested).
 */
import * as fs from 'fs'
import { posix as posixPath } from 'path'
import { PassThrough, Readable, Transform, Writable } from 'stream'
import { pipeline } from 'stream/promises'
import * as zlib from 'zlib'
import type { ClientChannel } from 'ssh2'
import { CancelledError, shellQuote } from '../core/util'
import { TarReader, TarSink } from './tarFormat'
import { ExtractResult, isDiskFull, LocalExtractor, newPackStats, packFolder, PackStats } from './tarLocal'

/** A folder with at least this many files and folders is offered the archive upload */
export const ARCHIVE_SUGGEST_ENTRIES = 200

// ---------------------------------------------------------------- server side commands

/** Finds tar and gzip on the server (and which tar it is, for the log) */
export const TAR_PROBE = 'echo @@dari-tar; command -v tar >/dev/null 2>&1 && echo tar=1; command -v gzip >/dev/null 2>&1 && echo gzip=1; tar --version 2>&1 | head -n 1; tar --help 2>&1 | head -n 1'

export type TarFlavor = 'gnu' | 'busybox' | 'bsd' | 'unknown'

export interface TarProbe {
    tar: boolean
    gzip: boolean
    flavor: TarFlavor
}

export function parseTarProbe (out: string): TarProbe {
    const tar = /^tar=1$/m.test(out)
    const flavor: TarFlavor = !tar
        ? 'unknown'
        : /GNU tar/.test(out) ? 'gnu' : /BusyBox/.test(out) ? 'busybox' : /bsdtar|libarchive/.test(out) ? 'bsd' : 'unknown'
    return { tar, gzip: /^gzip=1$/m.test(out), flavor }
}

/** Splits an absolute remote folder into the folder tar changes to and the name it packs */
export function splitRemoteFolder (remote: string): { parent: string, name: string } {
    const clean = posixPath.normalize(remote).replace(/\/+$/, '')
    const name = posixPath.basename(clean)
    if (!clean.startsWith('/') || !name) {
        throw new Error(`not a folder below /: ${remote}`)
    }
    return { parent: posixPath.dirname(clean), name }
}

/**
 * `tar -C <parent> -czf - --exclude=… -- <name>`: the folder as an archive on stdout. `--exclude`
 * patterns without "/" match a name at any depth in GNU tar, BusyBox and bsdtar.
 */
export function downloadCommand (remote: string, opts: { gzip: boolean, exclude?: string[] }): string {
    const { parent, name } = splitRemoteFolder(remote)
    const excludes = (opts.exclude ?? []).map(p => ` --exclude=${shellQuote(p)}`).join('')
    return `tar -C ${shellQuote(parent)} -c${opts.gzip ? 'z' : ''}f -${excludes} -- ${shellQuote(name)}`
}

/** Creates the target folder and extracts stdin into it, keeping modes (-p) */
export function uploadCommand (remoteDir: string, opts: { gzip: boolean }): string {
    const dir = posixPath.normalize(remoteDir)
    if (!dir.startsWith('/')) {
        throw new Error(`not an absolute folder: ${remoteDir}`)
    }
    return `mkdir -p -- ${shellQuote(dir)} && tar -C ${shellQuote(dir)} -xp${opts.gzip ? 'z' : ''}f -`
}

// ---------------------------------------------------------------- errors

export type TarFailureKind = 'missing' | 'remoteDiskFull' | 'localDiskFull' | 'permission' | 'unsafe' | 'other'

export class TarTransferError extends Error {
    constructor (readonly kind: TarFailureKind, message: string) {
        super(message)
        this.name = 'TarTransferError'
    }
}

/** First meaningful lines of tar's stderr */
export function stderrSummary (stderr: string, lines = 3): string {
    return stderr.split('\n').map(l => l.trim()).filter(l => l && !/^tar: (Exiting with failure|Error is not recoverable)/.test(l)).slice(0, lines).join('\n')
}

/** What went wrong on the server, from the exit code and stderr */
export function classifyFailure (code: number | null, stderr: string): TarFailureKind {
    // GNU tar reports a write cut short by a full disk as "Wrote only 5120 of 10240 bytes"
    if (/No space left on device|Disk quota exceeded|Wrote only \d+ of \d+ bytes/i.test(stderr)) {
        return 'remoteDiskFull'
    }
    if (code === 127 || /tar: (command )?not found|tar: No such file or directory$/m.test(stderr)) {
        return 'missing'
    }
    if (/Permission denied|Operation not permitted|Read-only file system/i.test(stderr)) {
        return 'permission'
    }
    return 'other'
}

// ---------------------------------------------------------------- streaming

type Stage = NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream

export type OpenExec = (command: string) => Promise<ClientChannel>

export interface Progress {
    /** Bytes over the SSH channel (compressed when gzip is used) */
    transferred: number
    /** Entries packed or extracted so far */
    entries: number
}

interface ChannelEnd {
    code: number | null
    stderr: string
}

/**
 * Collects stderr and the exit code; resolves when the channel closed. A command that fails at once
 * can report its exit status before we get the channel, so the code also comes from the close event
 * (ssh2 passes it there) and the channel's own record of it.
 */
function watchChannel (channel: ClientChannel): Promise<ChannelEnd> {
    return new Promise(resolve => {
        let code: number | null | undefined
        let stderr = ''
        channel.stderr.on('data', (d: Buffer) => {
            if (stderr.length < 64 * 1024) {
                stderr += d.toString('utf8')
            }
        })
        channel.on('exit', (c: number | null) => {
            code = c
        })
        channel.on('close', (c?: unknown) => {
            const recorded = (channel as unknown as { _exit?: { code?: number | null } })._exit?.code
            resolve({ code: code ?? (typeof c === 'number' ? c : recorded ?? null), stderr })
        })
    })
}

function counter (onBytes: (n: number) => void): Transform {
    return new Transform({
        transform (chunk: Buffer, _enc, cb) {
            onBytes(chunk.length)
            cb(null, chunk)
        },
    })
}

function readerStream (reader: TarReader): Writable {
    return new Writable({
        write (chunk: Buffer, _enc, cb) {
            reader.push(chunk).then(() => cb(), cb)
        },
        final (cb) {
            reader.end().then(() => cb(), cb)
        },
    })
}

/** The promise's value, or undefined when it takes longer than `ms` */
function settleWithin<T> (p: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), ms)
    })
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

const NULL_SINK: TarSink = { entry: () => undefined, data: () => undefined, endEntry: () => undefined }

function mapLocalError (e: unknown, signal?: AbortSignal): unknown {
    if (signal?.aborted) {
        return new CancelledError()
    }
    if (isDiskFull(e)) {
        return new TarTransferError('localDiskFull', (e as Error).message)
    }
    if ((e as Error)?.name === 'UnsafeArchiveError') {
        return new TarTransferError('unsafe', (e as Error).message)
    }
    return e
}

function remoteError (end: ChannelEnd, fallback: string): TarTransferError {
    const kind = classifyFailure(end.code, end.stderr)
    return new TarTransferError(kind, stderrSummary(end.stderr) || fallback)
}

export type DownloadTarget =
    | { kind: 'extract', dest: string, exclude?: string[] }
    | { kind: 'save', file: string }

export interface DownloadResult {
    /** Bytes received over SSH */
    transferred: number
    /** Entries in the archive */
    entries: number
    /** Extraction details (extract only) */
    extracted?: ExtractResult
    /** tar warnings (unreadable files, files that changed while packing …); the archive is complete */
    warnings: string
}

/**
 * Streams `remote` (a folder) from the server and extracts it into `target.dest` (as
 * `<dest>/<folder name>`) or saves the archive as `target.file`.
 */
export async function downloadArchive (
    open: OpenExec, remote: string, opts: { gzip: boolean, exclude?: string[], signal?: AbortSignal, onProgress?: (p: Progress) => void },
    target: DownloadTarget,
): Promise<DownloadResult> {
    const { name } = splitRemoteFolder(remote)
    if (opts.signal?.aborted) {
        throw new CancelledError()
    }
    const channel = await open(downloadCommand(remote, opts))
    const ended = watchChannel(channel)
    channel.end()
    const progress: Progress = { transferred: 0, entries: 0 }
    const report = (): void => opts.onProgress?.(progress)
    const onAbort = (): void => {
        channel.close()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const extractor = target.kind === 'extract'
        ? new LocalExtractor({ dest: target.dest, root: name, exclude: target.exclude, onEntry: () => { progress.entries++ } })
        : undefined
    const reader = new TarReader(extractor ?? NULL_SINK)
    const count = counter(n => {
        progress.transferred += n
        report()
    })
    try {
        if (target.kind === 'extract') {
            const stages: Stage[] = [channel, count]
            if (opts.gzip) {
                stages.push(zlib.createGunzip())
            }
            await pipeline([...stages, readerStream(reader)])
        } else {
            // save as is, and read it on the way to know it is complete
            const check = new PassThrough()
            const checking = pipeline([check, ...(opts.gzip ? [zlib.createGunzip()] : []), readerStream(reader)] as Stage[])
            checking.catch(() => undefined)
            const tee = new Transform({
                transform (chunk: Buffer, _enc, cb) {
                    progress.entries = reader.entries
                    if (!check.write(chunk)) {
                        check.once('drain', () => cb(null, chunk))
                    } else {
                        cb(null, chunk)
                    }
                },
                flush (cb) {
                    check.end()
                    cb()
                },
            })
            await pipeline(channel, count, tee, fs.createWriteStream(target.file))
            await checking
        }
    } catch (e) {
        await extractor?.abort()
        const end = await settleWithin(ended, 2000)
        if (target.kind === 'save') {
            await fs.promises.rm(target.file, { force: true }).catch(() => undefined)
        }
        if (opts.signal?.aborted) {
            throw new CancelledError()
        }
        if (end && (end.code ?? 0) !== 0 && !reader.complete) {
            throw remoteError(end, (e as Error).message)
        }
        throw mapLocalError(e, opts.signal)
    } finally {
        opts.signal?.removeEventListener('abort', onAbort)
    }
    const end = await ended
    progress.entries = reader.entries
    report()
    if (!reader.entries && end.code) {
        // e.g. the folder is gone: tar still writes an empty archive
        throw remoteError(end, `tar exited with ${end.code}`)
    }
    const extracted = extractor ? await extractor.finish().catch(e => { throw mapLocalError(e) }) : undefined
    return {
        transferred: progress.transferred,
        entries: reader.entries,
        extracted,
        warnings: end.code ? stderrSummary(end.stderr, 10) : '',
    }
}

export interface UploadResult {
    /** Bytes sent over SSH */
    transferred: number
    stats: PackStats
}

/**
 * Packs the local `folder` and extracts it on the server into `remoteDir` (as
 * `<remoteDir>/<folder name>`).
 */
export async function uploadArchive (
    open: OpenExec, folder: string, remoteDir: string,
    opts: { gzip: boolean, exclude?: string[], signal?: AbortSignal, onProgress?: (p: Progress) => void },
): Promise<UploadResult> {
    if (opts.signal?.aborted) {
        throw new CancelledError()
    }
    const stats = newPackStats()
    const packer = packFolder(folder, { exclude: opts.exclude, stats })
    const source = Readable.from(packer, { objectMode: false })
    const channel = await open(uploadCommand(remoteDir, opts))
    const ended = watchChannel(channel)
    channel.resume() // tar prints nothing on stdout, but the channel must not stall on it
    const progress: Progress = { transferred: 0, entries: 0 }
    const onAbort = (): void => {
        channel.close()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const count = counter(n => {
        progress.transferred += n
        progress.entries = stats.files + stats.directories + stats.symlinks
        opts.onProgress?.(progress)
    })
    let failed: unknown
    try {
        const stages: Stage[] = [source]
        if (opts.gzip) {
            stages.push(zlib.createGzip({ level: 6 }))
        }
        await pipeline([...stages, count, channel])
    } catch (e) {
        failed = e
        channel.close()
    } finally {
        opts.signal?.removeEventListener('abort', onAbort)
        // When the upload stops early (server disk full, cancel), end the packer explicitly so its
        // `finally` closes the file it was reading; otherwise the handle waits for the garbage collector
        source.destroy()
        await packer.return(undefined).catch(() => undefined)
    }
    if (opts.signal?.aborted) {
        throw new CancelledError()
    }
    const end = failed ? await settleWithin(ended, 2000) : await ended
    if (end && end.code !== 0) {
        throw remoteError(end, failed ? (failed as Error).message : `tar exited with ${end.code ?? 'no exit code'}`)
    }
    if (failed) {
        throw mapLocalError(failed)
    }
    return { transferred: progress.transferred, stats }
}
