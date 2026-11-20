/**
 * How a connection reaches the server when it is not a direct TCP connection:
 * through jump hosts (CONN-02/03) or a ProxyCommand (CONN-04).
 */
import { spawn, ChildProcess } from 'child_process'
import { Duplex } from 'stream'
import { parse as parseShell } from 'shell-quote'
import { t } from '../core/l10n'
import { HostProfile, PROFILE_DEFAULTS } from '../config/profile'
import { parseQuickConnect } from '../config/quickConnect'

/**
 * Resolves a profile's jump chain, first hop first. A hop's own jump hosts come before it,
 * so `A → B(jumpHost: X)` connects X, then B, then A (like OpenSSH reading the bastion's config).
 *
 * `lookup` finds a host by id or name; anything else is parsed as `user@host:port`.
 */
export function resolveJumpChain (profile: HostProfile, lookup: (ref: string) => HostProfile | undefined): HostProfile[] {
    const chain: HostProfile[] = []
    const visit = (p: HostProfile, path: string[]) => {
        for (const ref of p.jumpHosts) {
            const hop = lookup(ref) ?? adHocJumpProfile(ref)
            if (!hop) {
                throw new Error(t('Jump host "{0}" not found (host name, id or user@host:port)', ref))
            }
            if (hop.id === profile.id || path.includes(hop.id)) {
                throw new Error(t('Jump hosts form a loop: {0}', [...path, hop.id].join(' → ')))
            }
            visit(hop, [...path, hop.id])
            if (!chain.some(c => c.id === hop.id)) {
                chain.push(hop)
            }
        }
    }
    visit(profile, [profile.id])
    return chain
}

export function adHocJumpProfile (ref: string): HostProfile | undefined {
    const t = parseQuickConnect(ref)
    if (!t) {
        return undefined
    }
    return {
        ...PROFILE_DEFAULTS,
        id: `jump:${t.user ?? ''}@${t.host}:${t.port}`,
        name: ref,
        host: t.host,
        port: t.port,
        user: t.user,
        privateKeys: [],
        source: 'quick',
        unsupported: [],
    }
}

/** OpenSSH tokens in ProxyCommand: %h host, %p port, %r user, %% percent. */
export function expandProxyCommandTokens (s: string, ctx: { host: string, port: number, user: string }): string {
    return s.replace(/%([%hpr])/g, (_m, t: string) => (t === 'h' ? ctx.host : t === 'p' ? String(ctx.port) : t === 'r' ? ctx.user : '%'))
}

/**
 * Splits a ProxyCommand into argv. Like Tabby it is run without a shell, so shell operators
 * (`&&`, `|`, `;`, redirects) are refused instead of being silently dropped.
 */
export function parseProxyCommand (command: string): string[] {
    const tokens = parseShell(command)
    if (!tokens.length) {
        throw new Error(t('ProxyCommand is empty'))
    }
    if (!tokens.every((tok): tok is string => typeof tok === 'string')) {
        throw new Error(t('ProxyCommand cannot contain shell operators (&&, |, ; etc.). Only a single command is run'))
    }
    return tokens
}

/**
 * SEC-36: the argv of a ProxyCommand. The template is split first and the tokens are replaced
 * inside each argument, so a host or user name with spaces or quotes stays one argument instead
 * of adding options (OpenSSH runs the expanded line through a shell; this never does).
 */
export function proxyCommandArgv (template: string, ctx: { host: string, port: number, user: string }): string[] {
    return parseProxyCommand(template).map(arg => expandProxyCommandTokens(arg, ctx))
}

/** argv as one line for the confirmation and the log, quoting arguments that need it */
export function formatArgv (argv: string[]): string {
    return argv.map(a => (a === '' || /[\s"'\\$`]/.test(a) ? `"${a.replace(/(["\\$`])/g, '\\$1')}"` : a)).join(' ')
}

export interface ProxyProcess {
    stream: Duplex
    child: ChildProcess
}

/** Spawns the ProxyCommand and exposes its stdin/stdout as one stream for ssh2's `sock`. */
export function spawnProxyCommand (argv: string[], onStderr: (line: string) => void): Promise<ProxyProcess> {
    return new Promise((resolve, reject) => {
        const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        let settled = false
        child.once('error', e => {
            if (!settled) {
                settled = true
                reject(new Error(t('Cannot run ProxyCommand ({0}): {1}', argv[0], e.message)))
            }
        })
        child.once('spawn', () => {
            settled = true
            const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! })
            stream.once('close', () => child.kill())
            child.once('exit', () => stream.destroy())
            resolve({ stream, child })
        })
        let errBuf = ''
        child.stderr!.on('data', (d: Buffer) => {
            errBuf += d.toString('utf8')
            const lines = errBuf.split(/\r?\n/)
            errBuf = lines.pop() ?? ''
            for (const l of lines) {
                if (l.trim()) {
                    onStderr(l)
                }
            }
        })
    })
}
