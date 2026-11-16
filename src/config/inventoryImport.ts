/**
 * DATA-27: reads many hosts at once from an Ansible inventory (INI or YAML) or a CSV file and turns
 * them into `dari.hosts` entries. Group nesting (`[prod:children]`, YAML `children:`) becomes the
 * Dari group path. Variables follow Ansible's precedence: `all:vars` < parent group < child group
 * (same depth: by name) < host. Secrets (`ansible_password`, `ansible_become_pass`, vault blobs)
 * are never stored; what was left out is listed in the summary.
 * Nothing is evaluated: Jinja templates stay unresolved, `!vault` is only recognised.
 * No `vscode` import (unit tested).
 */
import { DEFAULT_SCHEMA, load, Type, YAMLException } from 'js-yaml'
import { t } from '../core/l10n'
import { newHostId } from './profile'

export type InventoryFormat = 'ini' | 'yaml' | 'csv'

/** Why a variable or column was not stored */
export type SkipReason = 'secret' | 'unsupported' | 'template' | 'other'

export interface SkippedValue {
    /** Variable, column or ssh option name — never its value */
    name: string
    reason: SkipReason
}

export interface InventoryHost {
    /** Inventory host name (Dari display name) */
    name: string
    /** Address to connect to (`ansible_host`, else the name) */
    host: string
    port: number
    user?: string
    privateKeys: string[]
    jumpHosts: string[]
    proxyCommand?: string
    agentForward?: boolean
    /** Dari group path from the inventory nesting, e.g. "prod/web" */
    group?: string
    /** Inventory groups the host is listed in directly */
    groups: string[]
    /** First line where the host appears (INI, CSV) */
    line?: number
    skipped: SkippedValue[]
}

export interface InventoryProblem {
    line?: number
    message: string
}

export interface InventoryParseResult {
    format: InventoryFormat
    hosts: InventoryHost[]
    /** Hosts that are not SSH hosts (e.g. `ansible_connection=local`) */
    excluded: { name: string, reason: string }[]
    problems: InventoryProblem[]
}

// ---- values --------------------------------------------------------------------------------

/** A `!vault |` value or an inline `$ANSIBLE_VAULT;…` blob: recognised, never kept */
const VAULT = Object.freeze({ vault: true })
type Value = unknown

function isVault (v: Value): boolean {
    return v === VAULT || (typeof v === 'string' && v.trimStart().startsWith('$ANSIBLE_VAULT;'))
}

function isTemplate (v: Value): boolean {
    return typeof v === 'string' && /\{\{|\{%/.test(v)
}

function scalar (v: Value): string | undefined {
    if (typeof v === 'number' || typeof v === 'boolean') {
        return String(v)
    }
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

// ---- host patterns -------------------------------------------------------------------------

const MAX_EXPANDED = 10000

/**
 * Expands Ansible host ranges: `web[01:03]` → web01 web02 web03 (leading zeros keep the width),
 * `db-[a:c]`, `[1:9:2]` (stride), several ranges multiply. Returns an error string when malformed.
 */
export function expandHostPattern (pattern: string): string[] | string {
    const m = /^(.*?)\[([^\]]*)\](.*)$/.exec(pattern)
    if (!m) {
        return /[[\]]/.test(pattern) ? t('Unbalanced brackets in host pattern {0}', pattern) : [pattern]
    }
    const [, head, range, tail] = m
    const parts = range.split(':')
    if (parts.length < 2 || parts.length > 3) {
        return t('Invalid host range [{0}] (expected [start:end] or [start:end:step])', range)
    }
    const [beg, end, stepText] = parts
    const step = stepText === undefined || stepText === '' ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) {
        return t('Invalid host range [{0}] (expected [start:end] or [start:end:step])', range)
    }
    let items: string[] = []
    if (/^[a-zA-Z]$/.test(beg) && /^[a-zA-Z]$/.test(end)) {
        const a = beg.charCodeAt(0)
        const b = end.charCodeAt(0)
        if (a > b) {
            return t('Invalid host range [{0}] (start is after end)', range)
        }
        for (let c = a; c <= b; c += step) {
            items.push(String.fromCharCode(c))
        }
    } else if (/^\d*$/.test(beg) && /^\d+$/.test(end)) {
        const a = beg === '' ? 0 : Number(beg)
        const b = Number(end)
        if (a > b) {
            return t('Invalid host range [{0}] (start is after end)', range)
        }
        const width = beg.length > 1 && beg.startsWith('0') ? beg.length : 0
        if (width && end.length !== width) {
            return t('Invalid host range [{0}] (start and end must have the same width)', range)
        }
        if ((b - a) / step >= MAX_EXPANDED) {
            return t('Host range [{0}] is too large', range)
        }
        for (let i = a; i <= b; i += step) {
            items.push(String(i).padStart(width, '0'))
        }
    } else {
        return t('Invalid host range [{0}] (expected [start:end] or [start:end:step])', range)
    }
    const rest = expandHostPattern(tail)
    if (typeof rest === 'string') {
        return rest
    }
    items = items.flatMap(i => rest.map(r => `${head}${i}${r}`))
    return items.length > MAX_EXPANDED ? t('Host range [{0}] is too large', range) : items
}

/** `name:port` in an inventory host name (not for bare IPv6 addresses) */
function splitHostPort (name: string): { name: string, port?: number } {
    const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(name)
    if (bracket) {
        return { name: bracket[1], port: Number(bracket[2]) }
    }
    const m = /^([^:]+):(\d+)$/.exec(name)
    return m ? { name: m[1], port: Number(m[2]) } : { name }
}

// ---- shell-like splitting ------------------------------------------------------------------

/**
 * Splits like Python's shlex in POSIX mode (Ansible's INI parser): quotes group and are removed,
 * backslash escapes outside single quotes, `#` at the start of a word starts a comment.
 */
export function shellSplit (line: string): string[] | string {
    const out: string[] = []
    let cur = ''
    let inWord = false
    let quote: '"' | '\'' | undefined
    for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (quote) {
            if (c === quote) {
                quote = undefined
            } else if (c === '\\' && quote === '"' && (line[i + 1] === '"' || line[i + 1] === '\\')) {
                cur += line[++i]
            } else {
                cur += c
            }
            continue
        }
        if (/\s/.test(c)) {
            if (inWord) {
                out.push(cur)
                cur = ''
                inWord = false
            }
            continue
        }
        if (c === '#' && !inWord) {
            break
        }
        inWord = true
        if (c === '"' || c === '\'') {
            quote = c
        } else if (c === '\\' && i + 1 < line.length) {
            cur += line[++i]
        } else {
            cur += c
        }
    }
    if (quote) {
        return t('Missing closing quote ({0})', quote)
    }
    if (inWord) {
        out.push(cur)
    }
    return out
}

/** `"value"` or `'value'` → value (INI `:vars` values, like Ansible's literal_eval of strings) */
function unquote (v: string): string {
    const s = v.trim()
    if (s.length >= 2 && (s[0] === '"' || s[0] === '\'') && s[s.length - 1] === s[0]) {
        return s.slice(1, -1)
    }
    return s
}

// ---- the inventory model -------------------------------------------------------------------

interface Group {
    name: string
    children: string[]
    vars: Record<string, Value>
}

interface RawHost {
    name: string
    vars: Record<string, Value>
    groups: string[]
    line?: number
}

class Inventory {
    readonly groups = new Map<string, Group>()
    readonly hosts = new Map<string, RawHost>()
    readonly problems: InventoryProblem[] = []

    group (name: string): Group {
        let g = this.groups.get(name)
        if (!g) {
            g = { name, children: [], vars: {} }
            this.groups.set(name, g)
        }
        return g
    }

    addHost (pattern: string, group: string, vars: Record<string, Value>, line?: number): void {
        const expanded = expandHostPattern(pattern)
        if (typeof expanded === 'string') {
            this.problems.push({ line, message: expanded })
            return
        }
        this.group(group)
        for (const raw of expanded) {
            const { name, port } = splitHostPort(raw)
            let h = this.hosts.get(name)
            if (!h) {
                h = { name, vars: {}, groups: [], line }
                this.hosts.set(name, h)
            }
            // like Ansible: `host:port` is the host variable ansible_port, inline variables come after it
            Object.assign(h.vars, port !== undefined ? { ansible_port: port } : {}, vars)
            if (!h.groups.includes(group)) {
                h.groups.push(group)
            }
        }
    }

    addChild (parent: string, child: string): void {
        const p = this.group(parent)
        this.group(child)
        if (!p.children.includes(child)) {
            p.children.push(child)
        }
    }

    /** Hosts with their merged variables and Dari group path */
    resolve (): { hosts: InventoryHost[], excluded: { name: string, reason: string }[] } {
        const parents = new Map<string, string[]>()
        for (const g of this.groups.values()) {
            for (const c of g.children) {
                parents.set(c, [...(parents.get(c) ?? []), g.name])
            }
        }
        // Children cycles: report each once and ignore the edge that closes it
        const cut = new Set<string>()
        const reported = new Set<string>()
        const visit = (name: string, stack: string[]): void => {
            for (const c of this.groups.get(name)?.children ?? []) {
                const edge = `${name}>${c}`
                if (cut.has(edge)) {
                    continue
                }
                const at = stack.indexOf(c)
                if (at >= 0) {
                    cut.add(edge)
                    const cycle = [...stack.slice(at), c].join(' → ')
                    if (!reported.has(cycle)) {
                        reported.add(cycle)
                        this.problems.push({ message: t('Group children form a cycle ({0}); the last link is ignored', cycle) })
                    }
                    continue
                }
                visit(c, [...stack, c])
            }
        }
        for (const name of this.groups.keys()) {
            visit(name, [name])
        }
        const parentsOf = (name: string): string[] => (parents.get(name) ?? []).filter(p => !cut.has(`${p}>${name}`))

        const depthCache = new Map<string, number>()
        const depth = (name: string): number => {
            if (name === 'all') {
                return 0
            }
            const cached = depthCache.get(name)
            if (cached !== undefined) {
                return cached
            }
            depthCache.set(name, 1)
            const d = Math.max(0, ...parentsOf(name).filter(p => p !== 'all').map(depth)) + 1
            depthCache.set(name, d)
            return d
        }
        const ancestors = (name: string, into: Set<string>): void => {
            if (into.has(name)) {
                return
            }
            into.add(name)
            for (const p of parentsOf(name)) {
                ancestors(p, into)
            }
        }
        /** "prod/web": first parent first-listed, up to (without) all / ungrouped */
        const path = (name: string): string | undefined => {
            const names: string[] = []
            const seen = new Set<string>()
            let current: string | undefined = name
            while (current && current !== 'all' && current !== 'ungrouped' && !seen.has(current)) {
                seen.add(current)
                names.unshift(current.replace(/\//g, '∕'))
                current = parentsOf(current).find(p => p !== 'all')
            }
            return names.length ? names.join('/') : undefined
        }

        const hosts: InventoryHost[] = []
        const excluded: { name: string, reason: string }[] = []
        for (const h of this.hosts.values()) {
            const groups = new Set<string>()
            for (const g of h.groups) {
                ancestors(g, groups)
            }
            groups.delete('all')
            const ordered = [...groups].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))
            const vars: Record<string, Value> = { ...this.groups.get('all')?.vars }
            for (const g of ordered) {
                Object.assign(vars, this.groups.get(g)?.vars)
            }
            Object.assign(vars, h.vars)
            const direct = h.groups.filter(g => g !== 'all' && g !== 'ungrouped')
            // The deepest group the host is listed in gives the most specific path
            const main = [...direct].sort((a, b) => depth(b) - depth(a))[0]
            const converted = convertHost(h.name, vars, main ? path(main) : undefined, direct, h.line)
            if (typeof converted === 'string') {
                excluded.push({ name: h.name, reason: converted })
            } else {
                hosts.push(converted)
            }
        }
        return { hosts, excluded }
    }
}

// ---- variables → host fields ---------------------------------------------------------------

const SECRET_VARS = new Set([
    'ansible_password', 'ansible_ssh_pass', 'ansible_ssh_password', 'ansible_become_pass', 'ansible_become_password',
    'ansible_sudo_pass', 'ansible_sudo_password', 'ansible_su_pass', 'ansible_su_password', 'ansible_ssh_private_key_passphrase',
])
const HOST_VARS = ['ansible_host', 'ansible_ssh_host']
const PORT_VARS = ['ansible_port', 'ansible_ssh_port']
const USER_VARS = ['ansible_user', 'ansible_ssh_user', 'ansible_remote_user']
const KEY_VARS = ['ansible_ssh_private_key_file', 'ansible_private_key_file']
const ARG_VARS = ['ansible_ssh_common_args', 'ansible_ssh_extra_args']
const SSH_CONNECTIONS = new Set(['ssh', 'paramiko', 'paramiko_ssh', 'smart', 'ansible.builtin.ssh', 'ansible.builtin.paramiko_ssh', 'ansible.netcommon.network_cli', 'network_cli'])

interface ConnectionFields {
    host?: string
    port?: number
    user?: string
    privateKeys: string[]
    jumpHosts: string[]
    proxyCommand?: string
    agentForward?: boolean
    skipped: SkippedValue[]
}

function parsePort (v: string | undefined): number | undefined {
    const n = v !== undefined && /^\d+$/.test(v) ? Number(v) : NaN
    return n >= 1 && n <= 65535 ? n : undefined
}

/**
 * The parts of `ssh` arguments Dari can express (`-J`, `-i`, `-p`, `-l`, `-A`, `-o ProxyJump=…`,
 * `-o ProxyCommand=…`, `-o Port/User/IdentityFile/ForwardAgent`); the other options are reported.
 */
export function parseSshArgs (text: string, into: ConnectionFields, source: string): void {
    const words = shellSplit(text)
    if (typeof words === 'string') {
        into.skipped.push({ name: source, reason: 'unsupported' })
        return
    }
    const option = (key: string, value: string): void => {
        const k = key.toLowerCase()
        if (k === 'proxyjump') {
            if (value.toLowerCase() !== 'none') {
                into.jumpHosts = value.split(',').map(s => s.trim()).filter(Boolean)
            }
        } else if (k === 'proxycommand') {
            if (value.toLowerCase() !== 'none') {
                into.proxyCommand = value
            }
        } else if (k === 'port' && parsePort(value)) {
            into.port = parsePort(value)
        } else if (k === 'user' && value) {
            into.user = value
        } else if (k === 'identityfile' && value) {
            into.privateKeys = [...into.privateKeys, value]
        } else if (k === 'forwardagent') {
            into.agentForward = /^(yes|true)$/i.test(value)
        } else {
            into.skipped.push({ name: `${source}: -o ${key}`, reason: 'unsupported' })
        }
    }
    for (let i = 0; i < words.length; i++) {
        const w = words[i]
        const flag = /^-([JiplAo])(.*)$/.exec(w)
        if (!flag) {
            into.skipped.push({ name: `${source}: ${w}`, reason: 'unsupported' })
            continue
        }
        const [, f, attached] = flag
        if (f === 'A' && attached === '') {
            into.agentForward = true
            continue
        }
        const value = attached !== '' ? attached : words[++i]
        if (value === undefined) {
            into.skipped.push({ name: `${source}: ${w}`, reason: 'unsupported' })
            continue
        }
        if (f === 'J') {
            option('ProxyJump', value)
        } else if (f === 'i') {
            option('IdentityFile', value)
        } else if (f === 'p') {
            option('Port', value)
        } else if (f === 'l') {
            option('User', value)
        } else {
            const eq = /^([A-Za-z]+)\s*=\s*(.*)$/s.exec(value)
            if (eq) {
                option(eq[1], eq[2].trim())
            } else if (/^[A-Za-z]+$/.test(value) && i + 1 < words.length) {
                option(value, words[++i])
            } else {
                into.skipped.push({ name: `${source}: -o ${value}`, reason: 'unsupported' })
            }
        }
    }
}

/** A host's merged variables → Dari fields; a string = not an SSH host (why) */
function convertHost (name: string, vars: Record<string, Value>, group: string | undefined, groups: string[], line?: number): InventoryHost | string {
    const connection = scalar(vars.ansible_connection)
    if (connection && !isTemplate(connection) && !SSH_CONNECTIONS.has(connection)) {
        return t('ansible_connection={0} (not SSH)', connection)
    }
    const fields: ConnectionFields = { privateKeys: [], jumpHosts: [], skipped: [] }
    const first = (names: string[]): string | undefined => {
        for (const n of names) {
            if (vars[n] === undefined || vars[n] === null) {
                continue
            }
            const v = vars[n]
            if (isVault(v)) {
                fields.skipped.push({ name: n, reason: 'secret' })
                continue
            }
            if (isTemplate(v)) {
                fields.skipped.push({ name: n, reason: 'template' })
                continue
            }
            const s = scalar(v)
            if (s !== undefined) {
                return s
            }
        }
        return undefined
    }
    // ssh arguments first, so the dedicated variables win over the same option inside them
    for (const n of ARG_VARS) {
        const v = vars[n]
        if (v === undefined || v === null) {
            continue
        }
        if (isTemplate(v) || isVault(v) || typeof v !== 'string') {
            fields.skipped.push({ name: n, reason: isVault(v) ? 'secret' : isTemplate(v) ? 'template' : 'unsupported' })
            continue
        }
        parseSshArgs(v, fields, n)
    }
    fields.host = first(HOST_VARS)
    const portText = first(PORT_VARS)
    if (portText !== undefined) {
        if (parsePort(portText)) {
            fields.port = parsePort(portText)
        } else {
            fields.skipped.push({ name: PORT_VARS.find(n => vars[n] !== undefined)!, reason: 'unsupported' })
        }
    }
    fields.user = first(USER_VARS) ?? fields.user
    const key = first(KEY_VARS)
    if (key) {
        fields.privateKeys = [key, ...fields.privateKeys.filter(k => k !== key)]
    }
    const handled = new Set([...HOST_VARS, ...PORT_VARS, ...USER_VARS, ...KEY_VARS, ...ARG_VARS, 'ansible_connection'])
    for (const [n, v] of Object.entries(vars)) {
        if (handled.has(n)) {
            continue
        }
        if (SECRET_VARS.has(n) || isVault(v) || (n.startsWith('ansible_') && /pass(word)?$|secret|token/i.test(n))) {
            fields.skipped.push({ name: n, reason: 'secret' })
        } else if (n.startsWith('ansible_')) {
            fields.skipped.push({ name: n, reason: 'unsupported' })
        } else {
            fields.skipped.push({ name: n, reason: 'other' })
        }
    }
    return {
        name,
        host: fields.host ?? name,
        port: fields.port ?? 22,
        user: fields.user,
        privateKeys: [...new Set(fields.privateKeys)],
        jumpHosts: fields.jumpHosts,
        proxyCommand: fields.proxyCommand,
        agentForward: fields.agentForward,
        group,
        groups,
        line,
        skipped: fields.skipped,
    }
}

// ---- INI -----------------------------------------------------------------------------------

export function parseIniInventory (text: string): InventoryParseResult {
    const inv = new Inventory()
    inv.group('all')
    let section: { group: string, kind: 'hosts' | 'vars' | 'children' } = { group: 'ungrouped', kind: 'hosts' }
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
    lines.forEach((raw, index) => {
        const line = index + 1
        const s = raw.trim()
        if (!s || s.startsWith('#') || s.startsWith(';')) {
            return
        }
        if (s.startsWith('[')) {
            const m = /^\[([^\s:[\]]+)(?::([^\s[\]]+))?\]\s*(?:[#;].*)?$/.exec(s)
            if (!m) {
                inv.problems.push({ line, message: t('Malformed section header: {0}', s) })
                section = { group: '', kind: 'hosts' }
                return
            }
            const kind = m[2] ?? 'hosts'
            if (kind !== 'hosts' && kind !== 'vars' && kind !== 'children') {
                inv.problems.push({ line, message: t('Unknown section type :{0} (expected :vars or :children)', kind) })
                section = { group: '', kind: 'hosts' }
                return
            }
            section = { group: m[1], kind }
            inv.group(m[1])
            return
        }
        if (!section.group) {
            return // lines of a section we could not read
        }
        if (section.kind === 'vars') {
            const eq = s.indexOf('=')
            if (eq <= 0) {
                inv.problems.push({ line, message: t('Expected key=value in [{0}:vars]: {1}', section.group, s) })
                return
            }
            inv.group(section.group).vars[s.slice(0, eq).trim()] = unquote(s.slice(eq + 1))
            return
        }
        const words = shellSplit(s)
        if (typeof words === 'string') {
            inv.problems.push({ line, message: words })
            return
        }
        if (!words.length) {
            return
        }
        if (section.kind === 'children') {
            if (words.length > 1 || /[=[\]]/.test(words[0])) {
                inv.problems.push({ line, message: t('Expected one group name per line in [{0}:children]: {1}', section.group, s) })
                return
            }
            inv.addChild(section.group, words[0])
            return
        }
        const [pattern, ...rest] = words
        const vars: Record<string, Value> = {}
        for (const w of rest) {
            const eq = w.indexOf('=')
            if (eq <= 0) {
                inv.problems.push({ line, message: t('Expected key=value after the host name: {0}', w) })
                return
            }
            vars[w.slice(0, eq)] = w.slice(eq + 1)
        }
        inv.addHost(pattern, section.group, vars, line)
    })
    const { hosts, excluded } = inv.resolve()
    return { format: 'ini', hosts, excluded, problems: inv.problems }
}

// ---- YAML ----------------------------------------------------------------------------------

const yamlSchema = DEFAULT_SCHEMA.extend([
    new Type('!vault', { kind: 'scalar', construct: () => VAULT }),
    new Type('!unsafe', { kind: 'scalar', construct: (d: unknown) => d }),
])

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v) && v !== VAULT

export function parseYamlInventory (text: string): InventoryParseResult {
    const inv = new Inventory()
    inv.group('all')
    let doc: unknown
    try {
        doc = load(text.replace(/^\uFEFF/, ''), { schema: yamlSchema })
    } catch (e) {
        const mark = e instanceof YAMLException ? e.mark : undefined
        return { format: 'yaml', hosts: [], excluded: [], problems: [{ line: mark ? mark.line + 1 : undefined, message: e instanceof YAMLException ? e.reason : String(e) }] }
    }
    if (doc === undefined || doc === null) {
        return { format: 'yaml', hosts: [], excluded: [], problems: [] }
    }
    if (!isObj(doc)) {
        return { format: 'yaml', hosts: [], excluded: [], problems: [{ message: t('The YAML inventory must be a mapping of groups (all:, children:, hosts:)') }] }
    }
    const readGroup = (name: string, def: unknown, where: string): void => {
        inv.group(name)
        if (def === null || def === undefined) {
            return
        }
        if (!isObj(def)) {
            inv.problems.push({ message: t('{0}: a group must be a mapping with hosts, children or vars', where) })
            return
        }
        for (const [key, value] of Object.entries(def)) {
            if (key === 'vars') {
                if (isObj(value)) {
                    Object.assign(inv.group(name).vars, value)
                } else if (value !== null) {
                    inv.problems.push({ message: t('{0}: vars must be a mapping', where) })
                }
            } else if (key === 'hosts') {
                if (isObj(value)) {
                    for (const [pattern, hv] of Object.entries(value)) {
                        if (hv !== null && hv !== undefined && !isObj(hv)) {
                            inv.problems.push({ message: t('{0}: the variables of host {1} must be a mapping', where, pattern) })
                            continue
                        }
                        inv.addHost(pattern, name, isObj(hv) ? hv : {})
                    }
                } else if (value !== null) {
                    inv.problems.push({ message: t('{0}: hosts must be a mapping of host names', where) })
                }
            } else if (key === 'children') {
                if (isObj(value)) {
                    for (const [child, cv] of Object.entries(value)) {
                        inv.addChild(name, child)
                        readGroup(child, cv, `${where} › ${child}`)
                    }
                } else if (value !== null) {
                    inv.problems.push({ message: t('{0}: children must be a mapping of groups', where) })
                }
            } else {
                inv.problems.push({ message: t('{0}: unknown key {1} (expected hosts, children or vars)', where, key) })
            }
        }
    }
    for (const [name, def] of Object.entries(doc)) {
        readGroup(name, def, name)
        if (name !== 'all') {
            inv.addChild('all', name)
        }
    }
    const { hosts, excluded } = inv.resolve()
    return { format: 'yaml', hosts, excluded, problems: inv.problems }
}

// ---- CSV -----------------------------------------------------------------------------------

const CSV_COLUMNS: Record<string, keyof typeof CSV_FIELD> = {}
const CSV_FIELD = {
    name: ['name', 'label', 'alias', 'title', 'displayname'],
    host: ['host', 'hostname', 'address', 'ip', 'server', 'ansiblehost'],
    port: ['port', 'sshport', 'ansibleport'],
    user: ['user', 'username', 'login', 'ansibleuser'],
    group: ['group', 'folder', 'path'],
    identityFile: ['identityfile', 'identity', 'key', 'keyfile', 'privatekey', 'privatekeyfile', 'ansiblesshprivatekeyfile'],
    jumpHost: ['jumphost', 'jump', 'proxyjump', 'bastion'],
    proxyCommand: ['proxycommand'],
}
for (const [field, aliases] of Object.entries(CSV_FIELD)) {
    for (const a of aliases) {
        CSV_COLUMNS[a] = field as keyof typeof CSV_FIELD
    }
}
const CSV_SECRET = /pass(word|phrase)?|secret|token|pwd/i

/** RFC 4180 rows (quoted fields may hold the delimiter, quotes as "" and line breaks) */
export function parseCsvRows (text: string, delimiter: string): { cells: string[], line: number }[] | InventoryProblem {
    const rows: { cells: string[], line: number }[] = []
    let row: string[] = []
    let cell = ''
    let quoted = false
    let line = 1
    let rowLine = 1
    let cellStarted = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (quoted) {
            if (c === '"') {
                if (text[i + 1] === '"') {
                    cell += '"'
                    i++
                } else {
                    quoted = false
                }
            } else {
                if (c === '\n') {
                    line++
                }
                cell += c
            }
            continue
        }
        if (c === '"' && !cellStarted) {
            quoted = true
            cellStarted = true
        } else if (c === delimiter) {
            row.push(cell)
            cell = ''
            cellStarted = false
        } else if (c === '\r' && text[i + 1] === '\n') {
            continue
        } else if (c === '\n' || c === '\r') {
            row.push(cell)
            rows.push({ cells: row, line: rowLine })
            row = []
            cell = ''
            cellStarted = false
            line++
            rowLine = line
        } else {
            cell += c
            if (c !== ' ' && c !== '\t') {
                cellStarted = true
            }
        }
    }
    if (quoted) {
        return { line: rowLine, message: t('Missing closing quote ({0})', '"') }
    }
    if (cell !== '' || row.length) {
        row.push(cell)
        rows.push({ cells: row, line: rowLine })
    }
    return rows.filter(r => r.cells.some(c => c.trim() !== ''))
}

/** The delimiter used most in the header line, outside quotes: `,` `;` or tab */
export function detectCsvDelimiter (headerLine: string): string {
    const outside = headerLine.replace(/"[^"]*"/g, '')
    const counts = [',', ';', '\t'].map(d => ({ d, n: outside.split(d).length - 1 }))
    counts.sort((a, b) => b.n - a.n)
    return counts[0].n > 0 ? counts[0].d : ','
}

export function parseCsvInventory (text: string): InventoryParseResult {
    const body = text.replace(/^\uFEFF/, '')
    const firstLine = body.split(/\r?\n/).find(l => l.trim() !== '') ?? ''
    const rows = parseCsvRows(body, detectCsvDelimiter(firstLine))
    if (!Array.isArray(rows)) {
        return { format: 'csv', hosts: [], excluded: [], problems: [rows] }
    }
    if (!rows.length) {
        return { format: 'csv', hosts: [], excluded: [], problems: [] }
    }
    const [header, ...data] = rows
    const columns = header.cells.map(h => {
        const key = h.trim().toLowerCase().replace(/[\s_-]+/g, '')
        return { title: h.trim(), field: CSV_COLUMNS[key] as keyof typeof CSV_FIELD | undefined }
    })
    const problems: InventoryProblem[] = []
    if (!columns.some(c => c.field === 'host') && !columns.some(c => c.field === 'name')) {
        return { format: 'csv', hosts: [], excluded: [], problems: [{ line: header.line, message: t('The CSV header needs a host (or name) column, e.g. name,host,port,user,group') }] }
    }
    const extra = columns.flatMap((c, index) => (!c.field && c.title ? [{ index, value: { name: c.title, reason: (CSV_SECRET.test(c.title) ? 'secret' : 'other') as SkipReason } }] : []))
    const hosts: InventoryHost[] = []
    for (const r of data) {
        const get = (field: keyof typeof CSV_FIELD): string | undefined => {
            const i = columns.findIndex(c => c.field === field)
            const v = i >= 0 ? r.cells[i]?.trim() : undefined
            return v ? v : undefined
        }
        if (r.cells.length > columns.length && r.cells.slice(columns.length).some(c => c.trim())) {
            problems.push({ line: r.line, message: t('More cells ({0}) than header columns ({1})', r.cells.length, columns.length) })
            continue
        }
        const host = get('host') ?? get('name')
        if (!host) {
            problems.push({ line: r.line, message: t('No host on this row') })
            continue
        }
        const portText = get('port')
        const port = portText === undefined ? 22 : parsePort(portText)
        if (port === undefined) {
            problems.push({ line: r.line, message: t('Invalid port value: {0}', portText ?? '') })
            continue
        }
        const jump = get('jumpHost')
        const key = get('identityFile')
        const group = get('group')?.split(/[/\\]/).map(s => s.trim()).filter(Boolean).join('/')
        hosts.push({
            name: get('name') ?? host,
            host,
            port,
            user: get('user'),
            privateKeys: key ? [key] : [],
            jumpHosts: jump ? jump.split(',').map(s => s.trim()).filter(Boolean) : [],
            proxyCommand: get('proxyCommand'),
            group: group || undefined,
            groups: group ? [group] : [],
            line: r.line,
            // Columns Dari has no field for, where this row has a value
            skipped: extra.filter(e => r.cells[e.index]?.trim()).map(e => e.value),
        })
    }
    return { format: 'csv', hosts, excluded: [], problems }
}

// ---- format detection and entry point ------------------------------------------------------

/** From the file name, else from the text */
export function detectInventoryFormat (text: string, fileName?: string): InventoryFormat {
    const ext = /\.([a-z]+)$/i.exec(fileName ?? '')?.[1]?.toLowerCase()
    if (ext === 'yml' || ext === 'yaml') {
        return 'yaml'
    }
    if (ext === 'csv' || ext === 'tsv') {
        return 'csv'
    }
    if (ext === 'ini' || ext === 'cfg') {
        return 'ini'
    }
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#') && !l.startsWith(';'))
    if (!lines.length) {
        return 'ini'
    }
    if (lines[0] === '---' || /^[\w.-]+:\s*(#.*)?$/.test(lines[0])) {
        return 'yaml'
    }
    if (lines[0].startsWith('[')) {
        return 'ini'
    }
    const header = lines[0].toLowerCase()
    if (/[,;\t]/.test(header) && /(^|[,;\t"\s])(host|hostname|address|ip|name)($|[,;\t"\s])/.test(header)) {
        return 'csv'
    }
    return 'ini'
}

export function parseInventory (text: string, format: InventoryFormat | 'auto' = 'auto', fileName?: string): InventoryParseResult {
    if (text.trimStart().startsWith('$ANSIBLE_VAULT;')) {
        throw new Error(t('This inventory is encrypted with ansible-vault. Decrypt it first (ansible-vault view), then import the plain text.'))
    }
    const f = format === 'auto' ? detectInventoryFormat(text, fileName) : format
    return f === 'yaml' ? parseYamlInventory(text) : f === 'csv' ? parseCsvInventory(text) : parseIniInventory(text)
}

// ---- building dari.hosts entries -----------------------------------------------------------

/** "Prod" + "web/east" → "Prod/web/east" */
export function joinGroup (base: string | undefined, sub: string | undefined): string | undefined {
    const parts = [base, sub].flatMap(p => (p ?? '').split('/')).map(s => s.trim()).filter(Boolean)
    return parts.length ? parts.join('/') : undefined
}

export function sameTarget (a: { host: string, port: number, user?: string }, b: { host: string, port: number, user?: string }): boolean {
    return a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && (a.user ?? '') === (b.user ?? '')
}

/** Fields of a `dari.hosts` entry (without id) for an inventory host placed under `baseGroup` */
export function hostFields (h: InventoryHost, baseGroup?: string): Record<string, unknown> {
    const entry: Record<string, unknown> = { name: h.name, host: h.host }
    const group = joinGroup(baseGroup, h.group)
    if (group) {
        entry.group = group
    }
    if (h.port !== 22) {
        entry.port = h.port
    }
    if (h.user) {
        entry.user = h.user
    }
    if (h.privateKeys.length) {
        entry.privateKeys = h.privateKeys
    }
    if (h.jumpHosts.length) {
        entry.jumpHost = h.jumpHosts.length === 1 ? h.jumpHosts[0] : h.jumpHosts
    }
    if (h.proxyCommand) {
        entry.proxyCommand = h.proxyCommand
    }
    if (h.agentForward) {
        entry.agentForward = true
    }
    return entry
}

export interface ExistingHost {
    id: string
    host: string
    port: number
    user?: string
    /** Only hosts in settings can be updated */
    editable: boolean
}

export interface ImportPlan {
    /** New entries with ids */
    add: Record<string, unknown>[]
    /** Existing host id → changed fields (only with duplicates = 'update') */
    update: Map<string, Record<string, unknown>>
    skipped: { name: string, reason: string }[]
}

/**
 * Splits the chosen hosts into new entries and duplicates (same host + port + user as a host in the
 * list, or earlier in this import). Duplicates are skipped, or with 'update' their connection
 * fields are refreshed (name and group stay as the user arranged them).
 */
export function planImport (hosts: InventoryHost[], baseGroup: string | undefined, existing: ExistingHost[], duplicates: 'skip' | 'update', random: () => string): ImportPlan {
    const taken = new Set(existing.map(e => e.id))
    const plan: ImportPlan = { add: [], update: new Map(), skipped: [] }
    const added: { host: string, port: number, user?: string }[] = []
    for (const h of hosts) {
        if (added.some(a => sameTarget(a, h))) {
            plan.skipped.push({ name: h.name, reason: t('listed twice in the inventory') })
            continue
        }
        const fields = hostFields(h, baseGroup)
        const dup = existing.find(e => sameTarget(e, h))
        if (dup) {
            if (duplicates === 'update' && dup.editable) {
                const { name: _name, group: _group, host: _host, ...rest } = fields
                plan.update.set(dup.id, {
                    privateKeys: undefined, jumpHost: undefined, proxyCommand: undefined, agentForward: undefined, ...rest,
                })
            } else {
                plan.skipped.push({ name: h.name, reason: dup.editable ? t('already in the host list') : t('already in ~/.ssh/config') })
            }
            added.push(h)
            continue
        }
        const id = newHostId(h.name, x => taken.has(x), random)
        taken.add(id)
        added.push(h)
        plan.add.push({ id, ...fields })
    }
    return plan
}

// ---- summary -------------------------------------------------------------------------------

export interface SummaryInput {
    source: string
    parsed: InventoryParseResult
    /** Hosts the user chose (their skipped values are listed) */
    chosen: InventoryHost[]
    added: { name: string, group?: string }[]
    updated: string[]
    skipped: { name: string, reason: string }[]
}

/** Plain text for the read-only summary tab; never contains variable values */
export function formatImportSummary (s: SummaryInput): string {
    const out: string[] = []
    out.push(t('Import from {0} ({1})', s.source, s.parsed.format.toUpperCase()))
    out.push('')
    out.push(t('Added: {0} · Updated: {1} · Skipped: {2}', s.added.length, s.updated.length, s.skipped.length + s.parsed.excluded.length))
    if (s.added.length) {
        out.push('', t('Added hosts:'))
        for (const a of s.added) {
            out.push(`  ${a.name}${a.group ? `  → ${a.group}` : ''}`)
        }
    }
    if (s.updated.length) {
        out.push('', t('Updated hosts:'))
        for (const u of s.updated) {
            out.push(`  ${u}`)
        }
    }
    const notImported = [...s.skipped, ...s.parsed.excluded]
    if (notImported.length) {
        out.push('', t('Hosts not imported:'))
        for (const x of notImported) {
            out.push(`  ${x.name}: ${x.reason}`)
        }
    }
    const byReason = new Map<SkipReason, Map<string, Set<string>>>()
    for (const h of s.chosen) {
        for (const v of h.skipped) {
            const names = byReason.get(v.reason) ?? new Map<string, Set<string>>()
            byReason.set(v.reason, names)
            names.set(v.name, (names.get(v.name) ?? new Set()).add(h.name))
        }
    }
    const titles: Record<SkipReason, () => string> = {
        secret: () => t('Secrets — never stored (enter passwords on the first connection; they go to the OS keychain):'),
        unsupported: () => t('Connection settings Dari can\'t express (left out):'),
        template: () => t('Jinja templates (not evaluated, left out):'),
        other: () => t('Other variables (used by playbooks, not for connecting; left out):'),
    }
    for (const reason of ['secret', 'unsupported', 'template', 'other'] as SkipReason[]) {
        const names = byReason.get(reason)
        if (!names?.size) {
            continue
        }
        out.push('', titles[reason]())
        for (const [name, hosts] of [...names].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
            const list = [...hosts]
            out.push(`  ${name}  (${list.length <= 3 ? list.join(', ') : t('{0} hosts', list.length)})`)
        }
    }
    if (s.parsed.problems.length) {
        out.push('', t('Problems in the file:'))
        for (const p of s.parsed.problems) {
            out.push(p.line ? `  ${t('line {0}', p.line)}: ${p.message}` : `  ${p.message}`)
        }
    }
    return out.join('\n') + '\n'
}
