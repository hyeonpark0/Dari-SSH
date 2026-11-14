/**
 * Promise wrappers and higher level operations over ssh2's SFTPWrapper.
 * No `vscode` import — the FileSystemProvider maps these results/errors to VS Code types.
 */
import { posix as posixPath } from 'path'
import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import { mapLimit, randomId } from '../core/util'

/** SFTP status codes (draft-ietf-secsh-filexfer-02 + extensions) */
export const SFTP_STATUS = {
    EOF: 1,
    NO_SUCH_FILE: 2,
    PERMISSION_DENIED: 3,
    FAILURE: 4,
    NO_CONNECTION: 6,
    CONNECTION_LOST: 7,
    OP_UNSUPPORTED: 8,
    FILE_ALREADY_EXISTS: 11,
} as const

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other'

export interface RemoteStat {
    kind: EntryKind
    /** For symlinks: what the link points to (null when the target is missing) */
    targetKind?: Exclude<EntryKind, 'symlink'> | null
    size: number
    mtimeMs: number
    /** Permission bits only (mode & 0o7777) */
    permissions: number
    /** Owner and group ids as reported by the server */
    uid?: number
    gid?: number
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

export function kindFromMode (mode: number): EntryKind {
    switch (mode & S_IFMT) {
        case S_IFDIR: return 'directory'
        case S_IFREG: return 'file'
        case S_IFLNK: return 'symlink'
        default: return 'other'
    }
}

export function sftpErrorCode (e: unknown): number | undefined {
    const code = (e as { code?: unknown })?.code
    return typeof code === 'number' ? code : undefined
}

function toStat (s: Stats): RemoteStat {
    return {
        kind: kindFromMode(s.mode),
        size: s.size,
        mtimeMs: (s.mtime ?? 0) * 1000,
        permissions: s.mode & 0o7777,
        uid: s.uid,
        gid: s.gid,
    }
}

function call<T> (fn: (cb: (err: Error | null | undefined, result: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        fn((err, result) => (err ? reject(err) : resolve(result)))
    })
}

function callVoid (fn: (cb: (err: Error | null | undefined) => void) => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        fn(err => (err ? reject(err) : resolve()))
    })
}

export function lstatRaw (sftp: SFTPWrapper, p: string): Promise<Stats> {
    return call<Stats>(cb => sftp.lstat(p, cb))
}

export function statRaw (sftp: SFTPWrapper, p: string): Promise<Stats> {
    return call<Stats>(cb => sftp.stat(p, cb))
}

/** lstat, and for symlinks also stat the target (size/mtime then describe the target, like a local FS). */
export async function statPath (sftp: SFTPWrapper, p: string): Promise<RemoteStat> {
    const own = toStat(await lstatRaw(sftp, p))
    if (own.kind !== 'symlink') {
        return own
    }
    try {
        const target = toStat(await statRaw(sftp, p))
        return { ...target, kind: 'symlink', targetKind: target.kind === 'symlink' ? 'other' : target.kind }
    } catch {
        return { ...own, targetKind: null }
    }
}

export async function exists (sftp: SFTPWrapper, p: string): Promise<boolean> {
    try {
        await lstatRaw(sftp, p)
        return true
    } catch (e) {
        if (sftpErrorCode(e) === SFTP_STATUS.NO_SUCH_FILE) {
            return false
        }
        throw e
    }
}

export async function listDirectory (sftp: SFTPWrapper, p: string): Promise<{ name: string, stat: RemoteStat }[]> {
    const entries = await call<FileEntryWithStats[]>(cb => sftp.readdir(p, cb))
    const visible = entries.filter(e => e.filename !== '.' && e.filename !== '..')
    return mapLimit(visible, 8, async e => {
        const own = toStat(e.attrs)
        if (own.kind !== 'symlink') {
            return { name: e.filename, stat: own }
        }
        return { name: e.filename, stat: await statPath(sftp, posixPath.join(p, e.filename)) }
    })
}

export function readFile (sftp: SFTPWrapper, p: string): Promise<Buffer> {
    return call<Buffer>(cb => sftp.readFile(p, cb))
}

export function writeFileDirect (sftp: SFTPWrapper, p: string, data: Uint8Array, mode?: number): Promise<void> {
    return callVoid(cb => sftp.writeFile(p, Buffer.from(data), mode !== undefined ? { mode } : {}, cb))
}

export function mkdir (sftp: SFTPWrapper, p: string): Promise<void> {
    return callVoid(cb => sftp.mkdir(p, cb))
}

export function unlink (sftp: SFTPWrapper, p: string): Promise<void> {
    return callVoid(cb => sftp.unlink(p, cb))
}

export function rmdir (sftp: SFTPWrapper, p: string): Promise<void> {
    return callVoid(cb => sftp.rmdir(p, cb))
}

export function chmod (sftp: SFTPWrapper, p: string, mode: number): Promise<void> {
    return callVoid(cb => sftp.chmod(p, mode, cb))
}

export function realpath (sftp: SFTPWrapper, p: string): Promise<string> {
    return call<string>(cb => sftp.realpath(p, cb))
}

/**
 * Rename that replaces an existing target. Plain SFTP v3 rename fails when the target exists,
 * so prefer OpenSSH's posix-rename extension and fall back to unlink + rename.
 */
export async function renameReplacing (sftp: SFTPWrapper, from: string, to: string): Promise<void> {
    try {
        await callVoid(cb => sftp.ext_openssh_rename(from, to, cb))
        return
    } catch (e) {
        if (sftpErrorCode(e) !== undefined && sftpErrorCode(e) !== SFTP_STATUS.OP_UNSUPPORTED) {
            throw e
        }
        // ssh2 reports a missing extension as a plain Error without a status code
    }
    if (await exists(sftp, to)) {
        await unlink(sftp, to)
    }
    await callVoid(cb => sftp.rename(from, to, cb))
}

export function renameNoReplace (sftp: SFTPWrapper, from: string, to: string): Promise<void> {
    return callVoid(cb => sftp.rename(from, to, cb))
}

/**
 * Writes a file without leaving it half-written if the transfer breaks (SFTP-07):
 * write a temp file next to it, copy the original permissions, then rename over the original.
 * Falls back to an in-place write when the directory isn't writable (only the file is).
 */
export async function safeWriteFile (sftp: SFTPWrapper, p: string, data: Uint8Array): Promise<'atomic' | 'in-place'> {
    let originalMode: number | undefined
    try {
        const st = await lstatRaw(sftp, p)
        if (kindFromMode(st.mode) === 'symlink') {
            // Replacing a symlink with a regular file would break the link: write through it instead
            await writeFileDirect(sftp, p, data)
            return 'in-place'
        }
        originalMode = st.mode & 0o7777
    } catch (e) {
        if (sftpErrorCode(e) !== SFTP_STATUS.NO_SUCH_FILE) {
            throw e
        }
    }

    const dir = posixPath.dirname(p)
    const tmp = posixPath.join(dir, `.${posixPath.basename(p)}.dari-${randomId().slice(0, 8)}.tmp`)
    try {
        await writeFileDirect(sftp, tmp, data, originalMode ?? 0o644)
    } catch (e) {
        if (sftpErrorCode(e) === SFTP_STATUS.PERMISSION_DENIED && originalMode !== undefined) {
            await writeFileDirect(sftp, p, data)
            return 'in-place'
        }
        throw e
    }
    try {
        if (originalMode !== undefined) {
            // the server's umask may have narrowed the mode passed at open time
            await chmod(sftp, tmp, originalMode)
        }
        await renameReplacing(sftp, tmp, p)
        return 'atomic'
    } catch (e) {
        await unlink(sftp, tmp).catch(() => undefined)
        throw e
    }
}

/** Deletes a file, symlink or (with recursive) a whole directory tree. Never follows symlinks. */
export async function remove (sftp: SFTPWrapper, p: string, recursive: boolean): Promise<void> {
    const st = await lstatRaw(sftp, p)
    if (kindFromMode(st.mode) !== 'directory') {
        await unlink(sftp, p)
        return
    }
    if (recursive) {
        const entries = await call<FileEntryWithStats[]>(cb => sftp.readdir(p, cb))
        for (const e of entries) {
            if (e.filename === '.' || e.filename === '..') {
                continue
            }
            await remove(sftp, posixPath.join(p, e.filename), true)
        }
    }
    await rmdir(sftp, p)
}
