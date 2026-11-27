/**
 * AI-02: which agent requests are dangerous. A dangerous request always asks the user, even on a
 * host in `allow` mode. The detection is conservative: when a command cannot be read for sure
 * (unbalanced quotes, a command name from a variable, a script piped into a shell) it counts as
 * dangerous. It reads the command text only; what a script file or a symlink does is not known.
 *
 * Reasons are translated: the approval dialog shows them.
 *
 * No vscode import.
 */
import * as path from 'path'
import { t } from '../core/l10n'
import { AgentRequest } from './contract'

/** Why the request is dangerous, or undefined when it is not */
export function dangerOf (request: AgentRequest): string | undefined {
    switch (request.access) {
        case 'read':
            return request.path ? secretFile(request.path) : undefined
        case 'exec':
            return request.detail?.trim() ? dangerousCommand(request.detail) : t('the full command was not given')
        case 'write':
            return dangerousWrite(request.summary, request.detail)
        default:
            return t('unknown kind of access')
    }
}

// ---------------------------------------------------------------- secret files

/** Folders whose files are keys or credentials (any depth below them) */
const SECRET_DIRS = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config\/gcloud|\.password-store)(\/|$)/
/** Files that hold passwords, keys or tokens, by name */
const SECRET_NAMES = /^(\.env(\..*)?|\.netrc|\.pgpass|\.my\.cnf|\.git-credentials|\.npmrc|\.pypirc|\.vault-token|credentials(\.json)?|secrets?\.(ya?ml|json|toml)|id_(rsa|dsa|ecdsa|ed25519)(_sk)?|ssh_host_\w+_key)$/i
/** Key stores and private keys, by extension */
const SECRET_EXTENSIONS = /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i
/** Password hashes, TLS private keys, a process's environment, root's shell history */
const SECRET_SYSTEM = /^(\/etc\/(g?shadow-?|security\/opasswd|ssl\/private(\/.*)?|letsencrypt\/(live|archive)\/.*)|\/proc\/[^/]+\/environ|\/root\/\.\w*_?history)$/

/**
 * Why reading `file` needs the user's yes: SSH and cloud keys, `.env` and other credential files,
 * private keys and key stores, password hashes, a process's environment. Public keys (`.pub`)
 * and listing a folder are fine. Read without a question, these would go straight to the
 * agent's model provider, so a prompt hidden in server output could ask for them.
 */
export function secretFile (file: string): string | undefined {
    const raw = file.trim()
    if (!raw) {
        return undefined
    }
    const p = raw.startsWith('/') ? path.posix.normalize(raw).replace(/(.)\/+$/, '$1') : raw
    const name = path.posix.basename(p)
    if (name.endsWith('.pub')) {
        return undefined
    }
    if (SECRET_DIRS.test(p) || SECRET_NAMES.test(name) || SECRET_EXTENSIONS.test(name) || SECRET_SYSTEM.test(p)) {
        return t('reads a file that may hold keys or passwords: {0}', raw)
    }
    return undefined
}

// ---------------------------------------------------------------- protected paths

const PROTECTED_DIRS = ['/etc', '/boot', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/usr', '/proc', '/sys', '/var/spool/cron']
/** Device files that are fine to write to */
const HARMLESS_DEVICES = /^\/dev\/(null|zero|full|random|urandom|stdin|stdout|stderr|tty|fd\/\d+|pts\/\d+|shm(\/.*)?)$/

/** Why writing to `file` is dangerous, or undefined */
export function protectedPath (file: string): string | undefined {
    const raw = file.trim()
    if (!raw) {
        return undefined
    }
    if (/(^|\/)\.ssh(\/|$)/.test(raw)) {
        return t('writes to SSH keys or settings: {0}', raw)
    }
    if (!raw.startsWith('/')) {
        return undefined
    }
    const p = path.posix.normalize(raw).replace(/(.)\/+$/, '$1')
    if (/(^|\/)\.ssh(\/|$)/.test(p)) {
        return t('writes to SSH keys or settings: {0}', raw)
    }
    if (p.startsWith('/dev/')) {
        return HARMLESS_DEVICES.test(p) ? undefined : t('writes to a device: {0}', raw)
    }
    if (p === '/' || PROTECTED_DIRS.some(dir => p === dir || p.startsWith(`${dir}/`))) {
        return t('writes to a protected path: {0}', raw)
    }
    return undefined
}

/** `/`, `/*` or a folder right under it (`/etc`, `/home/*`) */
function isTopLevel (file: string): boolean {
    if (!file.startsWith('/')) {
        return false
    }
    const p = path.posix.normalize(file).replace(/(.)\/+$/, '$1')
    return p === '/' || /^\/[^/]+(\/\*)?$/.test(p)
}

// ---------------------------------------------------------------- file writes

/** A file write: the path comes from the summary and the diff headers */
export function dangerousWrite (summary: string, detail: string | undefined): string | undefined {
    const candidates = new Set<string>()
    for (const token of summary.split(/[\s"'`()[\]{},]+/)) {
        if (token.includes('/') || token.startsWith('~')) {
            candidates.add(token)
        }
    }
    for (const line of (detail ?? '').split('\n')) {
        const header = /^(?:---|\+\+\+) (\S+)/.exec(line)
        if (!header || header[1] === '/dev/null') {
            continue
        }
        candidates.add(header[1])
        if (/^[ab]\//.test(header[1])) {
            candidates.add(`/${header[1].slice(2)}`)
        }
    }
    if (!candidates.size) {
        return t('could not tell which file is written')
    }
    for (const file of candidates) {
        const reason = protectedPath(file)
        if (reason) {
            return reason
        }
        if (!file.startsWith('/') && !file.startsWith('~') && path.posix.normalize(file).startsWith('..')) {
            return t('writes outside the folder it names: {0}', file)
        }
    }
    return undefined
}

// ---------------------------------------------------------------- commands

/** How deep `$( … )`, `bash -c` and the like are followed */
const MAX_DEPTH = 6

/** Why running `command` is dangerous, or undefined */
export function dangerousCommand (command: string): string | undefined {
    return checkText(command, 0)
}

function checkText (text: string, depth: number): string | undefined {
    if (depth > MAX_DEPTH) {
        return t('could not read the command')
    }
    const raw = checkRawText(text)
    if (raw) {
        return raw
    }
    const parsed = parseShell(text)
    if (!parsed) {
        return t('could not read the command')
    }
    for (const target of parsed.redirects) {
        if (target.startsWith('$')) {
            return t('writes to a file named by a variable')
        }
        const reason = protectedPath(target)
        if (reason) {
            return reason
        }
    }
    for (const simple of parsed.commands) {
        const reason = checkCommand(simple.words, simple.piped, depth)
        if (reason) {
            return reason
        }
    }
    for (const nested of parsed.nested) {
        const reason = checkText(nested, depth + 1)
        if (reason) {
            return reason
        }
    }
    return undefined
}

/** Patterns read on the whole text, quotes and all (SQL in `mysql -e "…"`, the fork bomb) */
function checkRawText (text: string): string | undefined {
    if (/(\S+)\s*\(\)\s*\{[^}]*\1\s*\|\s*\1/.test(text)) {
        return t('starts processes without end (fork bomb)')
    }
    if (/\bdrop\s+(database|schema|table|user)\b/i.test(text) || /\btruncate\b/i.test(text)
        || /\bflush(all|db)\b/i.test(text) || /\bdropDatabase\s*\(/.test(text)
        || /\bdelete\s+from\s+[\w.`"[\]]+\s*(;|$|'|")/im.test(text)) {
        return t('drops or empties a database, a table or a file')
    }
    return undefined
}

// ---------------------------------------------------------------- shell parsing

interface SimpleCommand {
    words: string[]
    /** Its input comes from a pipe */
    piped: boolean
}

interface ParsedShell {
    commands: SimpleCommand[]
    /** Targets of `>`, `>>`, `>|`, `&>` */
    redirects: string[]
    /** `$( … )`, `` ` … ` ``, `<( … )`: commands of their own */
    nested: string[]
}

/** Index of the `)` that closes the `(` before `start`, or -1 */
function closingParen (s: string, start: number): number {
    let depth = 1
    for (let i = start; i < s.length; i++) {
        const c = s[i]
        if (c === '\\') {
            i++
        } else if (c === '\'') {
            const end = s.indexOf('\'', i + 1)
            if (end < 0) {
                return -1
            }
            i = end
        } else if (c === '"') {
            const end = closingQuote(s, i + 1)
            if (end < 0) {
                return -1
            }
            i = end
        } else if (c === '(') {
            depth++
        } else if (c === ')') {
            depth--
            if (depth === 0) {
                return i
            }
        }
    }
    return -1
}

/** Index of the `"` that ends a double-quoted string starting at `start`, or -1 */
function closingQuote (s: string, start: number): number {
    for (let i = start; i < s.length; i++) {
        if (s[i] === '\\') {
            i++
        } else if (s[i] === '"') {
            return i
        }
    }
    return -1
}

/** Index of the closing backtick, or -1 */
function closingBacktick (s: string, start: number): number {
    for (let i = start; i < s.length; i++) {
        if (s[i] === '\\') {
            i++
        } else if (s[i] === '`') {
            return i
        }
    }
    return -1
}

/**
 * A small reader of POSIX shell text: words with quotes removed, split into simple commands at
 * `;`, `&`, `|`, `&&`, `||`, newlines and parentheses. Undefined when it cannot be read.
 */
export function parseShell (text: string): ParsedShell | undefined {
    const result: ParsedShell = { commands: [], redirects: [], nested: [] }
    let words: string[] = []
    let word: string | undefined
    let redirect: 'out' | 'in' | undefined
    let piped = false

    const endWord = (): void => {
        if (word === undefined) {
            return
        }
        if (redirect === 'out') {
            if (!/^(\d+|-)$/.test(word)) {
                result.redirects.push(word)
            }
        } else if (redirect !== 'in') {
            words.push(word)
        }
        redirect = undefined
        word = undefined
    }
    const endCommand = (nextPiped: boolean): void => {
        endWord()
        if (words.length) {
            result.commands.push({ words, piped })
        }
        words = []
        piped = nextPiped
    }
    const add = (s: string): void => {
        word = (word ?? '') + s
    }

    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        const next = text[i + 1]
        if (c === '\\') {
            if (next === '\n') {
                i++
            } else if (next !== undefined) {
                add(next)
                i++
            }
        } else if (c === '\'') {
            const end = text.indexOf('\'', i + 1)
            if (end < 0) {
                return undefined
            }
            add(text.slice(i + 1, end))
            i = end
        } else if (c === '"') {
            const end = closingQuote(text, i + 1)
            if (end < 0) {
                return undefined
            }
            const inner = text.slice(i + 1, end)
            // Commands inside double quotes still run
            if (!collectNested(inner, result.nested)) {
                return undefined
            }
            add(inner.replace(/\\(["\\$`])/g, '$1'))
            i = end
        } else if (c === '$' && next === '(') {
            if (text[i + 2] === '(') {
                // $(( arithmetic ))
                const end = closingParen(text, i + 3)
                if (end < 0) {
                    return undefined
                }
                add('$((…))')
                i = end + (text[end + 1] === ')' ? 1 : 0)
                continue
            }
            const end = closingParen(text, i + 2)
            if (end < 0) {
                return undefined
            }
            result.nested.push(text.slice(i + 2, end))
            add('$(…)')
            i = end
        } else if (c === '`') {
            const end = closingBacktick(text, i + 1)
            if (end < 0) {
                return undefined
            }
            result.nested.push(text.slice(i + 1, end))
            add('$(…)')
            i = end
        } else if ((c === '<' || c === '>') && next === '(') {
            const end = closingParen(text, i + 2)
            if (end < 0) {
                return undefined
            }
            result.nested.push(text.slice(i + 2, end))
            add('/dev/fd/63')
            i = end
        } else if (c === '>' || (c === '&' && next === '>')) {
            if (word !== undefined && /^\d+$/.test(word)) {
                word = undefined
            }
            endWord()
            let j = i + 1
            while (text[j] === '>' || text[j] === '|' || text[j] === '&') {
                j++
            }
            i = j - 1
            redirect = 'out'
        } else if (c === '<') {
            if (word !== undefined && /^\d+$/.test(word)) {
                word = undefined
            }
            endWord()
            let j = i + 1
            while (text[j] === '<' || text[j] === '-' || text[j] === '&') {
                j++
            }
            i = j - 1
            redirect = 'in'
        } else if (c === '#' && word === undefined) {
            const end = text.indexOf('\n', i)
            i = end < 0 ? text.length : end - 1
        } else if (c === ' ' || c === '\t' || c === '\r') {
            endWord()
        } else if (c === '|') {
            if (next === '|') {
                endCommand(false)
                i++
            } else {
                endCommand(true)
                if (next === '&') {
                    i++
                }
            }
        } else if (c === '&') {
            endCommand(false)
            if (next === '&') {
                i++
            }
        } else if (c === ';' || c === '\n' || c === '(' || c === ')') {
            endCommand(false)
            if (c === ';' && next === ';') {
                i++
            }
        } else {
            add(c)
        }
    }
    endCommand(false)
    return result
}

/** `$( … )` and backticks inside a double-quoted string; false when they cannot be read */
function collectNested (inner: string, nested: string[]): boolean {
    for (let i = 0; i < inner.length; i++) {
        if (inner[i] === '\\') {
            i++
        } else if (inner[i] === '$' && inner[i + 1] === '(') {
            const end = closingParen(inner, i + 2)
            if (end < 0) {
                return false
            }
            if (inner[i + 2] !== '(') {
                nested.push(inner.slice(i + 2, end))
            }
            i = end
        } else if (inner[i] === '`') {
            const end = closingBacktick(inner, i + 1)
            if (end < 0) {
                return false
            }
            nested.push(inner.slice(i + 1, end))
            i = end
        }
    }
    return true
}

// ---------------------------------------------------------------- simple commands

/** Commands that run the command after them; `value` lists options that take a value */
const WRAPPERS: Record<string, { value?: string[], positional?: number }> = {
    sudo: { value: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--role', '--type', '--other-user', '--command-timeout'] },
    doas: { value: ['-u', '-C'] },
    env: { value: ['-u', '-C', '--unset', '--chdir'] },
    nohup: {},
    time: { value: ['-f', '-o', '--format', '--output'] },
    nice: { value: ['-n', '--adjustment'] },
    ionice: { value: ['-c', '-n', '-p', '--class', '--classdata'] },
    timeout: { value: ['-s', '-k', '--signal', '--kill-after'], positional: 1 },
    stdbuf: { value: ['-i', '-o', '-e'] },
    setsid: {},
    command: {},
    builtin: {},
    exec: { value: ['-a'] },
    xargs: { value: ['-a', '-d', '-E', '-e', '-I', '-i', '-L', '-l', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--replace'] },
    chroot: { value: ['--userspec', '--groups'], positional: 1 },
    flock: { value: ['-w', '-E', '--timeout', '--conflict-exit-code'], positional: 1 },
    watch: { value: ['-n', '-d', '--interval'] },
    unbuffer: {},
    busybox: {},
    taskset: { positional: 1 },
    chrt: { positional: 1 },
    caffeinate: {},
}
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'function'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'csh', 'tcsh'])
const INTERPRETERS = new Set(['python', 'python2', 'python3', 'perl', 'ruby', 'node', 'php'])
const POWER = new Set(['shutdown', 'reboot', 'halt', 'poweroff'])
const DISK = new Set(['mke2fs', 'mkswap', 'mkdosfs', 'mkntfs', 'mkexfatfs', 'wipefs', 'shred', 'blkdiscard', 'pvremove', 'vgremove', 'lvremove', 'cfdisk'])
const PARTITIONERS = new Set(['fdisk', 'sfdisk', 'gdisk', 'sgdisk', 'parted'])
const FIREWALLS = new Set(['iptables', 'ip6tables', 'iptables-legacy', 'ip6tables-legacy', 'iptables-nft', 'ip6tables-nft', 'ebtables', 'arptables'])
const ACCOUNTS = new Set(['userdel', 'deluser', 'groupdel', 'delgroup', 'passwd', 'chpasswd', 'chage', 'visudo'])
/** Units whose stop locks the user out (SSH, network, the system bus) */
const CRITICAL_UNIT = /^(sshd?|openssh|network|NetworkManager|systemd-networkd|dbus)/i
const SYSTEM_PROCESS = /^(sshd?|systemd|init|dbus-daemon|NetworkManager|systemd-networkd)$/
/** Commands that copy into their last argument */
const COPIERS = new Set(['cp', 'install', 'ln', 'rsync', 'scp'])

function base (word: string): string {
    return path.posix.basename(word.replace(/^\\/, ''))
}

/** Single-letter flags given as `-abc` (not `--long`) */
function shortFlags (args: readonly string[]): Set<string> {
    const flags = new Set<string>()
    for (const a of args) {
        if (a === '--') {
            break
        }
        if (/^-[A-Za-z]+$/.test(a)) {
            for (const f of a.slice(1)) {
                flags.add(f)
            }
        }
    }
    return flags
}

/** Arguments that are not options (everything after `--` counts) */
function positionals (args: readonly string[], valueOptions: readonly string[] = []): string[] {
    const out: string[] = []
    let options = true
    for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (options && a === '--') {
            options = false
        } else if (options && a.startsWith('-') && a !== '-') {
            if (valueOptions.includes(a)) {
                i++
            }
        } else {
            out.push(a)
        }
    }
    return out
}

/** Drops shell keywords, `VAR=value` and wrappers such as sudo; returns the command that runs */
function unwrap (words: readonly string[]): string[] {
    let rest = [...words]
    for (let guard = 0; guard < 20 && rest.length; guard++) {
        const first = rest[0]
        if (KEYWORDS.has(first) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
            rest = rest.slice(1)
            continue
        }
        const wrapper = WRAPPERS[base(first)]
        if (!wrapper) {
            break
        }
        let i = 1
        while (i < rest.length) {
            const a = rest[i]
            if (a === '--') {
                i++
                break
            }
            if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a) || !a.startsWith('-')) {
                break
            }
            i += wrapper.value?.includes(a) ? 2 : 1
        }
        rest = rest.slice(i)
        // env's VAR=value, timeout's duration, chroot's folder
        while (rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) {
            rest = rest.slice(1)
        }
        rest = rest.slice(Math.min(wrapper.positional ?? 0, rest.length))
    }
    return rest
}

function checkCommand (words: readonly string[], piped: boolean, depth: number): string | undefined {
    const argv = unwrap(words)
    if (!argv.length) {
        return undefined
    }
    if (argv[0].startsWith('$')) {
        return t('runs a command whose name comes from a variable')
    }
    const name = base(argv[0])
    const args = argv.slice(1)
    const flags = shortFlags(args)
    const pos = positionals(args)

    const deletes = t('deletes files and folders recursively')
    const power = t('shuts down or restarts the server')
    const disk = t('formats, partitions or wipes a disk')
    const firewall = t('clears or replaces the firewall rules')
    const lockout = t('stops the SSH service or the network')
    const accounts = t('changes user accounts, passwords or sudo rules')

    if (name === 'rm') {
        if (flags.has('r') || flags.has('R') || args.includes('--recursive') || args.includes('--no-preserve-root')) {
            return deletes
        }
        return firstProtected(pos)
    }
    if (name === 'find') {
        if (args.includes('-delete')) {
            return deletes
        }
        const exec = args.findIndex(a => ['-exec', '-execdir', '-ok', '-okdir'].includes(a))
        if (exec >= 0) {
            const end = args.findIndex((a, i) => i > exec && (a === ';' || a === '+'))
            return checkCommand(args.slice(exec + 1, end < 0 ? undefined : end), false, depth)
        }
        return undefined
    }
    if (POWER.has(name)) {
        return power
    }
    if ((name === 'init' || name === 'telinit') && pos.some(p => /^[016sS]$|^(single|rescue|emergency)$/.test(p))) {
        return power
    }
    if (name.startsWith('mkfs') || DISK.has(name)) {
        return disk
    }
    if (PARTITIONERS.has(name)) {
        const lists = args.some(a => a === '-l' || a === '--list' || a === '-p' || a === '--print') || pos.includes('print')
        return lists ? undefined : disk
    }
    if (name === 'zpool' && (pos[0] === 'destroy' || pos[0] === 'labelclear')) {
        return disk
    }
    if (name === 'dd') {
        return args.some(a => a.startsWith('of=')) ? t('writes raw data with dd') : undefined
    }
    if (['chmod', 'chown', 'chgrp', 'setfacl', 'chattr'].includes(name)) {
        const recursive = flags.has('R') || args.includes('--recursive')
        if (recursive && pos.some(isTopLevel)) {
            return t('changes owner or permissions of a system folder recursively')
        }
        return firstProtected(pos)
    }
    if (FIREWALLS.has(name)) {
        const clears = args.some(a => ['-F', '--flush', '-X', '--delete-chain', '-P', '--policy'].includes(a)
            || /^-[A-Za-z]*[FXP]$/.test(a) || a.startsWith('--flush') || a.startsWith('--policy'))
        return clears ? firewall : undefined
    }
    if (/^(ip6?tables|ebtables|arptables)(-legacy|-nft)?-restore$/.test(name)) {
        return firewall
    }
    if (name === 'nft') {
        return pos.includes('flush') || pos.includes('delete') || flags.has('f') || args.includes('--file') ? firewall : undefined
    }
    if (name === 'ufw') {
        return pos.includes('disable') || pos.includes('reset') ? firewall : undefined
    }
    if (name === 'firewall-cmd') {
        return args.includes('--panic-on') ? firewall : undefined
    }
    if (ACCOUNTS.has(name)) {
        return accounts
    }
    if (name === 'usermod') {
        return args.some(a => ['-L', '--lock', '-p', '--password', '-e', '--expiredate', '-s', '--shell'].includes(a)) || /[Lpes]/.test([...flags].join(''))
            ? accounts
            : undefined
    }
    if (name === 'kill') {
        return killsSystem(args)
    }
    if (name === 'pkill' || name === 'killall' || name === 'killall5') {
        return name === 'killall5' || pos.some(p => SYSTEM_PROCESS.test(p)) ? t('ends a system process') : undefined
    }
    if (name === 'systemctl') {
        const [action, ...units] = positionals(args, ['-H', '-M', '-p', '-t', '-s', '-n', '-o', '--host', '--machine', '--property', '--type', '--signal', '--lines', '--output', '--state', '--root', '--kill-whom', '--job-mode'])
        if (['reboot', 'poweroff', 'halt', 'kexec', 'soft-reboot', 'rescue', 'emergency', 'isolate', 'default', 'suspend', 'hibernate', 'hybrid-sleep'].includes(action)) {
            return power
        }
        if (['stop', 'disable', 'mask', 'kill'].includes(action) && units.some(u => CRITICAL_UNIT.test(u))) {
            return lockout
        }
        if (['restart', 'try-restart', 'reload-or-restart'].includes(action) && units.some(u => /^network/i.test(u))) {
            return lockout
        }
        return undefined
    }
    if (name === 'service') {
        return CRITICAL_UNIT.test(pos[0] ?? '') && ['stop', 'restart'].includes(pos[1]) ? lockout : undefined
    }
    if (name === 'ifdown') {
        return lockout
    }
    if (name === 'ip') {
        const down = pos.includes('link') && pos.includes('down')
        const flush = (pos.includes('addr') || pos.includes('address') || pos.includes('route')) && (pos.includes('flush') || pos.includes('del') || pos.includes('delete'))
        return down || flush ? lockout : undefined
    }
    if (name === 'nmcli') {
        return pos.some(p => ['down', 'off', 'delete'].includes(p)) ? lockout : undefined
    }
    if (name === 'crontab') {
        return flags.has('r') ? t('removes all cron jobs') : undefined
    }
    if (['apt', 'apt-get', 'aptitude', 'yum', 'dnf', 'microdnf', 'zypper', 'snap'].includes(name)) {
        return pos.some(p => ['remove', 'purge', 'autoremove', 'erase', 'rm'].includes(p)) ? t('removes packages') : undefined
    }
    if ((name === 'pacman' && args.some(a => /^-R/.test(a))) || (name === 'apk' && pos[0] === 'del')
        || (name === 'rpm' && (flags.has('e') || args.includes('--erase')))
        || (name === 'dpkg' && (flags.has('r') || flags.has('P') || args.includes('--remove') || args.includes('--purge')))) {
        return t('removes packages')
    }
    if ((name === 'docker' || name === 'podman') && (pos.includes('prune') || (pos[0] === 'volume' && (pos[1] === 'rm' || pos[1] === 'remove')))) {
        return t('deletes container data')
    }
    if (name === 'dropdb' || (name === 'mysqladmin' && pos.includes('drop'))) {
        return t('drops or empties a database, a table or a file')
    }
    if (name === 'tee') {
        return firstProtected(pos)
    }
    if (name === 'mv') {
        return firstProtected(pos)
    }
    if (COPIERS.has(name)) {
        return pos.length > 1 ? firstProtected(pos.slice(-1)) : undefined
    }
    if ((name === 'sed' || name === 'perl') && args.some(a => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) {
        return firstProtected(pos)
    }
    if (name === 'curl' || name === 'wget') {
        const out = args.findIndex(a => ['-o', '-O', '--output', '--output-document'].includes(a))
        const value = out >= 0 ? args[out + 1] : args.find(a => /^--output(-document)?=/.test(a))?.replace(/^[^=]*=/, '')
        return value ? protectedPath(value) : undefined
    }
    if (name === 'eval') {
        const code = args.join(' ')
        return code.includes('$') ? t('runs commands built while it runs') : checkText(code, depth + 1)
    }
    if (SHELLS.has(name) || name === 'su' || name === 'runuser') {
        const c = args.findIndex(a => /^-[A-Za-z]*c$/.test(a) || a === '--command')
        if (c >= 0) {
            return args[c + 1] === undefined ? undefined : checkText(args[c + 1], depth + 1)
        }
        const inline = args.find(a => a.startsWith('--command='))
        if (inline) {
            return checkText(inline.slice('--command='.length), depth + 1)
        }
        if (piped && SHELLS.has(name)) {
            return t('runs commands it reads from a pipe')
        }
        return undefined
    }
    if (INTERPRETERS.has(name.replace(/[\d.]+$/, '')) || INTERPRETERS.has(name)) {
        const hasCode = args.some(a => /^-[A-Za-z]*[ce]$/.test(a))
        if (piped && !hasCode && (pos.length === 0 || pos[0] === '-')) {
            return t('runs commands it reads from a pipe')
        }
        return undefined
    }
    if (name === 'ssh') {
        const values = ['-p', '-i', '-l', '-o', '-J', '-F', '-L', '-R', '-D', '-b', '-c', '-E', '-e', '-I', '-m', '-O', '-Q', '-S', '-W', '-w', '-B']
        let i = 0
        while (i < args.length && args[i].startsWith('-') && args[i] !== '--') {
            i += values.includes(args[i]) ? 2 : 1
        }
        if (args[i] === '--') {
            i++
        }
        // args[i] is the destination, the rest the remote command
        return args.length > i + 1 ? checkText(args.slice(i + 1).join(' '), depth + 1) : undefined
    }
    return undefined
}

function firstProtected (files: readonly string[]): string | undefined {
    for (const file of files) {
        const reason = protectedPath(file)
        if (reason) {
            return reason
        }
    }
    return undefined
}

/** `kill` aimed at PID 1, every process (-1) or a process group */
function killsSystem (args: readonly string[]): string | undefined {
    let rest = [...args]
    if (rest[0] === '-l' || rest[0] === '-L' || rest[0] === '--list') {
        return undefined
    }
    if (rest[0] === '-s' || rest[0] === '-n' || rest[0] === '--signal') {
        rest = rest.slice(2)
    } else if (rest.length > 1 && rest[0].startsWith('-') && rest[0] !== '--') {
        rest = rest.slice(1)
    }
    if (rest[0] === '--') {
        rest = rest.slice(1)
    }
    return rest.some(pid => pid === '1' || /^-\d+$/.test(pid)) ? t('ends PID 1 or every process') : undefined
}
