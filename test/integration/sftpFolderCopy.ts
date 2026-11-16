/**
 * File-by-file SFTP folder copies, done the way "Download…" / "Upload Folder…" do them through
 * VS Code (`workspace.fs.copy`: every folder's children in parallel, at most 16 SFTP requests in
 * flight per host like SftpFileSystemProvider). The baseline for the archive transfer timings.
 */
import * as fs from 'fs'
import * as path from 'path'
import { posix as posixPath } from 'path'
import type { SFTPWrapper } from 'ssh2'
import { Semaphore } from '../../src/core/util'
import * as ops from '../../src/sftp/sftpOps'

export async function sftpDownloadFolder (sftp: SFTPWrapper, remote: string, local: string): Promise<number> {
    const limit = new Semaphore(16)
    let files = 0
    const copyDir = async (r: string, l: string): Promise<void> => {
        await fs.promises.mkdir(l, { recursive: true })
        const entries = await limit.run(() => ops.listDirectory(sftp, r))
        await Promise.all(entries.map(async e => {
            const rp = posixPath.join(r, e.name)
            const lp = path.join(l, e.name)
            if (e.stat.kind === 'directory') {
                await copyDir(rp, lp)
            } else if (e.stat.kind === 'file') {
                const data = await limit.run(() => ops.readFile(sftp, rp))
                await fs.promises.writeFile(lp, data)
                files++
            }
        }))
    }
    await copyDir(remote, local)
    return files
}

export async function sftpUploadFolder (sftp: SFTPWrapper, local: string, remote: string): Promise<number> {
    const limit = new Semaphore(16)
    let files = 0
    const copyDir = async (l: string, r: string): Promise<void> => {
        await limit.run(() => ops.mkdir(sftp, r).catch(() => undefined))
        const entries = await fs.promises.readdir(l, { withFileTypes: true })
        await Promise.all(entries.map(async e => {
            const lp = path.join(l, e.name)
            const rp = posixPath.join(r, e.name)
            if (e.isDirectory()) {
                await copyDir(lp, rp)
            } else if (e.isFile()) {
                const data = await fs.promises.readFile(lp)
                await limit.run(() => ops.writeFileDirect(sftp, rp, data))
                files++
            }
        }))
    }
    await copyDir(local, remote)
    return files
}

/** n small files in nested folders (like a source tree): <root>/d00 … with about 50 files each */
export function makeSmallFiles (root: string, n: number): void {
    for (let i = 0; i < n; i++) {
        const dir = path.join(root, `d${String(Math.floor(i / 50)).padStart(2, '0')}`, i % 3 ? 'sub' : '')
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, `file-${i}.txt`), `line ${i}\n`.repeat(1 + (i % 40)))
    }
}

/** Relative path → content (files) or "<dir>" / "-> target" for every entry below `root` */
export function snapshot (root: string): Map<string, string> {
    const out = new Map<string, string>()
    const walk = (abs: string, rel: string): void => {
        for (const name of fs.readdirSync(abs)) {
            const p = path.join(abs, name)
            const r = rel ? `${rel}/${name}` : name
            const st = fs.lstatSync(p)
            if (st.isSymbolicLink()) {
                out.set(r, `-> ${fs.readlinkSync(p)}`)
            } else if (st.isDirectory()) {
                out.set(r, '<dir>')
                walk(p, r)
            } else {
                out.set(r, fs.readFileSync(p, 'utf8'))
            }
        }
    }
    walk(root, '')
    return out
}
