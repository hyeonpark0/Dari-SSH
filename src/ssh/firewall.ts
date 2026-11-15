/**
 * The firewall of a server, read-only: which one is in charge (ufw, firewalld, nftables,
 * iptables / iptables-nft) and whether it is active, the default policies, the rules (port,
 * protocol, source, action) and the raw ruleset. Reading needs root: as is first, then through
 * passwordless `sudo -n` (never asks for a password). Changes are commands for the UI to type into
 * a terminal, so the user sees and confirms them; nothing is installed or changed from here.
 * The listening ports (PORTS_SCRIPT) come in the same run, for a best-effort cross-check.
 * No `vscode` import (unit tested).
 */
import { isLoopback, ListeningPort, parsePorts, PORTS_MARKER, PORTS_SCRIPT } from './listeningPorts'
import { classifySudoError, SudoProblem } from './systemd'

export type FirewallKind = 'ufw' | 'firewalld' | 'nftables' | 'iptables'

export const FIREWALL_MARKER = '@@dari-firewall 1'

/**
 * Sent on stdin of `sh -s`. `run TAG COMMAND…` runs the command as is and, when that fails for an
 * account other than root, through `sudo -n`; it prints "@@out TAG plain|sudo|root EXITCODE" and
 * the output, and "@@sudo TAG CODE MESSAGE" when sudo itself refused.
 */
export const FIREWALL_SCRIPT = [
    'export LC_ALL=C',
    // ufw, nft, iptables live in sbin, which is not on a normal account's PATH (Debian)
    'PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"',
    `echo '${FIREWALL_MARKER}'`,
    'U=$(id -u)',
    'echo "@@uid $U"',
    'echo "@@ssh $SSH_CONNECTION"',
    'run() {',
    '  T=$1; shift; V=plain; [ "$U" = 0 ] && V=root',
    '  O=$("$@" 2>&1); R=$?',
    '  if [ $R -ne 0 ] && [ "$U" != 0 ]; then',
    '    if command -v sudo >/dev/null 2>&1; then S=$(sudo -n "$@" 2>&1); SR=$?; else S="sudo: not found"; SR=127; fi',
    '    case "$S" in',
    '      sudo:*) echo "@@sudo $T $SR $(printf "%s\\n" "$S" | head -n 1)" ;;',
    '      *) O=$S; R=$SR; V=sudo ;;',
    '    esac',
    '  fi',
    '  echo "@@out $T $V $R"; printf "%s\\n" "$O"',
    '}',
    'A=',
    'if command -v ufw >/dev/null 2>&1; then',
    "  echo '@@has ufw'",
    "  [ -r /etc/ufw/ufw.conf ] && echo \"@@ufwconf $(sed -n 's/^ENABLED=//p' /etc/ufw/ufw.conf | tr -d '\\\"')\"",
    '  run ufw ufw status verbose',
    '  case "$O" in',
    '    *"Status: active"*) A=ufw; run ufwnum ufw status numbered ;;',
    '    *"Status: inactive"*) ;;',
    "    *) grep -qi '^ENABLED=yes' /etc/ufw/ufw.conf 2>/dev/null && A=ufw ;;",
    '  esac',
    'fi',
    'if [ -z "$A" ] && command -v firewall-cmd >/dev/null 2>&1; then',
    "  echo '@@has firewalld'",
    '  echo "@@fwunit $(systemctl is-active firewalld 2>/dev/null)"',
    '  run fwstate firewall-cmd --state',
    '  if [ "$R" = 0 ]; then',
    '    A=firewalld',
    '    run fwdefault firewall-cmd --get-default-zone; D=$O',
    '    run fwactive firewall-cmd --get-active-zones',
    "    Z=$(printf '%s\\n' \"$O\" | grep -v '^[[:space:]]' | sed 's/ .*//')",
    '    SV=',
    "    for z in $(printf '%s\\n%s\\n' \"$D\" \"$Z\" | grep . | sort -u); do",
    '      run fwzone firewall-cmd --zone="$z" --list-all',
    "      SV=\"$SV $(printf '%s\\n' \"$O\" | sed -n 's/^ *services: //p; s/.*service name=\"\\([^\"]*\\)\".*/\\1/p')\"",
    '    done',
    // the ports of the services the zones allow: the service files are readable by everyone
    "    for s in $(echo $SV | tr ' ' '\\n' | sort -u); do",
    '      for f in /etc/firewalld/services/$s.xml /usr/lib/firewalld/services/$s.xml; do',
    "        if [ -r \"$f\" ]; then echo \"@@svc $s\"; grep -o '<port [^>]*>' \"$f\"; break; fi",
    '      done',
    '    done',
    "  elif systemctl is-active -q firewalld 2>/dev/null; then A=firewalld",
    '  fi',
    'fi',
    'if [ -z "$A" ]; then',
    "  command -v nft >/dev/null 2>&1 && { echo '@@has nft'; run nft nft -a list ruleset; }",
    '  if command -v iptables >/dev/null 2>&1; then',
    "    echo '@@has iptables'",
    '    echo "@@iptv $(iptables -V 2>&1 | head -n 1)"',
    '    run ipt iptables -S',
    '    command -v ip6tables >/dev/null 2>&1 && run ip6t ip6tables -S',
    '  fi',
    'fi',
    "echo '@@end'",
    PORTS_SCRIPT,
].join('\n')

export type RuleAction = 'allow' | 'deny' | 'reject' | 'limit'

export interface FirewallRule {
    action: RuleAction
    direction: 'in' | 'out' | 'fwd'
    /** "22", "80,443", "60000:61000"; an item may carry its own protocol ("546/udp"). None: every port */
    ports?: string
    /** tcp, udp, icmp…; none: any */
    protocol?: string
    /** Source address or network; none: anywhere */
    from?: string
    /** Destination address the rule names */
    to?: string
    /** Network interface the rule names */
    iface?: string
    /** firewalld service or ufw application profile */
    service?: string
    /** firewalld zone */
    zone?: string
    /** IPv6 only */
    v6?: boolean
    comment?: string
    /** Matches existing connections only (ct state / conntrack), not new ones */
    established?: boolean
    /** Has conditions this module does not read: the cross-check stops at such a rule */
    unknown?: boolean
    /** nftables "inet filter input", iptables "INPUT" */
    chain?: string
    /** ufw rule number, nftables handle */
    id?: string
    /** The rule as the firewall prints it */
    text: string
    /** Commands (without sudo) that delete the rule; none: it cannot be deleted on its own */
    remove?: string[]
}

export interface FirewallZone {
    name: string
    isDefault: boolean
    target: string
    interfaces: string[]
    sources: string[]
    services: string[]
    ports: string[]
    richRules: string[]
}

/** An nftables chain, or an iptables one (family ip / ip6, table filter) */
export interface FirewallChain {
    family: string
    table: string
    name: string
    /** input, output, forward…; none: a regular chain (reached by a jump) */
    hook?: string
    policy?: string
    /** In a table iptables-nft manages */
    managed: boolean
    rules: FirewallRule[]
}

export type ReadVia = 'root' | 'sudo' | 'plain'

export interface FirewallReport {
    uid: number
    /** The SSH server's port of this connection (from SSH_CONNECTION) */
    sshPort?: number
    /** Firewall tools on the server */
    installed: FirewallKind[]
    /** The firewall in charge, or the one that could not be read */
    kind?: FirewallKind
    /** Undefined: not known (it could not be read) */
    active?: boolean
    via?: ReadVia
    /** Reading the firewall needs root, and passwordless sudo was refused */
    needsRoot: boolean
    sudoProblem?: SudoProblem
    /** iptables: "nf_tables" or "legacy" */
    variant?: string
    defaults: { incoming?: string, outgoing?: string, routed?: string }
    rules: FirewallRule[]
    /** firewalld: the default zone and the active ones */
    zones: FirewallZone[]
    /** nftables / iptables: the chains hooked into the traffic */
    chains: FirewallChain[]
    /** What the firewall printed, under the commands (for a read-only tab) */
    raw: string
    /** The firewall's own error, when reading failed for another reason than permissions */
    error?: string
    /** TCP ports programs listen on */
    ports: ListeningPort[]
}

interface Block { tag: string, via: ReadVia, code: number, lines: string[], sudo?: { code: number, message: string } }

const text = (b: Block): string => b.lines.join('\n').replace(/\s+$/, '')

const NOT_ALLOWED = /need to be root|must be root|permission denied|operation not permitted|not authorized|authorization failed|superuser/i

function readCommandOf (b: Block): string {
    switch (b.tag) {
        case 'ufw': return 'ufw status verbose'
        case 'ufwnum': return 'ufw status numbered'
        case 'fwstate': return 'firewall-cmd --state'
        case 'fwdefault': return 'firewall-cmd --get-default-zone'
        case 'fwactive': return 'firewall-cmd --get-active-zones'
        case 'fwzone': return `firewall-cmd --zone=${(b.lines[0] ?? '').trim().split(' ')[0]} --list-all`
        case 'nft': return 'nft -a list ruleset'
        case 'ipt': return 'iptables -S'
        case 'ip6t': return 'ip6tables -S'
        default: return b.tag
    }
}

/** A host or network, not a port spec like "60000:61000" */
function isAddress (s: string): boolean {
    return /^\d{1,3}(\.\d{1,3}){3}(\/\d+)?$/.test(s) || /^[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*(\/\d+)?$/i.test(s)
}

function hostOnly (address: string): string {
    return address.replace(/^([\d.]+)\/32$/, '$1').replace(/^([0-9a-f:]+)\/128$/i, '$1')
}

const UFW_RULE = /^(?:\[\s*(\d+)\]\s+)?(.+?)\s+(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+?)\s*$/

/** "Anywhere", "10.0.0.0/8", "172.17.0.2 3306/tcp", "22/tcp", "80,443/tcp", "OpenSSH", "Anywhere/udp" */
function ufwEndpoint (s: string): { address?: string, ports?: string, protocol?: string, app?: string } {
    const words = s.split(' ').filter(Boolean)
    let address: string | undefined
    let protocol: string | undefined
    const any = /^Anywhere(?:\/(\w+))?$/.exec(words[0] ?? '')
    if (any) {
        protocol = any[1]
        words.shift()
    } else if (words[0] && isAddress(words[0])) {
        address = words.shift()
    }
    const rest = words.join(' ')
    const p = /^([\d,:]+)(?:\/(\w+))?$/.exec(rest)
    if (p) {
        return { address, ports: p[1], protocol: p[2] ?? protocol }
    }
    return { address, protocol, app: rest || undefined }
}

/** Copies the defined values only (the rules stay small and compare well in tests) */
function defined<T extends object> (o: T): T {
    return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
}

/** A rule line of `ufw status verbose` or `ufw status numbered` */
export function parseUfwRule (line: string): FirewallRule | undefined {
    const m = UFW_RULE.exec(line.trim())
    if (!m || m[2] === 'To' || m[2].startsWith('--')) {
        return undefined
    }
    const [, id, toField, act, dir] = m
    let to = toField
    let from = m[5]
    let comment: string | undefined
    const c = /\s+#\s?(.*)$/.exec(from)
    if (c) {
        comment = c[1].trim()
        from = from.slice(0, c.index)
    }
    from = from.replace(/\s+\(out\)$/, '').trim()
    const v6 = /\(v6\)/.test(to) || /\(v6\)/.test(from)
    to = to.replace(/ \(v6\)/g, '').trim()
    from = from.replace(/ \(v6\)/g, '').trim()
    let iface: string | undefined
    const on = / on (\S+)$/.exec(to)
    if (on) {
        iface = on[1]
        to = to.slice(0, on.index)
    }
    let service: string | undefined
    const app = / \(([^()]+)\)$/.exec(to)
    if (app) {
        service = app[1]
        to = to.slice(0, app.index)
    }
    const target = ufwEndpoint(to)
    const source = ufwEndpoint(from)
    return defined<FirewallRule>({
        action: act.toLowerCase() as RuleAction,
        direction: dir === 'OUT' ? 'out' : dir === 'FWD' ? 'fwd' : 'in',
        ports: target.ports,
        protocol: target.protocol ?? source.protocol,
        from: source.address,
        to: target.address,
        iface,
        service: service ?? target.app,
        v6: v6 || undefined,
        comment,
        // a source port or a source application: not read here
        unknown: source.ports || source.app ? true : undefined,
        id,
        text: line.trim().replace(/^\[\s*\d+\]\s*/, '').replace(/\s{2,}/g, '  '),
        remove: id ? [`ufw delete ${id}`] : undefined,
    })
}

function parseUfw (verbose: string, numbered: string | undefined, report: FirewallReport): void {
    const def = /^Default: (.*)$/m.exec(verbose)
    for (const m of def ? def[1].matchAll(/(\w+) \((incoming|outgoing|routed)\)/g) : []) {
        report.defaults[m[2] as 'incoming' | 'outgoing' | 'routed'] = m[1]
    }
    const parse = (s: string): FirewallRule[] => s.split('\n').map(parseUfwRule).filter((r): r is FirewallRule => !!r)
    const shown = parse(verbose)
    // numbered has the rule numbers (to delete one), verbose the ports of application profiles
    const rules = numbered ? parse(numbered) : shown
    const appPorts = new Map<string, FirewallRule>()
    for (const r of shown) {
        if (r.service && r.ports) {
            appPorts.set(r.service, r)
        }
    }
    for (const r of rules) {
        if (!r.service || r.ports) {
            continue
        }
        const known = appPorts.get(r.service)
        if (known) {
            r.ports = known.ports
            if (known.protocol) {
                r.protocol = known.protocol
            }
        } else {
            r.unknown = true
        }
    }
    report.rules = rules
}

function zoneField (lines: string[], key: string): string {
    const line = lines.find(l => l.trimStart().startsWith(`${key}:`))
    return line ? line.slice(line.indexOf(':') + 1).trim() : ''
}

/** `firewall-cmd --zone=… --list-all` */
export function parseZone (s: string, defaultZone?: string): FirewallZone {
    const lines = s.split('\n')
    const name = lines[0].trim().split(' ')[0]
    const words = (key: string): string[] => zoneField(lines, key).split(/\s+/).filter(Boolean)
    const rich = lines.findIndex(l => l.trim().startsWith('rich rules:'))
    return {
        name, isDefault: name === defaultZone || /\(.*default.*\)/.test(lines[0]),
        target: zoneField(lines, 'target') || 'default',
        interfaces: words('interfaces'), sources: words('sources'), services: words('services'), ports: words('ports'),
        richRules: rich < 0 ? [] : lines.slice(rich + 1).filter(l => /^\s/.test(l) && l.trim()).map(l => l.trim()),
    }
}

type ServicePorts = Map<string, { port: string, protocol: string }[]>

function portItems (ports: { port: string, protocol: string }[]): { ports?: string, protocol?: string } {
    const list = ports.filter(p => p.port)
    if (!list.length) {
        return {}
    }
    const protocols = [...new Set(list.map(p => p.protocol))]
    return protocols.length === 1
        ? { ports: list.map(p => p.port.replace('-', ':')).join(','), protocol: protocols[0] }
        : { ports: list.map(p => `${p.port.replace('-', ':')}/${p.protocol}`).join(',') }
}

function targetAction (target: string): RuleAction | undefined {
    switch (target) {
        case 'ACCEPT': return 'allow'
        case 'DROP': return 'deny'
        case '%%REJECT%%':
        case 'REJECT': return 'reject'
        default: return undefined
    }
}

/** `rule family="ipv4" source address="10.0.0.0/8" port port="5432" protocol="tcp" accept` */
export function parseRichRule (rule: string, zone: FirewallZone, services: ServicePorts): FirewallRule {
    const attr = (re: RegExp): string | undefined => re.exec(rule)?.[1]
    const verdict = /\b(accept|reject|drop|mark)\b/.exec(rule.replace(/"[^"]*"/g, '""'))?.[1]
    const from = attr(/source address="([^"]+)"/)
    const service = attr(/service name="([^"]+)"/)
    const known = service ? services.get(service) : undefined
    const unknown = !verdict || verdict === 'mark' || (service !== undefined && !known) ||
        /\bNOT\b|ipset=|mac=|forward-port|masquerade|icmp-block|icmp-type|protocol value=|source-port/.test(rule)
    return defined<FirewallRule>({
        action: verdict === 'accept' ? 'allow' : verdict === 'drop' ? 'deny' : 'reject',
        direction: 'in',
        ports: attr(/\bport port="([^"]+)"/)?.replace('-', ':'),
        protocol: attr(/\bport port="[^"]+" protocol="(\w+)"/) ?? attr(/\bport protocol="(\w+)" port="[^"]+"/),
        ...known ? portItems(known) : {},
        from: from ? hostOnly(from) : zone.sources.length ? zone.sources.join(', ') : undefined,
        to: attr(/destination address="([^"]+)"/),
        service,
        zone: zone.name,
        v6: /family="ipv6"/.test(rule) || undefined,
        unknown: unknown || undefined,
        text: rule,
        remove: rule.includes("'") ? undefined : [`firewall-cmd --permanent --zone=${zone.name} --remove-rich-rule='${rule}'`, 'firewall-cmd --reload'],
    })
}

function zoneRules (zone: FirewallZone, services: ServicePorts): FirewallRule[] {
    const base = defined({
        direction: 'in' as const, zone: zone.name,
        from: zone.sources.length ? zone.sources.join(', ') : undefined,
        iface: zone.interfaces.length ? zone.interfaces.join(', ') : undefined,
    })
    const rules: FirewallRule[] = []
    for (const s of zone.services) {
        const known = services.get(s)
        rules.push({
            action: 'allow', ...base, service: s, ...portItems(known ?? []), ...known ? {} : { unknown: true },
            text: `${zone.name}: service ${s}`,
            remove: [`firewall-cmd --permanent --zone=${zone.name} --remove-service=${s}`, 'firewall-cmd --reload'],
        })
    }
    for (const p of zone.ports) {
        const [port, protocol] = p.split('/')
        rules.push({
            action: 'allow', ...base, ports: port.replace('-', ':'), ...protocol ? { protocol } : {},
            text: `${zone.name}: port ${p}`,
            remove: [`firewall-cmd --permanent --zone=${zone.name} --remove-port=${p}`, 'firewall-cmd --reload'],
        })
    }
    rules.push(...zone.richRules.map(r => parseRichRule(r, zone, services)))
    // a zone for some sources or interfaces that accepts (trusted) or drops everything
    const action = targetAction(zone.target)
    if (action && (zone.sources.length || zone.interfaces.length)) {
        rules.push({ action, ...base, text: `${zone.name}: target ${zone.target}` })
    }
    return rules
}

function normalizePorts (s: string): string {
    return s.replace(/[{}\s]/g, '').replace(/-/g, ':')
}

/** One rule line of `nft -a list ruleset`; undefined for lines without a verdict (counters, logging) */
export function parseNftRule (line: string, chain: FirewallChain): FirewallRule | undefined {
    let s = line.trim()
    let id: string | undefined
    const h = /\s*# handle (\d+)$/.exec(s)
    if (h) {
        id = h[1]
        s = s.slice(0, h.index)
    }
    const shown = s
    let comment: string | undefined
    s = s.replace(/\bcomment "([^"]*)"/, (_, c: string) => {
        comment = c
        return ' '
    })
    s = ` ${s.replace(/\bcounter(?: packets \d+ bytes \d+)?/g, ' ').replace(/\blog(?: prefix "[^"]*")?(?: level \w+)?(?: flags \S+)?/g, ' ')} `
    const take = (re: RegExp): RegExpExecArray | null => {
        const m = re.exec(s)
        if (m) {
            s = `${s.slice(0, m.index)} ${s.slice(m.index + m[0].length)}`
        }
        return m
    }
    const verdict = take(/\s(accept|drop|reject(?: with [\w-]+(?: [\w-]+)?)?|jump \S+|goto \S+|return|queue\b.*)\s*$/)
    if (!verdict) {
        return undefined
    }
    const v = verdict[1]
    const state = take(/\sct state ([\w,]+)/)
    const iif = take(/\s(?:iif|iifname|oif|oifname) "?([^"\s]+)"?/)
    const saddr = take(/\s(ip6?) saddr (\{[^}]*\}|\S+)/)
    const daddr = take(/\s(ip6?) daddr (\{[^}]*\}|\S+)/)
    const proto = take(/\s(?:ip protocol|meta l4proto|ip6 nexthdr) (\w[\w-]*)/)
    const dport = take(/\s(tcp|udp|th) dport (\{[^}]*\}|\S+)/)
    const icmp = take(/\s(icmp|icmpv6) type (\{[^}]*\}|\S+)/)
    const ports = dport ? normalizePorts(dport[2]) : undefined
    const v6 = chain.family === 'ip6' || saddr?.[1] === 'ip6' || daddr?.[1] === 'ip6'
    const unknown = !/^(accept|drop|reject)/.test(v) || s.trim() !== '' || (ports !== undefined && !/^[\d,:]+$/.test(ports))
    return defined<FirewallRule>({
        action: v === 'accept' ? 'allow' : v === 'drop' ? 'deny' : 'reject',
        direction: chain.hook === 'output' ? 'out' : chain.hook === 'forward' ? 'fwd' : 'in',
        ports,
        protocol: icmp?.[1] ?? (dport && dport[1] !== 'th' ? dport[1] : proto?.[1].replace(/^ipv6-icmp$/, 'icmpv6')),
        from: saddr ? saddr[2].replace(/[{}]/g, '').split(',').map(a => hostOnly(a.trim())).join(', ') : undefined,
        to: daddr?.[2],
        iface: iif?.[1],
        v6: v6 || undefined,
        comment,
        established: state && !state[1].split(',').includes('new') ? true : undefined,
        unknown: unknown || undefined,
        chain: `${chain.family} ${chain.table} ${chain.name}`,
        id,
        text: shown,
        remove: id ? [`nft delete rule ${chain.family} ${chain.table} ${chain.name} handle ${id}`] : undefined,
    })
}

/** `nft -a list ruleset` */
export function parseNft (s: string): FirewallChain[] {
    const managed = new Set<string>()
    const chains: FirewallChain[] = []
    const stack: string[] = []
    let family = ''
    let table = ''
    let chain: FirewallChain | undefined
    for (const raw of s.split('\n')) {
        const line = raw.trim()
        const warn = /^# Warning: table (\S+) (\S+) is managed by iptables-nft/.exec(line)
        if (warn) {
            managed.add(`${warn[1]} ${warn[2]}`)
            continue
        }
        if (!line || line.startsWith('#')) {
            continue
        }
        const t = /^table (\S+) (\S+) \{/.exec(line)
        if (t && !stack.length) {
            [, family, table] = t
            stack.push('table')
            continue
        }
        const c = /^chain (\S+) \{/.exec(line)
        if (c && stack.length === 1) {
            // nft warns once per ruleset; iptables-nft's chains are the upper-case built-in ones
            const builtin = /^(ip|ip6)$/.test(family) && /^(INPUT|OUTPUT|FORWARD|PREROUTING|POSTROUTING)$/.test(c[1])
            chain = { family, table, name: c[1], managed: managed.has(`${family} ${table}`) || builtin, rules: [] }
            chains.push(chain)
            stack.push('chain')
            continue
        }
        if (line === '}') {
            if (stack.pop() === 'chain') {
                chain = undefined
            }
            continue
        }
        if (/\{(\s*#.*)?$/.test(line)) {
            // a set, map, flowtable…
            stack.push('other')
            continue
        }
        if (!chain || stack[stack.length - 1] !== 'chain') {
            continue
        }
        const hook = /^type \S+ hook (\S+)[^;]*;(?:\s*policy (\w+);)?/.exec(line)
        if (hook) {
            chain.hook = hook[1]
            chain.policy = hook[2] ?? 'accept'
            continue
        }
        const rule = parseNftRule(line, chain)
        if (rule) {
            chain.rules.push(rule)
        }
    }
    return chains
}

function splitArgs (s: string): string[] {
    return s.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []
}

const IPT_HOOKS: Record<string, string> = { INPUT: 'input', OUTPUT: 'output', FORWARD: 'forward' }

/** One `-A CHAIN …` line of `iptables -S`; undefined for rules without a verdict (LOG, counters) */
function parseIptablesRule (line: string, args: string[], chain: FirewallChain, tool: string): FirewallRule | undefined {
    const r: Partial<FirewallRule> = {}
    let target: string | undefined
    let unknown = false
    for (let i = 2; i < args.length; i++) {
        const next = (): string => args[++i] ?? ''
        switch (args[i]) {
            case '-p': {
                const p = next()
                if (p !== 'all') {
                    r.protocol = p
                }
                break
            }
            case '-m': next(); break
            case '--dport': case '--dports': case '--destination-port': case '--destination-ports': r.ports = next(); break
            case '-s': r.from = hostOnly(next()); break
            case '-d': r.to = hostOnly(next()); break
            case '-i': case '-o': r.iface = next(); break
            case '--ctstate': case '--state':
                if (!next().split(',').includes('NEW')) {
                    r.established = true
                }
                break
            case '-j': case '-g': target = next(); break
            case '--reject-with': case '--icmp-type': case '--icmpv6-type': case '--log-prefix': case '--log-level': next(); break
            case '--comment': r.comment = next().replace(/^"|"$/g, ''); break
            default: unknown = true
        }
    }
    if (!target || target === 'LOG') {
        return undefined
    }
    if (!['ACCEPT', 'DROP', 'REJECT'].includes(target) || (r.ports !== undefined && !/^[\d,:]+$/.test(r.ports))) {
        unknown = true
    }
    return defined<FirewallRule>({
        action: target === 'DROP' ? 'deny' : target === 'REJECT' ? 'reject' : 'allow',
        direction: chain.hook === 'output' ? 'out' : chain.hook === 'forward' ? 'fwd' : 'in',
        ...r,
        v6: chain.family === 'ip6' || undefined,
        unknown: unknown || undefined,
        chain: chain.name,
        text: line,
        remove: [`${tool} -D ${line.slice(line.indexOf(args[1]))}`],
    })
}

/** `iptables -S` (family ip) or `ip6tables -S` (ip6) */
export function parseIptables (s: string, family: 'ip' | 'ip6'): FirewallChain[] {
    const chains = new Map<string, FirewallChain>()
    const chainOf = (name: string): FirewallChain => {
        let c = chains.get(name)
        if (!c) {
            c = { family, table: 'filter', name, ...IPT_HOOKS[name] ? { hook: IPT_HOOKS[name] } : {}, managed: false, rules: [] }
            chains.set(name, c)
        }
        return c
    }
    for (const raw of s.split('\n')) {
        const line = raw.trim()
        const args = splitArgs(line)
        if (args[0] === '-P' && args.length >= 3) {
            chainOf(args[1]).policy = args[2].toLowerCase()
        } else if (args[0] === '-N' && args[1]) {
            chainOf(args[1])
        } else if (args[0] === '-A' && args[1]) {
            const chain = chainOf(args[1])
            const rule = parseIptablesRule(line, args, chain, family === 'ip6' ? 'ip6tables' : 'iptables')
            if (rule) {
                chain.rules.push(rule)
            }
        }
    }
    return [...chains.values()]
}

/** An input chain that filters anything */
function filters (c: FirewallChain): boolean {
    return c.hook === 'input' && (c.policy !== 'accept' || c.rules.length > 0)
}

function chainDefaults (chains: FirewallChain[]): FirewallReport['defaults'] {
    const policy = (hook: string): string | undefined => {
        const list = chains.filter(c => c.hook === hook && c.policy && c.family !== 'ip6')
        return list.find(c => c.policy !== 'accept')?.policy ?? list[0]?.policy
    }
    return defined({ incoming: policy('input'), outgoing: policy('output'), routed: policy('forward') })
}

interface Parsed {
    blocks: Block[]
    values: Map<string, string>
    services: ServicePorts
    installed: FirewallKind[]
}

function parseBlocks (lines: string[]): Parsed {
    const p: Parsed = { blocks: [], values: new Map(), services: new Map(), installed: [] }
    const sudo = new Map<string, { code: number, message: string }>()
    const svcTags = new Map<string, string[]>()
    let current: string[] | undefined
    for (const line of lines) {
        const out = /^@@out (\S+) (plain|sudo|root) (-?\d+)$/.exec(line)
        const refused = /^@@sudo (\S+) (-?\d+) ?(.*)$/.exec(line)
        const svc = /^@@svc (\S+)$/.exec(line)
        const value = /^@@([a-z]+)(?: (.*))?$/.exec(line)
        if (out) {
            const block: Block = { tag: out[1], via: out[2] as ReadVia, code: Number(out[3]), lines: [] }
            const s = sudo.get(out[1])
            if (s) {
                block.sudo = s
                sudo.delete(out[1])
            }
            p.blocks.push(block)
            current = block.lines
        } else if (refused) {
            sudo.set(refused[1], { code: Number(refused[2]), message: refused[3] })
            current = undefined
        } else if (svc) {
            current = []
            svcTags.set(svc[1], current)
        } else if (value) {
            if (value[1] === 'has') {
                p.installed.push((value[2] === 'nft' ? 'nftables' : value[2]) as FirewallKind)
            } else {
                p.values.set(value[1], value[2] ?? '')
            }
            current = undefined
        } else {
            current?.push(line)
        }
    }
    // <port protocol="tcp" port="22"/>
    for (const [name, tags] of svcTags) {
        p.services.set(name, tags.flatMap(tag => {
            const protocol = /protocol="(\w+)"/.exec(tag)?.[1]
            return protocol ? [{ port: /port="([\d-]*)"/.exec(tag)?.[1] ?? '', protocol }] : []
        }))
    }
    return p
}

export function parseFirewall (stdout: string): FirewallReport {
    const all = stdout.replace(/\r/g, '').split('\n')
    const start = all.indexOf(FIREWALL_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const end = all.indexOf('@@end', start)
    const { blocks, values, services, installed } = parseBlocks(all.slice(start + 1, end < 0 ? undefined : end))
    const report: FirewallReport = { uid: Number(values.get('uid') ?? -1), installed, needsRoot: false, defaults: {}, rules: [], zones: [], chains: [], raw: '', ports: [] }
    const ssh = (values.get('ssh') ?? '').trim().split(/\s+/)
    if (ssh.length === 4 && Number(ssh[3]) > 0) {
        report.sshPort = Number(ssh[3])
    }
    const variant = /\((nf_tables|legacy)\)/.exec(values.get('iptv') ?? '')?.[1]
    if (variant) {
        report.variant = variant
    }
    report.raw = blocks.map(b => `# ${b.via === 'sudo' ? 'sudo ' : ''}${readCommandOf(b)}${b.code ? ` (exit code ${b.code})` : ''}\n${text(b)}`).join('\n\n') + '\n'
    const block = (tag: string): Block | undefined => blocks.find(b => b.tag === tag)
    const ok = (b: Block | undefined): b is Block => b?.code === 0
    // firewalls that could not be read for lack of root, in the order of preference
    const unreadable: { kind: FirewallKind, block: Block }[] = []
    const denied = (kind: FirewallKind, b: Block | undefined): boolean => {
        if (b && b.code !== 0 && NOT_ALLOWED.test(text(b))) {
            unreadable.push({ kind, block: b })
            return true
        }
        return false
    }
    const use = (kind: FirewallKind, b: Block): void => {
        report.kind = kind
        report.active = true
        report.via = b.via
    }

    const ufw = block('ufw')
    if (ufw && /^Status: active/m.test(text(ufw))) {
        use('ufw', ufw)
        const numbered = block('ufwnum')
        parseUfw(text(ufw), ok(numbered) ? text(numbered) : undefined, report)
    } else if (values.get('ufwconf') !== 'no' && denied('ufw', ufw) && values.get('ufwconf') === 'yes') {
        // ufw.conf (readable by everyone) says it is on
        report.kind = 'ufw'
        report.active = true
    }

    const state = block('fwstate')
    if (!report.kind && ok(state) && text(state) === 'running') {
        use('firewalld', state)
        const fwdefault = block('fwdefault')
        const defaultZone = fwdefault ? text(fwdefault).trim() : undefined
        report.zones = blocks.filter(b => b.tag === 'fwzone' && b.code === 0).map(b => parseZone(text(b), defaultZone))
        report.rules = report.zones.flatMap(z => zoneRules(z, services))
        const main = report.zones.find(z => z.isDefault)
        report.defaults = defined({ incoming: main ? targetAction(main.target) ?? 'reject' : undefined, outgoing: 'allow' })
    } else if (!report.kind && denied('firewalld', state) && values.get('fwunit') === 'active') {
        report.kind = 'firewalld'
    }

    const nft = block('nft')
    const ipt = block('ipt')
    const ip6t = block('ip6t')
    if (!report.kind) {
        const nftChains = ok(nft) ? parseNft(text(nft)) : []
        const iptChains = ok(ipt) ? [...parseIptables(text(ipt), 'ip'), ...ok(ip6t) ? parseIptables(text(ip6t), 'ip6') : []] : []
        if (nftChains.some(c => !c.managed && filters(c))) {
            // native nftables (the iptables-nft tables, if any, are in the same ruleset)
            use('nftables', nft!)
            report.chains = nftChains.filter(c => c.hook)
        } else if (iptChains.some(filters)) {
            use('iptables', ipt!)
            report.chains = iptChains.filter(c => c.hook)
        } else if (nftChains.some(filters)) {
            use('iptables', nft!)
            report.chains = nftChains.filter(c => c.hook)
        } else {
            denied('nftables', nft)
            denied('iptables', ipt)
        }
        if (report.kind) {
            report.rules = report.chains.filter(c => c.hook === 'input' || c.hook === 'output').flatMap(c => c.rules)
            report.defaults = chainDefaults(report.chains)
        }
    }

    if (!report.kind && unreadable.length) {
        report.kind = unreadable[0].kind
    }
    const blocked = report.via === undefined ? unreadable.find(u => u.kind === report.kind) : undefined
    if (blocked) {
        report.needsRoot = true
        const s = blocked.block.sudo
        if (s) {
            report.sudoProblem = classifySudoError(s.code, s.message)
        }
    } else if (!report.kind) {
        report.active = false
        // a read that failed for another reason than permissions
        const failure = [ufw, state, nft, ipt].find(b => b && b.code !== 0 && !/not running|^Status:/m.test(text(b)))
        if (failure) {
            report.error = text(failure).split('\n').find(l => l.trim())?.trim()
        }
    }
    const portsAt = all.indexOf(PORTS_MARKER)
    if (portsAt >= 0) {
        try {
            report.ports = parsePorts(all.slice(portsAt).join('\n')).ports
        } catch {
            // nothing to compare with
        }
    }
    return report
}

export type Verdict = 'open' | 'partial' | 'blocked' | 'unknown'

/** A verdict, and for "partial" the sources that get through */
interface Reach { verdict: Verdict, from: string[] }

/** Whether a rule is about this port and protocol */
export function matchesPort (r: FirewallRule, port: number, protocol: string): boolean {
    if (!r.ports) {
        return !r.protocol || r.protocol === protocol
    }
    return r.ports.split(',').some(item => {
        const [range, own] = item.split('/')
        const p = own ?? r.protocol
        if (p && p !== protocol) {
            return false
        }
        const [a, b] = range.split(':').map(Number)
        return b === undefined ? port === a : port >= a && port <= b
    })
}

const allows = (r: FirewallRule): boolean => r.action === 'allow' || r.action === 'limit'

/** First match wins (ufw, iptables, nftables); rules for some sources only make it "partial" */
function evaluate (rules: FirewallRule[], policy: string | undefined, port: number, protocol: string): Reach {
    const from: string[] = []
    for (const r of rules) {
        if (r.direction !== 'in' || r.v6 || r.established || r.iface === 'lo' || !matchesPort(r, port, protocol)) {
            continue
        }
        if (r.unknown) {
            return { verdict: 'unknown', from }
        }
        if (r.from) {
            if (allows(r)) {
                from.push(r.from)
            }
            continue
        }
        return { verdict: allows(r) ? 'open' : from.length ? 'partial' : 'blocked', from }
    }
    if (!policy) {
        return { verdict: 'unknown', from }
    }
    return { verdict: /^(allow|accept)$/.test(policy) ? 'open' : from.length ? 'partial' : 'blocked', from }
}

/** firewalld: rules that deny come first, then what allows (rich rules, services, ports), then the target */
function zoneReach (report: FirewallReport, zone: FirewallZone, port: number, protocol: string): Reach {
    const rules = report.rules.filter(r => r.zone === zone.name && !r.v6 && matchesPort(r, port, protocol))
    if (rules.some(r => r.unknown)) {
        return { verdict: 'unknown', from: [] }
    }
    // the zone's own rules (a source zone applies all of them to its sources); rich rules with a source are partial
    const scope = zone.sources.join(', ')
    const own = rules.filter(r => !r.from || r.from === scope)
    if (own.some(r => !allows(r))) {
        return { verdict: 'blocked', from: [] }
    }
    if (own.some(allows) || zone.target === 'ACCEPT') {
        return { verdict: 'open', from: [] }
    }
    const from = rules.filter(r => allows(r) && r.from).map(r => r.from!)
    return { verdict: from.length ? 'partial' : 'blocked', from }
}

/** Every chain a packet passes must let it through */
function combine (reaches: Reach[]): Reach {
    const from = [...new Set(reaches.flatMap(r => r.from))]
    for (const verdict of ['unknown', 'blocked', 'partial'] as const) {
        if (reaches.some(r => r.verdict === verdict)) {
            return { verdict, from: verdict === 'partial' ? from : [] }
        }
    }
    return { verdict: 'open', from: [] }
}

function portReach (report: FirewallReport, port: number, protocol: string): Reach {
    if (report.active === false) {
        return { verdict: 'open', from: [] }
    }
    if (!report.active || report.needsRoot) {
        return { verdict: 'unknown', from: [] }
    }
    switch (report.kind) {
        case 'ufw':
            return evaluate(report.rules, report.defaults.incoming, port, protocol)
        case 'firewalld': {
            // traffic from anywhere: the zones of interfaces, else the default zone; source zones add sources
            const withInterfaces = report.zones.filter(z => z.interfaces.length)
            const main = combine((withInterfaces.length ? withInterfaces : report.zones.filter(z => z.isDefault)).map(z => zoneReach(report, z, port, protocol)))
            if (main.verdict === 'open' || main.verdict === 'unknown') {
                return main
            }
            const from = [...main.from]
            for (const z of report.zones.filter(x => x.sources.length && !x.interfaces.length)) {
                const r = zoneReach(report, z, port, protocol)
                from.push(...r.verdict === 'open' ? z.sources : r.from)
            }
            return from.length ? { verdict: 'partial', from: [...new Set(from)] } : main
        }
        default:
            return combine(report.chains
                .filter(c => c.hook === 'input' && (c.family === 'ip' || c.family === 'inet'))
                .map(c => evaluate(c.rules, c.policy, port, protocol)))
    }
}

/** Whether new connections from anywhere reach a port, as far as the rules tell */
export function portVerdict (report: FirewallReport, port: number, protocol = 'tcp'): Verdict {
    return portReach(report, port, protocol).verdict
}

export interface PortFinding {
    /**
     * blocked: a program listens on the network, the firewall blocks it; limited: only some sources
     * get through; unused: the firewall opens it to everyone, nothing listens
     */
    kind: 'blocked' | 'limited' | 'unused'
    port: number
    protocol: 'tcp'
    listener?: ListeningPort
    /** limited: the sources that get through */
    from?: string[]
    /** unused: the rule that opens it */
    rule?: FirewallRule
    /** unused: something listens, on localhost only */
    localOnly?: boolean
}

const ORDER = { blocked: 0, limited: 1, unused: 2 }

/**
 * Best effort: TCP ports a program listens on (beyond localhost) that the firewall blocks or lets
 * in from some sources only, and single TCP ports it opens to everyone with nothing listening.
 * Rules this module does not read make a port "unknown", which is not reported.
 */
export function crossCheck (report: FirewallReport): PortFinding[] {
    if (report.active !== true || report.needsRoot) {
        return []
    }
    const out: PortFinding[] = []
    for (const p of report.ports) {
        if (!p.addresses.some(a => !isLoopback(a))) {
            continue
        }
        const reach = portReach(report, p.port, 'tcp')
        if (reach.verdict === 'blocked') {
            out.push({ kind: 'blocked', port: p.port, protocol: 'tcp', listener: p })
        } else if (reach.verdict === 'partial') {
            out.push({ kind: 'limited', port: p.port, protocol: 'tcp', listener: p, from: reach.from })
        }
    }
    const seen = new Set<number>()
    for (const r of report.rules) {
        if (r.direction !== 'in' || !allows(r) || r.from || r.v6 || r.unknown || r.established || r.iface === 'lo' || !r.ports) {
            continue
        }
        for (const item of r.ports.split(',')) {
            const [port, own] = item.split('/')
            const protocol = own ?? r.protocol
            if (!/^\d+$/.test(port) || (protocol && protocol !== 'tcp') || seen.has(Number(port))) {
                continue
            }
            const n = Number(port)
            const listener = report.ports.find(p => p.port === n)
            if (!listener || listener.addresses.every(isLoopback)) {
                seen.add(n)
                out.push(defined<PortFinding>({ kind: 'unused', port: n, protocol: 'tcp', rule: r, localOnly: listener ? true : undefined }))
            }
        }
    }
    return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.port - b.port)
}

/** Prefixes each command with sudo (unless root) and chains them */
export function withSudo (commands: string[], root: boolean): string {
    return commands.map(c => (root ? c : `sudo ${c}`)).join(' && ')
}

/** What to run in a terminal to read the firewall when sudo wants a password */
export function readCommand (kind: FirewallKind | undefined): string {
    switch (kind) {
        case 'ufw': return 'ufw status verbose'
        case 'firewalld': return 'firewall-cmd --list-all'
        case 'nftables': return 'nft list ruleset'
        default: return 'iptables -S'
    }
}

/** "8080", "8080/udp", "60000:61000/udp", "60000-61000" → port and protocol (tcp unless given) */
export function parsePortSpec (spec: string): { port: string, protocol: 'tcp' | 'udp' } | undefined {
    const m = /^\s*(\d{1,5})(?:\s*[:-]\s*(\d{1,5}))?\s*(?:\/\s*(tcp|udp))?\s*$/i.exec(spec)
    if (!m) {
        return undefined
    }
    const a = Number(m[1])
    const b = m[2] !== undefined ? Number(m[2]) : undefined
    if (a < 1 || a > 65535 || (b !== undefined && (b < a || b > 65535))) {
        return undefined
    }
    return { port: b !== undefined ? `${a}:${b}` : String(a), protocol: (m[3]?.toLowerCase() ?? 'tcp') as 'tcp' | 'udp' }
}

/** The zone new rules go to: the one with interfaces, else the default zone */
function mainZone (report: FirewallReport): string | undefined {
    return (report.zones.find(z => z.interfaces.length) ?? report.zones.find(z => z.isDefault))?.name
}

/**
 * Commands (without sudo) that allow a port from anywhere; undefined when it is not known where.
 * nftables and iptables changes last until the next reboot unless saved.
 */
export function allowCommands (report: FirewallReport, port: string, protocol: 'tcp' | 'udp'): string[] | undefined {
    switch (report.kind) {
        case 'ufw':
            return [`ufw allow ${port}/${protocol}`]
        case 'firewalld': {
            const zone = mainZone(report)
            return zone ? [`firewall-cmd --permanent --zone=${zone} --add-port=${port.replace(':', '-')}/${protocol}`, 'firewall-cmd --reload'] : undefined
        }
        case 'nftables': {
            const c = report.chains.find(x => x.hook === 'input' && !x.managed && (x.family === 'inet' || x.family === 'ip'))
            return c ? [`nft insert rule ${c.family} ${c.table} ${c.name} ${protocol} dport ${port.replace(':', '-')} accept`] : undefined
        }
        case 'iptables':
            return [`iptables -I INPUT -p ${protocol} --dport ${port} -j ACCEPT`]
        default:
            return undefined
    }
}

/** Turns ufw on, allowing the SSH port first so the connection stays */
export function enableUfwCommands (sshPort: number): string[] {
    return [`ufw allow ${sshPort}/tcp`, 'ufw enable']
}

/** Deleting this rule may cut off SSH: it lets the SSH port (or everything) in, or keeps established connections */
export function touchesSsh (r: FirewallRule, sshPort: number): boolean {
    if (r.direction !== 'in' || (r.action !== 'allow' && r.action !== 'limit') || r.iface === 'lo') {
        return false
    }
    if (r.established) {
        return true
    }
    if (!r.ports && r.service && /^(ssh|openssh)$/i.test(r.service)) {
        // a profile whose ports are not known
        return true
    }
    return matchesPort(r, sshPort, 'tcp')
}
