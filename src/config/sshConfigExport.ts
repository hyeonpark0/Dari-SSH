/**
 * DATA-26: writes host profiles as OpenSSH client config (`ssh_config`) blocks, so plain `ssh`,
 * `scp` and VS Code Remote-SSH can use them — the reverse of sshConfigImport.ts.
 *
 * - One `Host <alias>` block per profile. The alias is a lower-case slug of the profile name
 *   (OpenSSH matches lower-cased host names), unique within the export and against aliases that
 *   are already defined in ~/.ssh/config.
 * - Jump hosts become `ProxyJump` with the hop's exported alias; hops that are Dari hosts but were
 *   not selected are exported too, so chains keep working.
 * - Settings without an OpenSSH equivalent are written as `# Dari: …` comments. Passwords and other
 *   secrets are never part of a profile, so they can't end up in the file.
 * - Written into a file, the hosts live between two marker lines; exporting again replaces only
 *   that block. The importer skips the block (stripManagedBlock), so the hosts are not listed twice.
 * No `vscode` import (unit tested).
 */
import { t } from '../core/l10n'
import { ForwardSpec, DEFAULT_BIND_HOST } from '../forward/spec'
import { AlgorithmKind } from '../ssh/algorithms'
import { parseQuickConnect } from './quickConnect'
import { HostProfile, PROFILE_DEFAULTS } from './profile'

export const MANAGED_BEGIN = '# >>> Dari SSH >>>'
export const MANAGED_END = '# <<< Dari SSH <<<'
const BOM = '\uFEFF'

export interface ExportOptions {
    /** Finds a jump host reference (host id or name), like ProfileStore.findByRef */
    lookup: (ref: string) => HostProfile | undefined
    /** Aliases that are already defined elsewhere (~/.ssh/config hosts that are not exported) */
    reserved?: Iterable<string>
}

export interface ExportedHost {
    id: string
    name: string
    alias: string
    /** Not selected, but exported because a selected host jumps through it */
    addedAsJump: boolean
}

export interface SshConfigExport {
    /** Host blocks separated by blank lines, `\n` line endings, ending with a newline */
    text: string
    hosts: ExportedHost[]
}

/** Lower-case alias safe for `Host` lines: letters, digits, `.`, `_` and `-` only (no spaces or wildcards). */
export function sshAlias (name: string, fallback = 'host'): string {
    // NFKD splits accented letters into a letter and a combining mark, which is dropped
    const slug = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 48)
        .replace(/[-.]+$/, '')
    return slug(name) || slug(fallback) || 'host'
}

/** Quotes a value that contains spaces or `#` (OpenSSH splits arguments on whitespace). */
function arg (v: string): string {
    return /[\s#"]/.test(v) ? `"${v.replace(/"/g, '')}"` : v
}

/** Values must not be able to start a new line (and with it, a new directive). */
function oneLine (v: string): string {
    // eslint-disable-next-line no-control-regex
    return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

function bracket (host: string): string {
    return host.includes(':') ? `[${host}]` : host
}

function forwardBind (f: ForwardSpec): string {
    if (f.bindHost === DEFAULT_BIND_HOST || f.bindHost === 'localhost') {
        return String(f.bindPort)
    }
    return `${f.bindHost === '0.0.0.0' ? '*' : bracket(f.bindHost)}:${f.bindPort}`
}

function forwardLines (f: ForwardSpec): string[] {
    const out: string[] = []
    if (f.description) {
        out.push(`# ${oneLine(f.description)}`)
    }
    if (f.bindPort === 0 && f.type !== 'remote') {
        // OpenSSH needs a fixed local port; RemoteForward 0 lets the server pick one
        out.push(`# Dari: ${f.type} forward on a free local port (port 0) has no OpenSSH equivalent`)
        return out
    }
    switch (f.type) {
        case 'local': out.push(`LocalForward ${forwardBind(f)} ${bracket(f.targetHost)}:${f.targetPort}`); break
        case 'remote': out.push(`RemoteForward ${forwardBind(f)} ${bracket(f.targetHost)}:${f.targetPort}`); break
        case 'dynamic': out.push(`DynamicForward ${forwardBind(f)}`); break
    }
    return out
}

function algorithmList (v: string | string[]): string {
    return (Array.isArray(v) ? v : v.split(',')).map(s => String(s).trim()).filter(Boolean).join(',')
}

const ALGORITHM_KEYWORDS: [AlgorithmKind, string][] = [['kex', 'KexAlgorithms'], ['cipher', 'Ciphers'], ['serverHostKey', 'HostKeyAlgorithms'], ['hmac', 'MACs']]

function compressionLine (v: string | string[] | undefined): string | undefined {
    if (v === undefined) {
        return undefined
    }
    const list = algorithmList(v)
    if (!list || list.startsWith('-')) {
        return undefined
    }
    const names = list.replace(/^[+^]/, '').split(',')
    if (names.some(n => n.startsWith('zlib'))) {
        return 'Compression yes'
    }
    return list.startsWith('+') || list.startsWith('^') ? undefined : 'Compression no'
}

/** `PreferredAuthentications` for an explicit auth mode (auto = OpenSSH's own order). */
function authLines (p: HostProfile): string[] {
    switch (p.auth) {
        case 'password': return ['PreferredAuthentications password']
        case 'keyboardInteractive': return ['PreferredAuthentications keyboard-interactive']
        case 'agent': return ['PreferredAuthentications publickey']
        case 'publicKey': return ['PreferredAuthentications publickey', ...(p.privateKeys.length ? ['IdentitiesOnly yes'] : [])]
        default: return []
    }
}

function shellQuote (s: string): string {
    return `'${s.replace(/'/g, '\'\\\'\'')}'`
}

/** Dari-only settings that differ from the defaults, for one `# Dari:` comment. */
function dariOnly (p: HostProfile): string[] {
    const out: string[] = []
    if (p.term !== PROFILE_DEFAULTS.term) {
        out.push(`term ${p.term}`)
    }
    if (p.backspace !== PROFILE_DEFAULTS.backspace) {
        out.push(`backspace ${p.backspace}`)
    }
    if (p.onSessionEnd !== PROFILE_DEFAULTS.onSessionEnd) {
        out.push(`on session end ${p.onSessionEnd}`)
    }
    if (p.loginScripts.length) {
        out.push(`${p.loginScripts.length} login script(s)`)
    }
    if (p.skipBanner) {
        out.push('skip banner')
    }
    if (!p.reuseConnection) {
        out.push('no connection reuse')
    }
    if (p.rememberCwd) {
        out.push('remember directory')
    }
    return out
}

function hostBlock (p: HostProfile, alias: string, jumpAlias: (ref: string) => string | undefined): string[] {
    const header = `# Dari: ${oneLine(p.name)}${p.group ? ` (${oneLine(p.group)})` : ''}`
    const lines: string[] = []
    const comments: string[] = []

    lines.push(`HostName ${arg(oneLine(p.host))}`)
    if (p.port !== 22) {
        lines.push(`Port ${p.port}`)
    }
    if (!p.user) {
        comments.push('Dari asks for the user name when connecting')
    } else if (p.user.startsWith('$')) {
        comments.push(`user name from the environment variable ${oneLine(p.user.slice(1))}`)
    } else {
        lines.push(`User ${arg(oneLine(p.user))}`)
    }
    for (const key of p.privateKeys) {
        lines.push(`IdentityFile ${arg(oneLine(key))}`)
    }
    lines.push(...authLines(p))
    if (p.authProfile) {
        // DATA-28: the user and keys above are already merged from the profile; OpenSSH has no shared login sets
        comments.push(p.authProfileName
            ? `login details from the authentication profile "${oneLine(p.authProfileName)}"`
            : `authentication profile "${oneLine(p.authProfile)}" was not found`)
    }

    const jumps: string[] = []
    for (const ref of p.jumpHosts) {
        const via = jumpAlias(ref)
        if (via) {
            jumps.push(via)
        } else {
            comments.push(`jump host "${oneLine(ref)}" was not found`)
        }
    }
    if (jumps.length) {
        lines.push(`ProxyJump ${jumps.join(',')}`)
    }
    if (p.proxyCommand) {
        // ProxyJump wins in OpenSSH, and Dari also connects through the jump host first
        lines.push(`${jumps.length ? '# ' : ''}ProxyCommand ${oneLine(p.proxyCommand)}`)
    }
    if (p.proxy) {
        const where = `${bracket(p.proxy.host)}:${p.proxy.port}`
        lines.push(`# Dari: connects through the ${p.proxy.type === 'socks5' ? 'SOCKS5' : 'HTTP'} proxy ${where}; OpenSSH has no proxy setting.`)
        lines.push('# With a netcat that has -X (OpenBSD nc) on this PC, this line does the same:')
        lines.push(`# ProxyCommand nc -X ${p.proxy.type === 'socks5' ? '5' : 'connect'} -x ${where} %h %p`)
    }

    if (p.agentForward) {
        lines.push('ForwardAgent yes')
    }
    if (p.x11) {
        lines.push('ForwardX11 yes')
    }
    for (const f of p.forwards) {
        lines.push(...forwardLines(f))
    }
    lines.push(`ServerAliveInterval ${p.keepaliveInterval > 0 ? Math.max(1, Math.round(p.keepaliveInterval / 1000)) : 0}`)
    lines.push(`ServerAliveCountMax ${p.keepaliveCountMax}`)
    lines.push(`ConnectTimeout ${Math.max(1, Math.round(p.readyTimeout / 1000))}`)
    for (const [kind, keyword] of ALGORITHM_KEYWORDS) {
        const v = p.algorithms?.[kind]
        const list = v === undefined ? '' : algorithmList(v)
        if (list) {
            lines.push(`${keyword} ${list}`)
        }
    }
    const compression = compressionLine(p.algorithms?.compress)
    if (compression) {
        lines.push(compression)
    }
    if (p.remotePath) {
        // RemoteCommand breaks scp, sftp and Remote-SSH, so it is only a hint
        lines.push(`# Dari: starts in ${oneLine(p.remotePath)}. For interactive ssh only (not scp, sftp, Remote-SSH), uncomment:`)
        lines.push('# RequestTTY yes')
        lines.push(`# RemoteCommand cd ${shellQuote(oneLine(p.remotePath))} && exec "$SHELL" -l`)
    }
    const rest = dariOnly(p)
    if (rest.length) {
        comments.push(`not in OpenSSH: ${rest.join(', ')}`)
    }
    // SEC-17: every line once more, so no value (forward, algorithm list, term …) can start a new directive
    return [
        header,
        ...comments.map(c => `# Dari: ${oneLine(c)}`),
        `Host ${alias}`,
        ...lines.map(l => `    ${oneLine(l)}`),
    ]
}

/** Builds the `Host` blocks for the selected profiles (and the Dari jump hosts they need). */
export function buildSshConfigExport (selected: HostProfile[], opts: ExportOptions): SshConfigExport {
    const profiles = [...selected]
    const added = new Set<string>()
    for (let i = 0; i < profiles.length; i++) {
        for (const ref of profiles[i].jumpHosts) {
            const hop = opts.lookup(ref)
            if (hop && hop.source !== 'sshConfig' && !profiles.some(p => p.id === hop.id)) {
                profiles.push(hop)
                added.add(hop.id)
            }
        }
    }

    const taken = new Set([...(opts.reserved ?? [])].map(a => a.toLowerCase()))
    const aliases = new Map<string, string>()
    for (const p of profiles) {
        const base = sshAlias(p.name, p.host)
        let alias = base
        for (let n = 2; taken.has(alias); n++) {
            alias = `${base}-${n}`
        }
        taken.add(alias)
        aliases.set(p.id, alias)
    }

    const jumpAlias = (ref: string): string | undefined => {
        const hop = opts.lookup(ref)
        if (hop) {
            // A ~/.ssh/config host that is not exported keeps its own alias there
            return aliases.get(hop.id) ?? (hop.source === 'sshConfig' ? hop.name : undefined)
        }
        const target = parseQuickConnect(ref)
        return target ? `${target.user ? `${target.user}@` : ''}${bracket(target.host)}${target.port !== 22 ? `:${target.port}` : ''}` : undefined
    }

    const blocks = profiles.map(p => hostBlock(p, aliases.get(p.id)!, jumpAlias).join('\n'))
    return {
        text: blocks.length ? `${blocks.join('\n\n')}\n` : '',
        hosts: profiles.map(p => ({ id: p.id, name: p.name, alias: aliases.get(p.id)!, addedAsJump: added.has(p.id) })),
    }
}

/** The block between the markers, as lines (no trailing empty line). */
export function managedBlockLines (hostsText: string): string[] {
    return [
        MANAGED_BEGIN,
        '# Written by Dari SSH ("Export Hosts to SSH Config"). Exporting again replaces',
        '# everything between these two lines; edit the hosts in Dari. Passwords are never exported.',
        '',
        ...hostsText.replace(/\n+$/, '').split('\n'),
        MANAGED_END,
    ]
}

function isMarker (line: string, marker: string): boolean {
    return line.trim() === marker
}

/** Index range [begin, end] of the managed block, undefined when there is none; throws on a broken block. */
function findManagedBlock (lines: string[]): [number, number] | undefined {
    const begin = lines.findIndex(l => isMarker(l, MANAGED_BEGIN))
    const end = lines.findIndex((l, i) => i > begin && isMarker(l, MANAGED_END))
    if (begin < 0 && !lines.some(l => isMarker(l, MANAGED_END))) {
        return undefined
    }
    if (begin < 0 || end < 0 || lines.slice(end + 1).some(l => isMarker(l, MANAGED_BEGIN))) {
        throw new Error(t('The Dari SSH block in this file is incomplete or appears twice. Fix the "{0}" / "{1}" lines first.', MANAGED_BEGIN, MANAGED_END))
    }
    return [begin, end]
}

export interface ManagedUpdate {
    text: string
    /** An existing block was replaced (otherwise a new one was added) */
    replaced: boolean
}

/**
 * Puts the hosts into a config file's text: replaces the managed block, or adds one above the first
 * `Host` / `Match` section (so later `Host *` defaults don't override the exported values; comment
 * lines directly above that section stay with it). A file without sections gets it at the end.
 * Everything else, the line endings and a BOM are kept.
 */
export function upsertManagedBlock (fileText: string, hostsText: string): ManagedUpdate {
    const bom = fileText.startsWith(BOM) ? BOM : ''
    const body = fileText.slice(bom.length)
    const eol = body.includes('\r\n') ? '\r\n' : '\n'
    const lines = body.split(/\r?\n/)
    const block = managedBlockLines(hostsText)
    const found = findManagedBlock(lines)
    if (found) {
        lines.splice(found[0], found[1] - found[0] + 1, ...block)
        return { text: bom + lines.join(eol), replaced: true }
    }
    let at = lines.findIndex(l => /^\s*(host|match)(\s|=)/i.test(l))
    if (at >= 0) {
        while (at > 0 && lines[at - 1].trim().startsWith('#')) {
            at--
        }
        lines.splice(at, 0, ...block, '')
    } else {
        if (lines[lines.length - 1] === '') {
            lines.pop()
        }
        if (lines.length && lines[lines.length - 1].trim() !== '') {
            lines.push('')
        }
        lines.push(...block, '')
    }
    return { text: bom + lines.join(eol), replaced: false }
}

/** The config text without the managed block — the importer reads this, so exported hosts aren't listed twice. */
export function stripManagedBlock (text: string): string {
    const lines = text.split('\n')
    const begin = lines.findIndex(l => isMarker(l, MANAGED_BEGIN))
    const end = lines.findIndex((l, i) => i > begin && isMarker(l, MANAGED_END))
    if (begin < 0 || end < 0) {
        return text
    }
    // The blank line that separated the block from the rest goes with it
    const after = lines[end + 1]?.trim() === '' && end + 2 < lines.length ? 1 : 0
    return [...lines.slice(0, begin), ...lines.slice(end + 1 + after)].join('\n')
}
