/**
 * A fake `sudo` for the E2E test server (sudo for files, SFTP-36): the test user needs the password
 * SUDO_PASSWORD (`sudo -n` says a password is required), and the file scripts of the shell backend
 * run "as root" — answered in Node on the served folder, with uid 0, writing even files the test
 * user may not (read-only on Windows: the mode is lifted for the write and put back). A write to a
 * symbolic link is refused like the real script does (SEC-28).
 */
import * as fs from 'fs'
import * as path from 'path'
import type { ServerChannel } from 'ssh2'

export const SUDO_PASSWORD = 'sudo-secret'

function unquote (quoted: string): string {
    // shellQuote: '…' with '\'' for a quote
    return quoted.replace(/^'|'$/g, '').replace(/'\\''/g, '\'')
}

function shellVar (script: string, name: string): string {
    const m = new RegExp(`^${name}=((?:'[^']*'|\\\\')+)$`, 'm').exec(script)
    return m ? unquote(m[1]) : ''
}

function toFsPath (root: string, remote: string): string {
    const normalized = path.posix.normalize('/' + remote)
    return path.join(root, ...normalized.split('/').filter(Boolean))
}

function statLine (st: fs.Stats): string {
    return `${st.mode.toString(16)} ${st.size} ${Math.floor(st.mtimeMs / 1000)} 0 0`
}

/** Answers `sudo -n sh -c '…'` / `sudo -k -S -p '' sh -c '…'`; false for other commands */
export function handleSudoExec (command: string, stream: ServerChannel, root: string, events: string[], finish: (code: number) => void): boolean {
    const m = /^sudo (-n|-k -S -p '') sh -c ('(?:[^']|'\\'')*')$/s.exec(command)
    if (!m) {
        return false
    }
    const script = unquote(m[2])
    const chunks: Buffer[] = []
    stream.on('data', (d: Buffer) => chunks.push(d))
    stream.on('end', () => {
        let stdin = Buffer.concat(chunks)
        const fail = (msg: string, code = 1): void => {
            stream.stderr.write(msg)
            finish(code)
        }
        if (m[1] === '-n') {
            events.push('sudo:refused')
            fail('sudo: a password is required\n')
            return
        }
        const nl = stdin.indexOf(10)
        if ((nl < 0 ? stdin : stdin.subarray(0, nl)).toString('utf8') !== SUDO_PASSWORD) {
            events.push('sudo:wrong-password')
            fail('Sorry, try again.\nsudo: 1 incorrect password attempt\n')
            return
        }
        stdin = nl < 0 ? Buffer.alloc(0) : stdin.subarray(nl + 1)
        try {
            run(script, stdin)
        } catch (e) {
            const code = (e as NodeJS.ErrnoException).code
            fail(code === 'ENOENT' ? `${(e as Error).message}: No such file or directory\n` : `${(e as Error).message}\n`)
        }
    })
    const run = (script: string, stdin: Buffer): void => {
        const p = toFsPath(root, shellVar(script, 'P'))
        if (script.includes('DARI-SHELL-OK')) {
            events.push('sudo:probe')
            stream.write('DARI-SHELL-OK\n')
        } else if (script.includes('DARI-SUDO-INPUT')) {
            const nl = stdin.indexOf(10)
            if (stdin.subarray(0, nl).toString() !== 'DARI-SUDO-INPUT') {
                stream.stderr.write('dari: unexpected input before the file content\n')
                finish(98)
                return
            }
            const data = stdin.subarray(nl + 1)
            events.push(`sudo:write:${shellVar(script, 'P')}`)
            if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
                // SEC-28: a symbolic link is refused, with its target
                events.push(`sudo:symlink:${shellVar(script, 'P')}`)
                stream.write(`dari-symlink\n${fs.readlinkSync(p)}\n`)
                finish(97)
                return
            }
            if (fs.existsSync(p)) {
                const mode = fs.statSync(p).mode & 0o777
                fs.chmodSync(p, 0o666)
                fs.writeFileSync(p, data)
                fs.chmodSync(p, mode)
                stream.write('in-place\n')
            } else {
                fs.writeFileSync(p, data)
                stream.write('atomic\n')
            }
        } else if (/^cat -- '/m.test(script)) {
            const file = toFsPath(root, unquote(/^cat -- ('.*')$/m.exec(script)![1]))
            events.push(`sudo:read:${path.basename(file)}`)
            stream.write(fs.readFileSync(file))
        } else if (script.includes('echo ---') && /stat -c/.test(script) && !script.includes('cd --')) {
            events.push(`sudo:stat:${shellVar(script, 'P')}`)
            const st = fs.statSync(p)
            stream.write(`${statLine(st)}\n---\n${statLine(st)}\n`)
        } else if (script.includes('[ -e "$P" ]') && !script.includes('rm ')) {
            finish(fs.existsSync(p) ? 0 : 1)
            return
        } else {
            stream.stderr.write(`fake sudo: unsupported script\n${script}\n`)
            finish(1)
            return
        }
        finish(0)
    }
    return true
}
