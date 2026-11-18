/**
 * The file operations the sftp:// file system needs, independent of how they reach the server:
 * over SFTP (normal case) or — SFTP-35 — with shell commands over exec channels, for servers without
 * an SFTP subsystem (embedded devices running Dropbear without sftp-server, restricted images).
 * No `vscode` import.
 */
import type { SFTPWrapper } from 'ssh2'
import type { ExecResult } from '../ssh/connection'
import * as ops from './sftpOps'
import { ShellRemoteFs } from './shellFs'

export type RemoteEntry = { name: string, stat: ops.RemoteStat }

export interface RemoteFs {
    /** sudo: shell commands run through sudo (files that need root); ftp: an FTP / FTPS host (CONN-35) */
    readonly kind: 'sftp' | 'shell' | 'sudo' | 'ftp'
    /** Follows symlinks for size/mtime like a local stat (see sftpOps.statPath) */
    stat (p: string): Promise<ops.RemoteStat>
    list (p: string): Promise<RemoteEntry[]>
    readFile (p: string): Promise<Buffer>
    /** Safe write: temp file + rename keeping permissions, else in place */
    writeFile (p: string, data: Uint8Array): Promise<'atomic' | 'in-place'>
    exists (p: string): Promise<boolean>
    mkdir (p: string): Promise<void>
    remove (p: string, recursive: boolean): Promise<void>
    rename (from: string, to: string, overwrite: boolean): Promise<void>
    chmod (p: string, mode: number): Promise<void>
    realpath (p: string): Promise<string>
}

export class SftpRemoteFs implements RemoteFs {
    readonly kind = 'sftp'

    constructor (private readonly sftp: SFTPWrapper) { }

    stat (p: string): Promise<ops.RemoteStat> {
        return ops.statPath(this.sftp, p)
    }

    list (p: string): Promise<RemoteEntry[]> {
        return ops.listDirectory(this.sftp, p)
    }

    readFile (p: string): Promise<Buffer> {
        return ops.readFile(this.sftp, p)
    }

    writeFile (p: string, data: Uint8Array): Promise<'atomic' | 'in-place'> {
        return ops.safeWriteFile(this.sftp, p, data)
    }

    exists (p: string): Promise<boolean> {
        return ops.exists(this.sftp, p)
    }

    mkdir (p: string): Promise<void> {
        return ops.mkdir(this.sftp, p)
    }

    remove (p: string, recursive: boolean): Promise<void> {
        return ops.remove(this.sftp, p, recursive)
    }

    rename (from: string, to: string, overwrite: boolean): Promise<void> {
        return overwrite ? ops.renameReplacing(this.sftp, from, to) : ops.renameNoReplace(this.sftp, from, to)
    }

    chmod (p: string, mode: number): Promise<void> {
        return ops.chmod(this.sftp, p, mode)
    }

    realpath (p: string): Promise<string> {
        return ops.realpath(this.sftp, p)
    }
}

/** What a remote file system needs from a connection */
export interface RemoteHost {
    sftp (): Promise<SFTPWrapper>
    exec (command: string, opts?: { signal?: AbortSignal, maxBytes?: number, stdin?: Uint8Array }): Promise<ExecResult>
}

/**
 * SFTP when the server has it; otherwise shell commands, if the server runs them (SFTP-35).
 * `shellOnly` skips the SFTP attempt once it is known to fail on this connection.
 */
export async function openRemoteFs (host: RemoteHost, shellOnly = false): Promise<RemoteFs> {
    if (!shellOnly) {
        try {
            return new SftpRemoteFs(await host.sftp())
        } catch (e) {
            if (!await ShellRemoteFs.probe(host)) {
                throw e
            }
            return new ShellRemoteFs(host)
        }
    }
    return new ShellRemoteFs(host)
}
