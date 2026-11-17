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
 * and SELinux label stay as they are — like sudoedit.
 *
 * No `vscode` import (command builders, stdin and error classification are unit tested).
 */
import { posix as posixPath } from 'path'
import { randomId, shellQuote } from '../core/util'
import { t } from '../core/l10n'
import type { ExecResult } from '../ssh/connection'
import type { RemoteHost } from './remoteFs'
import { scripts as shellScripts, sh, SHELL_OK_MARKER, ShellRemoteFs } from './shellFs'
import { SFTP_STATUS } from './sftpOps'

export type SudoAuth = { kind: 'nopasswd' } | { kind: 'password', password: string }

export type SudoProblem = 'password' | 'wrong-password' | 'denied' | 'missing' | 'tty' | 'no-shell' | 'other'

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
        case 'other': return t('sudo failed')
    }
}

export class SudoError extends Error {
    readonly code = SFTP_STATUS.PERMISSION_DENIED

    constructor (readonly problem: SudoProblem, detail?: string) {
        super(`sudo: ${sudoProblemText(problem)}${detail ? ` (${detail})` : ''}`)
    }
}

export const sudoScripts = {
    /** stdin = header line + the new content (see the file comment) */
    write: (p: string, tmpName: string): string => [
        `IFS= read -r H || exit 98`,
        `[ "$H" = ${SUDO_INPUT_HEADER} ] || { echo 'dari: unexpected input before the file content' >&2; exit 98; }`,
        `P=${shellQuote(p)}`,
        `T=${shellQuote(posixPath.join(posixPath.dirname(p), tmpName))}`,
        'cat > "$T" || { rm -f -- "$T"; exit 1; }',
        // An existing file: overwrite it in place, keeping owner, group, mode, ACLs and labels
        'if [ -e "$P" ] && [ ! -d "$P" ]; then cat -- "$T" > "$P" || { rm -f -- "$T"; exit 1; }; rm -f -- "$T"; echo in-place; exit 0; fi',
        'chmod 644 "$T"',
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
        const tmp = `.${posixPath.basename(p)}.dari-${randomId().slice(0, 8)}.tmp`
        const out = (await this.run(sudoScripts.write(p, tmp), p, { stdin: data })).toString().trim()
        return out.endsWith('in-place') ? 'in-place' : 'atomic'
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
