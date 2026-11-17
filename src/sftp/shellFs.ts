/**
 * SFTP-35: file operations with shell commands for servers without an SFTP subsystem. Only POSIX sh
 * and the coreutils/BusyBox basics are used (stat -c, cat, mv, rm, mkdir, chmod) — nothing is
 * installed on the server. File contents travel as raw bytes over the exec channel (SSH channels
 * are binary safe). Errors carry the same numeric codes as SFTP so the file system maps them alike.
 * No `vscode` import (parsers and command builders are unit tested).
 */
import { posix as posixPath } from 'path'
import { randomId, shellQuote } from '../core/util'
import { t } from '../core/l10n'
import type { ExecResult } from '../ssh/connection'
import type { RemoteEntry, RemoteFs, RemoteHost } from './remoteFs'
import { kindFromMode, RemoteStat, SFTP_STATUS } from './sftpOps'

/** raw mode (hex), size, mtime, uid, gid — GNU coreutils and BusyBox both support `stat -c` */
const FMT = '%f %s %Y %u %g'
export const SHELL_OK_MARKER = 'DARI-SHELL-OK'
const MARKER = SHELL_OK_MARKER
/** Largest file read in one go (the editor holds the whole file in memory anyway) */
const MAX_READ_BYTES = 1024 * 1024 * 1024

/** POSIX sh with C messages, whatever the login shell is */
export function sh (script: string): string {
    return `sh -c ${shellQuote('LC_ALL=C; export LC_ALL\n' + script)}`
}

export function parseStatLine (line: string): RemoteStat | undefined {
    const m = /^([0-9a-fA-F]+) (\d+) (\d+) (\d+) (\d+)/.exec(line.trim())
    if (!m) {
        return undefined
    }
    const mode = parseInt(m[1], 16)
    return {
        kind: kindFromMode(mode),
        size: Number(m[2]),
        mtimeMs: Number(m[3]) * 1000,
        permissions: mode & 0o7777,
        uid: Number(m[4]),
        gid: Number(m[5]),
    }
}

/** Combines lstat and stat -L the way sftpOps.statPath does */
export function combineStat (own: RemoteStat, target: RemoteStat | undefined): RemoteStat {
    if (own.kind !== 'symlink') {
        return own
    }
    if (!target) {
        return { ...own, targetKind: null }
    }
    return { ...target, kind: 'symlink', targetKind: target.kind === 'symlink' ? 'other' : target.kind }
}

/** Output of the list script: `FMT name` lines, a `---` line, then `FMT name` of stat -L */
export function parseListOutput (output: string): RemoteEntry[] {
    const [ownPart, targetPart = ''] = output.split(/\r?\n---\r?\n/)
    const parse = (text: string): Map<string, RemoteStat> => {
        const map = new Map<string, RemoteStat>()
        for (const line of text.split(/\r?\n/)) {
            const m = /^(\S+ \d+ \d+ \d+ \d+) (.+)$/.exec(line)
            const st = m && parseStatLine(m[1])
            if (st && m[2] !== '.' && m[2] !== '..') {
                map.set(m[2], st)
            }
        }
        return map
    }
    const own = parse(ownPart)
    const targets = parse(targetPart)
    return [...own].map(([name, st]) => ({ name, stat: combineStat(st, targets.get(name)) }))
}

/** Error with an SFTP status code, from a failed command's stderr */
export function shellError (stderr: string, what: string): Error {
    const text = stderr.trim().split(/\r?\n/).pop() || what
    const code = /No such file|not found|does not exist|can't cd/i.test(text) ? SFTP_STATUS.NO_SUCH_FILE
        : /Permission denied|Operation not permitted|Read-only file system/i.test(text) ? SFTP_STATUS.PERMISSION_DENIED
            : /File exists/i.test(text) ? SFTP_STATUS.FILE_ALREADY_EXISTS
                : SFTP_STATUS.FAILURE
    return Object.assign(new Error(text), { code })
}

export const scripts = {
    stat: (p: string): string => `P=${shellQuote(p)}\nstat -c '${FMT}' -- "$P" || exit 1\necho ---\nstat -L -c '${FMT}' -- "$P" 2>/dev/null`,
    list: (p: string): string => [
        `cd -- ${shellQuote(p)} || exit 1`,
        `stat -c '${FMT} %n' -- * .[!.]* ..?* 2>/dev/null`,
        'echo ---',
        `stat -L -c '${FMT} %n' -- * .[!.]* ..?* 2>/dev/null`,
        'exit 0',
    ].join('\n'),
    read: (p: string): string => `cat -- ${shellQuote(p)}`,
    /** stdin = the new content. Same steps as sftpOps.safeWriteFile. */
    write: (p: string, tmpName: string): string => [
        `P=${shellQuote(p)}`,
        `T=${shellQuote(posixPath.join(posixPath.dirname(p), tmpName))}`,
        // Writing through a symlink keeps the link
        'if [ -L "$P" ]; then cat > "$P" || exit 1; echo in-place; exit 0; fi',
        `M=$(stat -c %a -- "$P" 2>/dev/null)`,
        // Folder not writable but the file is: write in place
        'if [ -n "$M" ] && [ ! -w "$(dirname -- "$P")" ]; then cat > "$P" || exit 1; echo in-place; exit 0; fi',
        'cat > "$T" || { rm -f -- "$T"; exit 1; }',
        'if [ -n "$M" ]; then chmod "$M" "$T"; else chmod 644 "$T"; fi',
        'mv -f -- "$T" "$P" || { rm -f -- "$T"; exit 1; }',
        'echo atomic',
    ].join('\n'),
    exists: (p: string): string => `P=${shellQuote(p)}\n[ -e "$P" ] || [ -L "$P" ]`,
    mkdir: (p: string): string => `mkdir -- ${shellQuote(p)}`,
    remove: (p: string, recursive: boolean): string => [
        `P=${shellQuote(p)}`,
        '[ -e "$P" ] || [ -L "$P" ] || { echo "$P: No such file or directory" >&2; exit 1; }',
        recursive ? 'rm -rf -- "$P"' : 'if [ -d "$P" ] && [ ! -L "$P" ]; then rmdir -- "$P"; else rm -f -- "$P"; fi',
    ].join('\n'),
    rename: (from: string, to: string, overwrite: boolean): string => [
        `A=${shellQuote(from)}`,
        `B=${shellQuote(to)}`,
        overwrite ? 'mv -f -- "$A" "$B"' : '{ [ -e "$B" ] || [ -L "$B" ]; } && { echo "$B: File exists" >&2; exit 1; }\nmv -- "$A" "$B"',
    ].join('\n'),
    chmod: (p: string, mode: number): string => `chmod ${(mode & 0o7777).toString(8)} -- ${shellQuote(p)}`,
    realpath: (p: string): string => `P=${shellQuote(p)}\nif [ -d "$P" ]; then cd -- "$P" && pwd -P; else readlink -f -- "$P"; fi`,
    probe: `stat -c %f / >/dev/null && cat /dev/null && echo ${MARKER}`,
}

export class ShellRemoteFs implements RemoteFs {
    readonly kind: RemoteFs['kind'] = 'shell'

    constructor (protected readonly host: RemoteHost) { }

    /** True when the server runs our commands (a shell is allowed and stat -c works) */
    static async probe (host: RemoteHost): Promise<boolean> {
        try {
            const r = await host.exec(sh(scripts.probe), { maxBytes: 4096 })
            return r.code === 0 && r.stdout.toString().includes(MARKER)
        } catch {
            return false
        }
    }

    /** Runs a script on the server (overridden to run it through sudo) */
    protected exec (script: string, opts: { stdin?: Uint8Array, maxBytes: number }): Promise<ExecResult> {
        return this.host.exec(sh(script), opts)
    }

    protected async run (script: string, what: string, opts: { stdin?: Uint8Array, maxBytes?: number } = {}): Promise<Buffer> {
        const r = await this.exec(script, { maxBytes: opts.maxBytes ?? 64 * 1024 * 1024, stdin: opts.stdin })
        if (r.code !== 0) {
            throw shellError(r.stderr, what)
        }
        if (r.truncated) {
            throw Object.assign(new Error(t('{0}: the output was too large', what)), { code: SFTP_STATUS.FAILURE })
        }
        return r.stdout
    }

    async stat (p: string): Promise<RemoteStat> {
        const out = (await this.run(scripts.stat(p), p)).toString('utf8')
        const [own, target] = out.split(/\r?\n---\r?\n?/)
        const st = parseStatLine(own)
        if (!st) {
            throw shellError(`stat: unexpected output: ${own.slice(0, 80)}`, p)
        }
        return combineStat(st, target ? parseStatLine(target) : undefined)
    }

    async list (p: string): Promise<RemoteEntry[]> {
        return parseListOutput((await this.run(scripts.list(p), p)).toString('utf8'))
    }

    readFile (p: string): Promise<Buffer> {
        return this.run(scripts.read(p), p, { maxBytes: MAX_READ_BYTES })
    }

    async writeFile (p: string, data: Uint8Array): Promise<'atomic' | 'in-place'> {
        const tmp = `.${posixPath.basename(p)}.dari-${randomId().slice(0, 8)}.tmp`
        const out = (await this.run(scripts.write(p, tmp), p, { stdin: data })).toString().trim()
        return out.endsWith('in-place') ? 'in-place' : 'atomic'
    }

    async exists (p: string): Promise<boolean> {
        const r = await this.exec(scripts.exists(p), { maxBytes: 1024 })
        return r.code === 0
    }

    async mkdir (p: string): Promise<void> {
        await this.run(scripts.mkdir(p), p)
    }

    async remove (p: string, recursive: boolean): Promise<void> {
        await this.run(scripts.remove(p, recursive), p)
    }

    async rename (from: string, to: string, overwrite: boolean): Promise<void> {
        await this.run(scripts.rename(from, to, overwrite), from)
    }

    async chmod (p: string, mode: number): Promise<void> {
        await this.run(scripts.chmod(p, mode), p)
    }

    async realpath (p: string): Promise<string> {
        return (await this.run(scripts.realpath(p), p)).toString('utf8').trim()
    }
}
