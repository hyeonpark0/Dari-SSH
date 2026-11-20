/**
 * SFTP-36: files that need root, through the server's own `sudo` — nothing is installed. The
 * shell-command backend (SFTP-35) runs its scripts as `sudo sh -c '…'`:
 *
 * - passwordless sudo: `sudo -n sh -c '…'`
 * - with a password: `sudo -k -S -p '' sh -c '…'` and the password as the first line of stdin.
 *   `-k` makes sudo read it every time (each exec channel is a new session, so sudo has no cached
 *   credentials anyway — and one that did would leave the line unread).
 *
 * Writes send the file content after a header line, and the script checks the header before it
 * touches the file: when sudo did not read the password line, the script sees it instead of the
 * header and stops, so a password can never end up in a file. An existing file is overwritten in
 * place (from a temp copy, once the content arrived completely), so its owner, group, mode, ACLs
 * and SELinux label stay as they are — like sudoedit. Like sudoedit, it never writes through a
 * symbolic link (SEC-28, see sudoScripts.write).
 *
 * No `vscode` import (command builders, stdin and error classification are unit tested).
 */
import { posix as posixPath } from 'path'
import { shellQuote } from '../core/util'
import { t } from '../core/l10n'
import type { ExecResult } from '../ssh/connection'
import type { RemoteHost } from './remoteFs'
import { scripts as shellScripts, sh, shellError, SHELL_OK_MARKER, ShellRemoteFs } from './shellFs'
import { SFTP_STATUS } from './sftpOps'

export type SudoAuth = { kind: 'nopasswd' } | { kind: 'password', password: string }

export type SudoProblem = 'password' | 'wrong-password' | 'denied' | 'missing' | 'tty' | 'no-shell' | 'symlink' | 'other'

/** The line a write sends before the file content */
export const SUDO_INPUT_HEADER = 'DARI-SUDO-INPUT'

/** `sudo … sh -c '<script>'` */
export function sudoCommand (script: string, auth: SudoAuth): string {
    return auth.kind === 'nopasswd' ? `sudo -n ${sh(script)}` : `sudo -k -S -p '' ${sh(script)}`
}

/** stdin for a sudo command: the password line (password mode), then the header and the data */
export function sudoStdin (auth: SudoAuth, data?: Uint8Array): Uint8Array | undefined {
    const parts: Buffer[] = []
    if (auth.kind === 'password') {
        parts.push(Buffer.from(auth.password + '\n', 'utf8'))
    }
    if (data) {
        parts.push(Buffer.from(SUDO_INPUT_HEADER + '\n'), Buffer.from(data))
    }
    return parts.length ? Buffer.concat(parts) : undefined
}

/** A password sudo can read from one line */
export function usablePassword (password: string): boolean {
    return password.length > 0 && !/[\r\n]/.test(password)
}

/** Why a sudo command failed, from sudo's own messages */
export function classifySudoFailure (code: number | null, stderr: string): SudoProblem {
    if (/incorrect password|Sorry, try again|no password was provided|Authentication failure/i.test(stderr)) {
        return 'wrong-password'
    }
    if (/must have a tty|requiretty/i.test(stderr)) {
        return 'tty'
    }
    if (/a password is required|a terminal is required/i.test(stderr)) {
        return 'password'
    }
    if (/not in the sudoers|not allowed to (execute|run)|may not run sudo/i.test(stderr)) {
        return 'denied'
    }
    if (code === 127 || /sudo: (command )?not found/i.test(stderr)) {
        return 'missing'
    }
    return 'other'
}

/** sudo's own refusal (not an error of the command it ran) */
function sudoRefused (code: number | null, stderr: string): SudoProblem | undefined {
    if (code === 0) {
        return undefined
    }
    const problem = classifySudoFailure(code, stderr)
    return problem === 'other' ? undefined : problem
}

export function sudoProblemText (problem: SudoProblem): string {
    switch (problem) {
        case 'password': return t('sudo needs a password')
        case 'wrong-password': return t('sudo did not accept the password')
        case 'denied': return t('this account may not use sudo')
        case 'missing': return t('the server has no sudo')
        case 'tty': return t('sudo on this server only runs in a terminal (requiretty)')
        case 'no-shell': return t('the server cannot run the file commands (sh, stat -c, cat) through sudo')
        case 'symlink': return t('the file is a symbolic link')
        case 'other': return t('sudo failed')
    }
}

export class SudoError extends Error {
    readonly code = SFTP_STATUS.PERMISSION_DENIED

    constructor (readonly problem: SudoProblem, detail?: string) {
        super(`sudo: ${sudoProblemText(problem)}${detail ? ` (${detail})` : ''}`)
    }
}

/** SEC-28: a sudo save refused because the file is a symbolic link (root would write to its target) */
export class SudoSymlinkError extends SudoError {
    /** The target as an absolute path ('' when the server could not read it) */
    readonly target: string

    constructor (readonly link: string, target: string) {
        super('symlink')
        this.target = target && posixPath.resolve(posixPath.dirname(link), target)
        this.message = this.target
            ? t('{0} is a symbolic link to {1}. sudo for files does not save through links; open {1} instead.', link, this.target)
            : t('{0} is a symbolic link. sudo for files does not save through links; open its target instead.', link)
    }
}

/** SEC-28: exit code and first stdout line of a write refused because the file is a symbolic link */
export const SUDO_SYMLINK_EXIT = 97
export const SUDO_SYMLINK_MARKER = 'dari-symlink'

/**
 * The link's target when a sudo write was refused because the file is a symbolic link (SEC-28);
 * '' when the server could not read the target, undefined for any other result
 */
export function symlinkRefusal (code: number | null, stdout: Uint8Array | string): string | undefined {
    const text = Buffer.from(stdout).toString('utf8')
    if (code !== SUDO_SYMLINK_EXIT || !text.startsWith(SUDO_SYMLINK_MARKER + '\n')) {
        return undefined
    }
    return text.slice(SUDO_SYMLINK_MARKER.length + 1).replace(/\n$/, '')
}

export const sudoScripts = {
    /**
     * stdin = header line + the new content (see the file comment).
     *
     * SEC-28: root never writes through a symbolic link, and never through a name someone else
     * could have prepared. Whoever may write to the file's folder can replace the file or the temp
     * file with a link (to /etc/sudoers, say) between opening and saving:
     * - the file: a symbolic link is refused (like sudoedit), with its target on stdout. GNU dd
     *   (`oflag=nofollow`) also refuses a link swapped in after that check; BusyBox dd has no
     *   nofollow, so there the check runs right before the write.
     * - the temp file: its name comes from the server's random source (the script itself is visible
     *   in `ps`), and it is created and written in one exclusive open (`set -C`), so an existing
     *   file or link is never written through. The copy of an existing file waits in /tmp, where
     *   the sticky bit keeps others from replacing root's file before it is read back.
     */
    write: (p: string): string => [
        `IFS= read -r H || exit 98`,
        `[ "$H" = ${SUDO_INPUT_HEADER} ] || { echo 'dari: unexpected input before the file content' >&2; exit 98; }`,
        `P=${shellQuote(p)}`,
        'R=$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -cd 0-9a-f)',
        '[ ${#R} -eq 16 ] || R=$(mktemp -u XXXXXXXXXXXX 2>/dev/null | tr -cd 0-9A-Za-z)',
        `[ \${#R} -ge 12 ] || { echo 'dari: no random name for the temp file (od or mktemp is needed)' >&2; exit 1; }`,
        // An existing file is overwritten in place; a new one is renamed into place (atomic)
        'if [ -e "$P" ] || [ -L "$P" ]; then',
        '  K=in-place; umask 077',
        `  if [ -d /tmp ] && [ -k /tmp ]; then T=/tmp/.dari-sudo-$R; else T=${shellQuote(posixPath.join(posixPath.dirname(p), `.${posixPath.basename(p)}.dari-`))}$R.tmp; fi`,
        'else',
        `  K=new; umask 022; T=${shellQuote(posixPath.join(posixPath.dirname(p), `.${posixPath.basename(p)}.dari-`))}$R.tmp`,
        'fi',
        `if [ -e "$T" ] || [ -L "$T" ]; then echo "dari: $T already exists" >&2; exit 1; fi`,
        '( set -C; cat > "$T" ) || { rm -f -- "$T"; exit 1; }',
        'if [ $K = in-place ]; then',
        '  if dd if=/dev/null of=/dev/null oflag=nofollow conv=nocreat 2>/dev/null; then N=1; else N=; fi',
        `  if [ -L "$P" ]; then rm -f -- "$T"; echo ${SUDO_SYMLINK_MARKER}; readlink -- "$P" 2>/dev/null; exit ${SUDO_SYMLINK_EXIT}; fi`,
        `  if [ ! -e "$P" ] || [ -d "$P" ]; then rm -f -- "$T"; echo "dari: $P was removed or replaced while saving" >&2; exit 1; fi`,
        // Overwrite in place, keeping owner, group, mode, ACLs and labels
        '  if [ -n "$N" ]; then',
        '    E=$(dd if="$T" of="$P" bs=65536 oflag=nofollow conv=nocreat 2>&1) || { echo "$E" >&2; rm -f -- "$T"; exit 1; }',
        '  else',
        '    cat -- "$T" > "$P" || { rm -f -- "$T"; exit 1; }',
        '  fi',
        '  rm -f -- "$T"; echo in-place; exit 0',
        'fi',
        // rename() replaces a link at "$P" itself, it never writes through it
        'mv -f -- "$T" "$P" || { rm -f -- "$T"; exit 1; }',
        'echo atomic',
    ].join('\n'),
}

/** The shell-command backend, run through sudo */
export class SudoRemoteFs extends ShellRemoteFs {
    override readonly kind = 'sudo'

    constructor (host: RemoteHost, private readonly auth: SudoAuth) {
        super(host)
    }

    protected override async exec (script: string, opts: { stdin?: Uint8Array, maxBytes: number }): Promise<ExecResult> {
        const r = await this.host.exec(sudoCommand(script, this.auth), { maxBytes: opts.maxBytes, stdin: sudoStdin(this.auth, opts.stdin) })
        const refused = sudoRefused(r.code, r.stderr)
        if (refused) {
            throw new SudoError(refused, r.stderr.trim().split(/\r?\n/).pop())
        }
        return r
    }

    override async writeFile (p: string, data: Uint8Array): Promise<'atomic' | 'in-place'> {
        const r = await this.exec(sudoScripts.write(p), { stdin: data, maxBytes: 64 * 1024 })
        const target = symlinkRefusal(r.code, r.stdout)
        if (target !== undefined) {
            throw new SudoSymlinkError(p, target)
        }
        if (r.code !== 0) {
            throw shellError(r.stderr, p)
        }
        return r.stdout.toString().trim().endsWith('in-place') ? 'in-place' : 'atomic'
    }
}

/**
 * Can this account use sudo for files? Passwordless first; then with `password`, if given.
 * Also checks that the file commands run (stat -c), like the shell backend's own probe.
 */
export async function probeSudo (host: RemoteHost, password?: string): Promise<{ ok: true, auth: SudoAuth } | { ok: false, problem: SudoProblem }> {
    const attempt = async (auth: SudoAuth): Promise<{ ok: true, auth: SudoAuth } | { ok: false, problem: SudoProblem }> => {
        let r: ExecResult
        try {
            r = await host.exec(sudoCommand(shellScripts.probe, auth), { maxBytes: 4096, stdin: sudoStdin(auth) })
        } catch {
            return { ok: false, problem: 'other' }
        }
        if (r.code === 0 && r.stdout.toString().includes(SHELL_OK_MARKER)) {
            return { ok: true, auth }
        }
        return { ok: false, problem: sudoRefused(r.code, r.stderr) ?? 'no-shell' }
    }
    const plain = await attempt({ kind: 'nopasswd' })
    if (plain.ok || plain.problem !== 'password' || password === undefined) {
        return plain
    }
    if (!usablePassword(password)) {
        return { ok: false, problem: 'wrong-password' }
    }
    return attempt({ kind: 'password', password })
}
