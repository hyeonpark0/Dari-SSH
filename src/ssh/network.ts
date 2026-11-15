/**
 * Network of a server, read-only: interfaces (state, MAC, IPv4/IPv6 addresses, RX/TX bytes), routes
 * and the default gateway, DNS servers and search domains (with systemd-resolved's real upstream
 * servers behind the 127.0.0.53 stub), the host name and /etc/hosts. Read with whatever is there:
 * iproute2 `ip -j` / `ip -o` (also BusyBox `ip`), else /sys/class/net, /proc/net/if_inet6,
 * `ifconfig` (BusyBox or net-tools) or /proc/net/fib_trie, /proc/net/route.
 *
 * And a reachability test from the server: resolve a name (`getent ahosts`, else `nslookup`) and
 * try a TCP connection with the first tool that exists: curl for http(s) URLs, bash's /dev/tcp
 * (under `timeout 3`, or a sleep-and-kill watchdog), `nc -z -w 3`, perl, python3. Nothing is
 * installed. No `vscode` import (unit tested).
 */
import { shellQuote } from '../core/util'

export const NET_MARKER = '@@dari-net 1'
export const REACH_MARKER = '@@dari-reach 1'

/** Seconds a connection attempt may take */
export const CONNECT_TIMEOUT = 3

/** Sent on stdin of `sh -s` */
export const NET_SCRIPT = [
    'export LC_ALL=C',
    // ip and ifconfig live in /sbin on many systems, which is not on a normal account's PATH
    'PATH="$PATH:/sbin:/usr/sbin"',
    `echo '${NET_MARKER}'`,
    'echo "@@uid $(id -u)"',
    'N=$(hostname 2>/dev/null); [ -n "$N" ] || N=$(cat /proc/sys/kernel/hostname 2>/dev/null)',
    'echo "@@hostname $N"',
    'echo "@@conn $SSH_CONNECTION"',
    'T=; timeout 1 true >/dev/null 2>&1 && T="timeout 5"',
    'r() { v=$(cat "$1" 2>/dev/null); echo "${v:--}"; }',
    'IPOK=; command -v ip >/dev/null 2>&1 && ip -o link >/dev/null 2>&1 && IPOK=1',
    'if [ -n "$IPOK" ]; then',
    '  J=$(ip -j addr 2>/dev/null)',
    '  case $J in',
    "    '['*) echo '@@ipj'; printf '%s\\n' \"$J\" ;;",
    "    *) echo '@@ipo'; ip -o addr 2>/dev/null; echo '@@iplink'; ip -o link 2>/dev/null ;;",
    '  esac',
    'else',
    "  echo '@@sys'",
    '  for d in /sys/class/net/*; do',
    '    [ -e "$d/address" ] || continue',
    '    echo "${d##*/} $(r "$d/operstate") $(r "$d/address") $(r "$d/mtu") $(r "$d/flags") $(r "$d/type")"',
    '  done',
    "  echo '@@if6'; cat /proc/net/if_inet6 2>/dev/null",
    "  if command -v ifconfig >/dev/null 2>&1; then echo '@@ifconfig'; ifconfig -a 2>/dev/null",
    "  else echo '@@fib'; cat /proc/net/fib_trie 2>/dev/null; fi",
    'fi',
    "echo '@@dev'; cat /proc/net/dev 2>/dev/null",
    "if [ -n \"$IPOK\" ]; then echo '@@iproute'; ip route 2>/dev/null; echo '@@iproute6'; ip -6 route 2>/dev/null",
    "else echo '@@route'; cat /proc/net/route 2>/dev/null; echo '@@route6'; cat /proc/net/ipv6_route 2>/dev/null; fi",
    'L=$(readlink /etc/resolv.conf 2>/dev/null); [ -n "$L" ] && echo "@@resolvlink $L"',
    "echo '@@resolv'; head -n 200 /etc/resolv.conf 2>&1",
    "if grep -q '^[[:space:]]*nameserver[[:space:]][[:space:]]*127\\.0\\.0\\.53' /etc/resolv.conf 2>/dev/null; then",
    "  [ -r /run/systemd/resolve/resolv.conf ] && { echo '@@upstream'; head -n 200 /run/systemd/resolve/resolv.conf; }",
    '  if command -v resolvectl >/dev/null 2>&1; then',
    "    echo '@@resolvdns'; $T resolvectl dns 2>&1 | head -n 100",
    "    echo '@@resolvdomain'; $T resolvectl domain 2>&1 | head -n 100",
    '  fi',
    'fi',
    "echo '@@hosts'; head -n 2000 /etc/hosts 2>/dev/null",
    "echo '@@end'",
    '',
].join('\n')

export interface NetAddress {
    family: 'inet' | 'inet6'
    address: string
    prefix?: number
    /** "global", "link", "host" */
    scope?: string
}

export interface NetInterface {
    name: string
    /** "UP", "DOWN", "UNKNOWN" (loopback and some virtual links) */
    state?: string
    mac?: string
    mtu?: number
    loopback: boolean
    addresses: NetAddress[]
    rxBytes?: number
    txBytes?: number
    /** Has the address this SSH connection came in on */
    mine: boolean
}

export interface NetRoute {
    family: 4 | 6
    /** "default" or a prefix like "172.17.0.0/16" */
    dest: string
    gateway?: string
    dev?: string
    src?: string
    metric?: number
    proto?: string
    /** The server's own line (`ip route`), else made from /proc */
    line: string
}

export interface DnsInfo {
    nameservers: string[]
    search: string[]
    options: string[]
    /** /etc/resolv.conf points at systemd-resolved's stub (127.0.0.53) */
    stub: boolean
    /** Where /etc/resolv.conf links to */
    link?: string
    /** The servers behind the stub, when they could be read */
    upstream: string[]
    upstreamSearch: string[]
    upstreamSource?: 'resolv.conf' | 'resolvectl'
    /** /etc/resolv.conf could not be read */
    missing: boolean
}

export interface HostsEntry {
    address: string
    names: string[]
}

export type InterfaceSource = 'ip -j' | 'ip -o' | 'ifconfig' | 'sysfs'

export interface NetworkReport {
    uid: number
    hostname: string
    /** The server's address of this SSH connection */
    serverAddress?: string
    interfaces: NetInterface[]
    interfaceSource: InterfaceSource
    routes: NetRoute[]
    routeSource: 'ip' | 'proc'
    gateways: NetRoute[]
    dns: DnsInfo
    hosts: HostsEntry[]
}

function sections (lines: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>()
    let current: string[] | undefined
    for (const line of lines) {
        if (/^@@[a-z0-9]+$/.test(line)) {
            current = []
            out.set(line.slice(2), current)
        } else if (/^@@[a-z0-9]+ /.test(line)) {
            current = undefined
        } else if (current) {
            current.push(line)
        }
    }
    return out
}

function num (s: string | undefined): number | undefined {
    const n = Number(s)
    return s !== undefined && s !== '' && Number.isFinite(n) ? n : undefined
}

/** "fd00dada000000000000000000000002" → "fd00:dada::2" */
export function hexToIpv6 (hex: string): string {
    const groups = (hex.match(/.{4}/g) ?? []).map(g => parseInt(g, 16).toString(16))
    return compressIpv6(groups)
}

function compressIpv6 (groups: string[]): string {
    let best = -1
    let bestLen = 0
    for (let i = 0; i < groups.length;) {
        if (groups[i] !== '0') {
            i++
            continue
        }
        let j = i
        while (j < groups.length && groups[j] === '0') {
            j++
        }
        if (j - i > bestLen) {
            best = i
            bestLen = j - i
        }
        i = j
    }
    if (bestLen < 2) {
        return groups.join(':')
    }
    return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`
}

/** /proc/net/route's little-endian hex "010A1DAC" → "172.29.10.1" */
export function hexToIpv4 (hex: string): string {
    const b = (hex.match(/../g) ?? []).map(x => parseInt(x, 16))
    return b.reverse().join('.')
}

function maskBits (mask: string): number | undefined {
    const parts = mask.split('.').map(Number)
    if (parts.length !== 4 || parts.some(p => !(p >= 0 && p <= 255))) {
        return undefined
    }
    let bits = 0
    for (const p of parts) {
        bits += p.toString(2).split('').filter(c => c === '1').length
    }
    return bits
}

function ipv4ToInt (ip: string): number | undefined {
    const p = ip.split('.').map(Number)
    return p.length === 4 && p.every(x => x >= 0 && x <= 255 && Number.isInteger(x)) ? ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3] : undefined
}

function scopeName (s: string | undefined): string | undefined {
    if (!s) {
        return undefined
    }
    const v = s.toLowerCase()
    return v === 'universe' ? 'global' : v
}

function addressOrder (a: NetAddress, b: NetAddress): number {
    const rank = (x: NetAddress): number => (x.family === 'inet' ? 0 : 2) + (x.scope === 'link' ? 1 : 0)
    return rank(a) - rank(b)
}

function ensure (map: Map<string, NetInterface>, name: string): NetInterface {
    let i = map.get(name)
    if (!i) {
        i = { name, loopback: name === 'lo', addresses: [], mine: false }
        map.set(name, i)
    }
    return i
}

function addAddress (i: NetInterface, a: NetAddress): void {
    if (!i.addresses.some(x => x.address === a.address && x.family === a.family)) {
        i.addresses.push(a)
    }
}

/** `ip -j addr` (iproute2 4.14+) */
export function parseIpJson (text: string): NetInterface[] {
    let data: unknown
    try {
        data = JSON.parse(text)
    } catch {
        return []
    }
    if (!Array.isArray(data)) {
        return []
    }
    const out: NetInterface[] = []
    for (const raw of data as Record<string, unknown>[]) {
        if (!raw || typeof raw.ifname !== 'string') {
            continue
        }
        const flags = Array.isArray(raw.flags) ? raw.flags as string[] : []
        const loopback = raw.link_type === 'loopback' || flags.includes('LOOPBACK')
        const i: NetInterface = {
            name: raw.ifname,
            state: typeof raw.operstate === 'string' ? raw.operstate : undefined,
            mac: typeof raw.address === 'string' && !loopback ? raw.address : undefined,
            mtu: typeof raw.mtu === 'number' ? raw.mtu : undefined,
            loopback,
            addresses: [],
            mine: false,
        }
        for (const a of Array.isArray(raw.addr_info) ? raw.addr_info as Record<string, unknown>[] : []) {
            if ((a.family === 'inet' || a.family === 'inet6') && typeof a.local === 'string') {
                addAddress(i, { family: a.family, address: a.local, prefix: typeof a.prefixlen === 'number' ? a.prefixlen : undefined, scope: scopeName(a.scope as string | undefined) })
            }
        }
        out.push(i)
    }
    return out
}

/** `ip -o link` + `ip -o addr` (iproute2 without JSON, BusyBox) */
export function parseIpOneline (addrLines: string[], linkLines: string[]): NetInterface[] {
    const map = new Map<string, NetInterface>()
    for (const line of linkLines) {
        const m = /^\d+:\s+([^:@\s]+)(?:@\S+)?:\s+<([^>]*)>(.*)$/.exec(line)
        if (!m) {
            continue
        }
        const i = ensure(map, m[1])
        const flags = m[2].split(',')
        const rest = m[3]
        i.mtu = num(/\bmtu (\d+)/.exec(rest)?.[1])
        i.state = /\bstate (\S+)/.exec(rest)?.[1]
        const link = /link\/(\S+)(?: (\S+))?/.exec(rest)
        i.loopback = flags.includes('LOOPBACK') || link?.[1] === 'loopback'
        if (link && !i.loopback && /^[0-9a-f]{2}(:[0-9a-f]{2})+$/i.test(link[2] ?? '')) {
            i.mac = link[2].toLowerCase()
        }
    }
    for (const line of addrLines) {
        const m = /^\d+:\s+([^:@\s]+)(?:@\S+)?\s+(inet6?)\s+([0-9a-fA-F.:]+)(?:\/(\d+))?(.*)$/.exec(line)
        if (!m) {
            continue
        }
        const i = ensure(map, m[1])
        addAddress(i, { family: m[2] as 'inet' | 'inet6', address: m[3], prefix: num(m[4]), scope: scopeName(/\bscope (\S+)/.exec(m[5])?.[1]) })
    }
    return [...map.values()]
}

/** "eth0 up 5a:98:e8:b2:2a:db 1500 0x1003 1" (see the script) */
function parseSys (lines: string[]): Map<string, NetInterface> {
    const map = new Map<string, NetInterface>()
    for (const line of lines) {
        const [name, state, mac, mtu, flags, type] = line.trim().split(/\s+/)
        if (!name) {
            continue
        }
        const i = ensure(map, name)
        i.state = state && state !== '-' ? state.toUpperCase() : undefined
        i.mtu = num(mtu)
        const f = flags?.startsWith('0x') ? parseInt(flags, 16) : NaN
        // ARPHRD_LOOPBACK = 772, IFF_LOOPBACK = 0x8
        i.loopback = type === '772' || (Number.isFinite(f) && (f & 0x8) !== 0)
        if (!i.loopback && mac && /^[0-9a-f]{2}(:[0-9a-f]{2})+$/i.test(mac)) {
            i.mac = mac.toLowerCase()
        }
    }
    return map
}

/** /proc/net/if_inet6: "fe80000000000000dcc002fffe9a17f3 03 40 20 80     eth1" */
export function parseIfInet6 (lines: string[]): { name: string, address: NetAddress }[] {
    const out: { name: string, address: NetAddress }[] = []
    for (const line of lines) {
        const [hex, , plen, scope, , name] = line.trim().split(/\s+/)
        if (!/^[0-9a-f]{32}$/i.test(hex ?? '') || !name) {
            continue
        }
        const s = parseInt(scope, 16)
        out.push({ name, address: { family: 'inet6', address: hexToIpv6(hex), prefix: parseInt(plen, 16), scope: s === 0 ? 'global' : s === 0x20 ? 'link' : s === 0x10 ? 'host' : s === 0x40 ? 'site' : undefined } })
    }
    return out
}

/** BusyBox ("inet addr:… Mask:…") and net-tools ("inet … netmask …") `ifconfig -a` */
export function parseIfconfig (lines: string[]): NetInterface[] {
    const map = new Map<string, NetInterface>()
    let i: NetInterface | undefined
    for (const line of lines) {
        const head = /^([^\s:]+(?::\d+)?):?\s+(.*)$/.exec(line)
        if (head && !/^\s/.test(line)) {
            i = ensure(map, head[1])
            const rest = head[2]
            if (/Loopback|LOOPBACK/.test(rest)) {
                i.loopback = true
            }
            const hw = /HWaddr ([0-9A-Fa-f:]{17})/.exec(rest)
            if (hw) {
                i.mac = hw[1].toLowerCase()
            }
            const flags = /flags=\d+<([^>]*)>/.exec(rest)
            if (flags) {
                i.state = flags[1].split(',').includes('UP') ? 'UP' : 'DOWN'
            }
            i.mtu = num(/\bmtu (\d+)/.exec(rest)?.[1]) ?? i.mtu
            continue
        }
        if (!i || !line.trim()) {
            continue
        }
        const s = line.trim()
        let m = /^inet (?:addr:)?(\d+\.\d+\.\d+\.\d+)/.exec(s)
        if (m) {
            const mask = /(?:Mask:|netmask )(\d+\.\d+\.\d+\.\d+)/.exec(s)
            addAddress(i, { family: 'inet', address: m[1], prefix: mask ? maskBits(mask[1]) : undefined, scope: m[1].startsWith('127.') ? 'host' : 'global' })
            continue
        }
        m = /^inet6 (?:addr: ?)?([0-9a-fA-F:.]+)(?:%\S+)?(?:\/(\d+))?(.*)$/.exec(s)
        if (m) {
            const plen = m[2] ?? /prefixlen (\d+)/.exec(m[3])?.[1]
            const scope = /Scope:(\w+)|scopeid 0x[0-9a-f]+<(\w+)>/i.exec(m[3])
            addAddress(i, { family: 'inet6', address: m[1], prefix: num(plen), scope: scopeName(scope?.[1] ?? scope?.[2]) })
            continue
        }
        m = /^ether ([0-9A-Fa-f:]{17})/.exec(s)
        if (m) {
            i.mac = m[1].toLowerCase()
            continue
        }
        if (/^loop\b/.test(s)) {
            i.loopback = true
        }
        if (/^(UP|DOWN)?\s*(BROADCAST|LOOPBACK|POINTOPOINT|RUNNING|MULTICAST)/.test(s) || /^UP\b/.test(s)) {
            i.state = /\bUP\b/.test(s) ? 'UP' : 'DOWN'
            i.mtu = num(/MTU:(\d+)/.exec(s)?.[1]) ?? i.mtu
        }
        // RX/TX bytes come from /proc/net/dev
    }
    return [...map.values()]
}

interface Route4 { iface: string, dest: number, mask: number, gateway: number, flags: number, metric: number }

function procRoutes4 (lines: string[]): Route4[] {
    const out: Route4[] = []
    for (const line of lines) {
        const f = line.trim().split(/\s+/)
        if (f.length < 8 || f[0] === 'Iface' || !/^[0-9A-F]{8}$/i.test(f[1])) {
            continue
        }
        out.push({ iface: f[0], dest: ipv4ToInt(hexToIpv4(f[1]))!, gateway: ipv4ToInt(hexToIpv4(f[2]))!, flags: parseInt(f[3], 16), metric: Number(f[6]), mask: ipv4ToInt(hexToIpv4(f[7]))! })
    }
    return out
}

function intToIpv4 (n: number): string {
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

function bits (mask: number): number {
    let n = 0
    for (let m = mask >>> 0; m; m = (m << 1) >>> 0) {
        n++
    }
    return n
}

/**
 * /proc/net/fib_trie: the "/32 host LOCAL" leaves are this machine's IPv4 addresses. They are
 * matched to an interface by the longest connected route in /proc/net/route (127/8 is lo).
 */
export function parseFibTrie (lines: string[], routeLines: string[]): { name: string, address: NetAddress }[] {
    const local: string[] = []
    let last: string | undefined
    for (const line of lines) {
        const leaf = /^[\s|+-]*\|-- (\d+\.\d+\.\d+\.\d+)\s*$/.exec(line)
        if (leaf) {
            last = leaf[1]
            continue
        }
        if (last && /^\s*\/32 host LOCAL/.test(line) && !local.includes(last)) {
            local.push(last)
        }
    }
    const routes = procRoutes4(routeLines).filter(r => r.gateway === 0)
    const out: { name: string, address: NetAddress }[] = []
    for (const ip of local) {
        const n = ipv4ToInt(ip)!
        if (ip.startsWith('127.')) {
            out.push({ name: 'lo', address: { family: 'inet', address: ip, prefix: 8, scope: 'host' } })
            continue
        }
        const match = routes.filter(r => r.mask !== 0 && ((n & r.mask) >>> 0) === (r.dest & r.mask) >>> 0).sort((a, b) => bits(b.mask) - bits(a.mask))[0]
        if (match) {
            out.push({ name: match.iface, address: { family: 'inet', address: ip, prefix: bits(match.mask), scope: 'global' } })
        }
    }
    return out
}

/** /proc/net/dev → bytes received and sent per interface */
export function parseProcNetDev (lines: string[]): Map<string, { rx: number, tx: number }> {
    const out = new Map<string, { rx: number, tx: number }>()
    for (const line of lines) {
        const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line)
        if (!m) {
            continue
        }
        const f = m[2].trim().split(/\s+/).map(Number)
        if (f.length >= 9 && Number.isFinite(f[0]) && Number.isFinite(f[8])) {
            out.set(m[1], { rx: f[0], tx: f[8] })
        }
    }
    return out
}

/** `ip route` / `ip -6 route` (iproute2 and BusyBox) */
export function parseIpRoute (lines: string[], family: 4 | 6): NetRoute[] {
    const out: NetRoute[] = []
    for (const raw of lines) {
        const line = raw.trim()
        if (!line || /^\s/.test(raw)) {
            continue
        }
        const tok = line.split(/\s+/)
        // route types other than unicast (local, broadcast, multicast, unreachable…) are not shown
        if (/^(local|broadcast|multicast|anycast|unreachable|blackhole|prohibit|throw|nat)$/.test(tok[0])) {
            continue
        }
        if (tok[0] === 'unicast') {
            tok.shift()
        }
        const r: NetRoute = { family, dest: tok[0], line }
        for (let k = 1; k < tok.length - 1; k++) {
            const v = tok[k + 1]
            switch (tok[k]) {
                case 'via':
                    // "via inet6 fe80::1" (an IPv4 route through an IPv6 next hop)
                    if (v === 'inet' || v === 'inet6') {
                        k++
                    }
                    r.gateway = tok[k + 1]
                    k++
                    break
                case 'dev': r.dev = v; k++; break
                case 'src': r.src = v; k++; break
                case 'metric': r.metric = num(v); k++; break
                case 'proto': r.proto = v; k++; break
            }
        }
        out.push(r)
    }
    return out
}

/** /proc/net/route (IPv4, little-endian hex) */
export function parseProcRoute (lines: string[]): NetRoute[] {
    return procRoutes4(lines).filter(r => r.flags & 1).map(r => {
        const dest = r.mask === 0 ? 'default' : `${intToIpv4(r.dest)}/${bits(r.mask)}`
        const gateway = r.gateway ? intToIpv4(r.gateway) : undefined
        const line = [dest, gateway ? `via ${gateway}` : '', `dev ${r.iface}`, r.metric ? `metric ${r.metric}` : ''].filter(Boolean).join(' ')
        return { family: 4 as const, dest, gateway, dev: r.iface, metric: r.metric || undefined, line }
    })
}

/** /proc/net/ipv6_route: the main table's routes (no local addresses, rejects or multicast) */
export function parseProcIpv6Route (lines: string[]): NetRoute[] {
    const out: NetRoute[] = []
    for (const line of lines) {
        const f = line.trim().split(/\s+/)
        if (f.length < 10 || !/^[0-9a-f]{32}$/i.test(f[0])) {
            continue
        }
        const flags = parseInt(f[8], 16)
        const plen = parseInt(f[1], 16)
        const dest = hexToIpv6(f[0])
        // RTF_UP, not RTF_LOCAL (0x80000000) / RTF_REJECT (0x200) / RTF_CACHE (0x01000000)
        if (!(flags & 1) || (flags & 0x80000000) || (flags & 0x200) || (flags & 0x01000000) || /^ff/i.test(f[0])) {
            continue
        }
        const gw = /^0{32}$/.test(f[4]) ? undefined : hexToIpv6(f[4])
        const metric = parseInt(f[5], 16)
        const d = plen === 0 ? 'default' : `${dest}/${plen}`
        out.push({ family: 6, dest: d, gateway: gw, dev: f[9], metric, line: [d, gw ? `via ${gw}` : '', `dev ${f[9]}`, `metric ${metric}`].filter(Boolean).join(' ') })
    }
    return out
}

export function parseResolvConf (lines: string[]): { nameservers: string[], search: string[], options: string[] } {
    const out = { nameservers: [] as string[], search: [] as string[], options: [] as string[] }
    for (const raw of lines) {
        const line = raw.replace(/[#;].*$/, '').trim()
        const [key, ...values] = line.split(/\s+/)
        if (key === 'nameserver' && values[0]) {
            out.nameservers.push(values[0])
        } else if (key === 'search' || key === 'domain') {
            // the last search / domain line wins
            out.search = values.filter(v => v !== '.')
        } else if (key === 'options') {
            out.options.push(...values)
        }
    }
    return out
}

/** `resolvectl dns` / `resolvectl domain`: "Global: 1.1.1.1", "Link 2 (eth0): 192.168.1.1 fe80::1%2" */
export function parseResolvectl (lines: string[]): string[] {
    const out: string[] = []
    for (const line of lines) {
        const m = /^(?:Global|Link \d+ \([^)]*\)):\s*(.*)$/.exec(line.trim())
        for (const v of m ? m[1].split(/\s+/).filter(Boolean) : []) {
            if (v !== '.' && v !== '~.' && !out.includes(v)) {
                out.push(v)
            }
        }
    }
    return out
}

export function parseHosts (lines: string[]): HostsEntry[] {
    const out: HostsEntry[] = []
    for (const raw of lines) {
        const [address, ...names] = raw.replace(/#.*$/, '').trim().split(/\s+/)
        if (address && names.length) {
            out.push({ address, names })
        }
    }
    return out
}

function stripMapped (ip: string | undefined): string | undefined {
    return ip?.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1') || undefined
}

export function parseNetworkReport (stdout: string): NetworkReport {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(NET_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start + 1)
    const value = (tag: string): string | undefined => body.find(l => l.startsWith(`@@${tag} `))?.slice(tag.length + 3).trim()
    const s = sections(body)
    const get = (k: string): string[] => s.get(k) ?? []

    let interfaces: NetInterface[]
    let interfaceSource: InterfaceSource
    if (s.has('ipj')) {
        interfaces = parseIpJson(get('ipj').join('\n'))
        interfaceSource = 'ip -j'
    } else if (s.has('ipo')) {
        interfaces = parseIpOneline(get('ipo'), get('iplink'))
        interfaceSource = 'ip -o'
    } else {
        const map = parseSys(get('sys'))
        if (s.has('ifconfig')) {
            interfaceSource = 'ifconfig'
            for (const c of parseIfconfig(get('ifconfig'))) {
                const i = ensure(map, c.name)
                i.mac ??= c.mac
                i.state ??= c.state
                i.mtu ??= c.mtu
                i.loopback ||= c.loopback
                for (const a of c.addresses.filter(x => x.family === 'inet')) {
                    addAddress(i, a)
                }
            }
        } else {
            interfaceSource = 'sysfs'
            for (const { name, address } of parseFibTrie(get('fib'), get('route'))) {
                addAddress(ensure(map, name), address)
            }
        }
        for (const { name, address } of parseIfInet6(get('if6'))) {
            addAddress(ensure(map, name), address)
        }
        interfaces = [...map.values()]
    }
    const traffic = parseProcNetDev(get('dev'))
    const conn = (value('conn') ?? '').split(/\s+/)
    const serverAddress = stripMapped(conn[2])
    for (const i of interfaces) {
        const t = traffic.get(i.name)
        if (t) {
            i.rxBytes = t.rx
            i.txBytes = t.tx
        }
        i.addresses.sort(addressOrder)
        i.mine = !!serverAddress && i.addresses.some(a => a.address === serverAddress)
    }
    // loopback last, then by name as the kernel lists them
    interfaces.sort((a, b) => Number(a.loopback) - Number(b.loopback))

    const routeSource = s.has('iproute') ? 'ip' : 'proc'
    const routes = routeSource === 'ip'
        ? [...parseIpRoute(get('iproute'), 4), ...parseIpRoute(get('iproute6'), 6)]
        : [...parseProcRoute(get('route')), ...parseProcIpv6Route(get('route6'))]
    routes.sort((a, b) => Number(b.dest === 'default') - Number(a.dest === 'default') || a.family - b.family)

    const resolv = parseResolvConf(get('resolv'))
    const upstreamConf = s.has('upstream') ? parseResolvConf(get('upstream')) : undefined
    const resolvectlDns = parseResolvectl(get('resolvdns')).filter(x => !/^127\.0\.0\.5[34]$/.test(x))
    const resolvectlDomains = parseResolvectl(get('resolvdomain'))
    const stub = resolv.nameservers.includes('127.0.0.53')
    let upstream: string[] = []
    let upstreamSearch: string[] = []
    let upstreamSource: DnsInfo['upstreamSource']
    if (upstreamConf?.nameservers.length) {
        upstream = upstreamConf.nameservers
        upstreamSearch = upstreamConf.search
        upstreamSource = 'resolv.conf'
    } else if (resolvectlDns.length) {
        upstream = resolvectlDns
        upstreamSearch = resolvectlDomains
        upstreamSource = 'resolvectl'
    }
    return {
        uid: Number(value('uid') ?? -1),
        hostname: value('hostname') ?? '',
        serverAddress,
        interfaces,
        interfaceSource,
        routes,
        routeSource,
        gateways: routes.filter(r => r.dest === 'default' && r.gateway),
        dns: {
            ...resolv,
            stub,
            link: value('resolvlink'),
            upstream,
            upstreamSearch,
            upstreamSource,
            missing: get('resolv').some(l => /No such file|cannot open|can't open|Permission denied/.test(l)) && !resolv.nameservers.length,
        },
        hosts: parseHosts(get('hosts')),
    }
}

// ---- reachability ------------------------------------------------------------------------

export interface ReachTarget {
    host: string
    port: number
    /** http(s) URLs are tried with curl when it is there */
    url?: string
}

const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,62}))*\.?$/
const IPV6 = /^[0-9A-Fa-f:.]+(?:%[A-Za-z0-9_.-]+)?$/

export function validHost (h: string): boolean {
    return HOST_NAME.test(h) || (h.includes(':') && IPV6.test(h) && h.length <= 64)
}

/** "example.com:443", "[2001:db8::1]:22", "host 22", "https://example.com/health" */
export function parseReachTarget (input: string): ReachTarget | undefined {
    const v = input.trim()
    if (/^https?:\/\//i.test(v)) {
        let u: URL
        try {
            u = new URL(v)
        } catch {
            return undefined
        }
        const host = u.hostname.replace(/^\[|\]$/g, '')
        if (!validHost(host) || /[\s'"`\\]/.test(v)) {
            return undefined
        }
        return { host, port: u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80, url: u.toString() }
    }
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(v) ?? /^([^\s:]+):(\d+)$/.exec(v) ?? /^(\S+)\s+(\d+)$/.exec(v)
    if (!m) {
        return undefined
    }
    const port = Number(m[2])
    if (!validHost(m[1]) || !(port >= 1 && port <= 65535)) {
        return undefined
    }
    return { host: m[1], port }
}

export function formatTarget (t: ReachTarget): string {
    return t.url ?? (t.host.includes(':') ? `[${t.host}]:${t.port}` : `${t.host}:${t.port}`)
}

/** Sent on stdin of `sh -s`; the target goes in as quoted variables, so the command stays `sh -s` */
export function reachScript (target: ReachTarget): string {
    if (!validHost(target.host) || !(target.port >= 1 && target.port <= 65535)) {
        throw new Error(`invalid target ${target.host}:${target.port}`)
    }
    const T = CONNECT_TIMEOUT
    return [
        'export LC_ALL=C',
        'PATH="$PATH:/sbin:/usr/sbin"',
        `H=${shellQuote(target.host)}; P=${shellQuote(String(target.port))}; U=${shellQuote(target.url ?? '')}`,
        `echo '${REACH_MARKER}'`,
        'TO=; timeout 1 true >/dev/null 2>&1 && TO=1',
        // without `timeout`, a watchdog kills the attempt (its sleep must not hold our stdout open)
        'lim() { s=$1; shift; if [ -n "$TO" ]; then timeout "$s" "$@"; else "$@" & p=$!; ( sleep "$s"; kill "$p" ) >/dev/null 2>&1 & w=$!; wait "$p"; r=$?; kill "$w" 2>/dev/null; return $r; fi; }',
        'st() { echo "@@$1 $(date +%s%N 2>/dev/null) $(cut -d\' \' -f1 /proc/uptime 2>/dev/null)"; }',
        "printf '@@tools'; for x in bash nc perl python3 curl timeout getent nslookup; do command -v $x >/dev/null 2>&1 && printf ' %s' $x; done; echo",
        'RC=',
        'if command -v getent >/dev/null 2>&1; then',
        '  R=$(lim 10 getent ahosts "$H" 2>&1); RC=$?',
        '  [ "$RC" = 1 ] && { R=$(lim 10 getent hosts "$H" 2>&1); RC=$?; }',
        "  echo '@@resolver getent'",
        'elif command -v nslookup >/dev/null 2>&1; then',
        '  R=$(lim 10 nslookup "$H" 2>&1); RC=$?',
        "  echo '@@resolver nslookup'",
        'fi',
        "[ -n \"$RC\" ] && { echo \"@@rrc $RC\"; echo '@@addrs'; printf '%s\\n' \"$R\" | head -n 80; }",
        // getent: 2 = not found; the connection tools would only fail the same way
        "if [ \"$RC\" = 2 ]; then echo '@@end'; exit 0; fi",
        'run() { m=$1; shift; echo "@@method $m"; st t0; O=$(lim "$@" 2>&1 </dev/null); RC=$?; st t1; echo "@@rc $RC"; echo \'@@out\'; printf \'%s\\n\' "$O" | tail -n 20; }',
        'D=',
        `if [ -n "$U" ] && command -v curl >/dev/null 2>&1; then run curl ${T + 12} curl -sS -o /dev/null --connect-timeout ${T} -m ${T + 7} -w 'dari-curl %{http_code} %{remote_ip} %{time_connect}\\n' "$U"; D=1; fi`,
        `if [ -z "$D" ] && command -v bash >/dev/null 2>&1; then run bash ${T} bash -c 'exec 3<>"/dev/tcp/$1/$2"' dari "$H" "$P"`,
        // bash built without network redirections
        "  case $O in *'No such file'*|*'not supported'*) echo '@@unusable' ;; *) D=1 ;; esac; fi",
        `if [ -z "$D" ] && command -v nc >/dev/null 2>&1; then run nc ${T + 3} nc -z -v -w ${T} "$H" "$P"`,
        "  case $O in *[Uu]sage*|*'invalid option'*|*'unrecognized option'*|*'illegal option'*) echo '@@unusable' ;; *) D=1 ;; esac; fi",
        `if [ -z "$D" ] && command -v perl >/dev/null 2>&1; then run perl ${T + 3} perl -e 'my $c = eval { require IO::Socket::IP; "IO::Socket::IP" } || do { require IO::Socket::INET; "IO::Socket::INET" }; $c->new(PeerHost => $ARGV[0], PeerPort => $ARGV[1], Proto => "tcp", Timeout => ${T}) or die "$@\\n"' "$H" "$P"; D=1; fi`,
        `if [ -z "$D" ] && command -v python3 >/dev/null 2>&1; then run python3 ${T + 3} python3 -c 'import socket,sys; socket.create_connection((sys.argv[1], int(sys.argv[2])), ${T}).close()' "$H" "$P"; D=1; fi`,
        "[ -z \"$D\" ] && echo '@@method none'",
        "echo '@@end'",
        '',
    ].join('\n')
}

export type ReachMethod = 'curl' | 'bash' | 'nc' | 'perl' | 'python3'
export type ReachStatus = 'open' | 'refused' | 'timeout' | 'unresolved' | 'failed' | 'noTool'

export interface ReachResult {
    target: string
    host: string
    port: number
    url?: string
    /** How the name was resolved on the server */
    resolver?: 'getent' | 'nslookup'
    /** Addresses the server resolved the name to */
    addresses: string[]
    status: ReachStatus
    /** The tool that made the connection attempt */
    method?: ReachMethod
    /** Tools found on the server */
    tools: string[]
    /** Connection time in ms (curl: TCP connect only) */
    ms?: number
    /** `ms` comes from /proc/uptime (BusyBox `date` has no %N): 10 ms steps */
    coarse?: boolean
    /** The tool's own message, e.g. "Connection refused" */
    message?: string
    /** curl: the HTTP status; 0 when the server did not answer HTTP */
    httpStatus?: number
    /** Address curl connected to */
    remoteIp?: string
}

function isIp (s: string): boolean {
    return /^\d+\.\d+\.\d+\.\d+$/.test(s) || (s.includes(':') && /^[0-9a-fA-F:.]+$/.test(s))
}

/** `getent ahosts` / `getent hosts` / BusyBox or bind `nslookup` */
export function parseResolved (lines: string[], resolver: string | undefined): string[] {
    const out: string[] = []
    const add = (a: string | undefined): void => {
        const v = a?.replace(/%.*$/, '')
        if (v && isIp(v) && !out.includes(v)) {
            out.push(v)
        }
    }
    if (resolver === 'getent') {
        for (const line of lines) {
            add(line.trim().split(/\s+/)[0])
        }
        return out
    }
    // nslookup: the "Server:/Address:" block first, then "Name:" with its addresses
    let answers = false
    for (const line of lines) {
        const l = line.trim()
        if (/^Name:/.test(l)) {
            answers = true
            continue
        }
        const m = /^Address(?:es)?(?: \d+)?:\s*(\S+)/.exec(l)
        if (answers && m) {
            add(m[1])
        } else if (answers && /^\S+\s+has (?:AAAA )?address /.test(l)) {
            add(l.split(/\s+/).pop())
        }
    }
    return out
}

interface Stamp { ns?: bigint, up?: number }

function stamp (s: string | undefined): Stamp {
    const [a, b] = (s ?? '').split(/\s+/)
    return { ns: /^\d{16,}$/.test(a ?? '') ? BigInt(a) : undefined, up: num(b) }
}

function elapsed (t0: Stamp, t1: Stamp): number | undefined {
    if (t0.ns !== undefined && t1.ns !== undefined) {
        return Number((t1.ns - t0.ns) / 1000000n)
    }
    if (t0.up !== undefined && t1.up !== undefined) {
        return Math.round((t1.up - t0.up) * 1000)
    }
    return undefined
}

const REFUSED = /refused/i
const TIMEOUT = /timed? ?out|timeout/i
const UNRESOLVED = /not known|bad address|getaddrinfo|could not resolve|unknown host|nodename|no address associated|Temporary failure in name resolution|gaierror/i

function classify (rc: number, text: string): ReachStatus {
    if (rc === 0) {
        return 'open'
    }
    if (REFUSED.test(text)) {
        return 'refused'
    }
    if (UNRESOLVED.test(text)) {
        return 'unresolved'
    }
    if (TIMEOUT.test(text) || rc === 124 || rc === 143 || rc === 137) {
        return 'timeout'
    }
    return 'failed'
}

/** The tool's line that says why, without bash's "line 1: /dev/tcp/…" echo or Python's traceback */
function reason (out: string[], status: ReachStatus): string | undefined {
    // the watchdog's kill makes the shell say "Terminated"
    const lines = out.map(l => l.trim()).filter(l => l && !/^(Traceback|File "|\^|@@)/.test(l) && !/(^|\s)(Terminated|Killed)(\s|$)/.test(l))
    const pattern = status === 'refused' ? REFUSED : status === 'unresolved' ? UNRESOLVED : status === 'timeout' ? TIMEOUT : undefined
    const line = (pattern && lines.find(l => pattern.test(l))) || lines.pop()
    return line
        ?.replace(/^dari: (?:line \d+: )?/, '')
        .replace(/^\/dev\/tcp\/.*?\/\d+: /, '')
        .replace(/^(?:nc|curl|wget|socket\.\w+|[A-Za-z]*Error|IO::Socket::\w+):\s*/, '')
        .replace(/^(?:\(\d+\)|\[Errno -?\d+\]|connect:)\s*/, '')
        .trim() || undefined
}

export function parseReach (stdout: string, target: ReachTarget): ReachResult {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(REACH_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start + 1)
    const value = (tag: string): string | undefined => body.find(l => l.startsWith(`@@${tag} `) || l === `@@${tag}`)?.slice(tag.length + 2).trim()
    const s = sections(body)
    const resolver = value('resolver') as ReachResult['resolver']
    const rrc = num(value('rrc'))
    const addresses = parseResolved(s.get('addrs') ?? [], resolver)
    const result: ReachResult = {
        target: formatTarget(target), host: target.host, port: target.port, url: target.url,
        resolver, addresses, status: 'noTool', tools: (value('tools') ?? '').split(/\s+/).filter(Boolean),
    }
    if (resolver === 'getent' && rrc === 2) {
        result.status = 'unresolved'
        return result
    }
    // the last attempt counts (an unusable bash or nc is followed by the next tool)
    const methodAt = body.map((l, i) => (l.startsWith('@@method ') ? i : -1)).filter(i => i >= 0).pop()
    if (methodAt === undefined) {
        return result
    }
    const attempt = body.slice(methodAt)
    const method = attempt[0].slice(9).trim()
    if (method === 'none') {
        return result
    }
    result.method = method as ReachMethod
    const tag = (t: string): string | undefined => attempt.find(l => l.startsWith(`@@${t} `))?.slice(t.length + 3)
    const rc = num(tag('rc')) ?? -1
    const outAt = attempt.indexOf('@@out')
    const out = outAt >= 0 ? attempt.slice(outAt + 1).filter(l => l !== '@@end' && l !== '@@unusable') : []
    const text = out.filter(l => !l.startsWith('dari-curl '))
    const t0 = stamp(tag('t0'))
    const t1 = stamp(tag('t1'))
    result.ms = elapsed(t0, t1)
    result.coarse = result.ms !== undefined && (t0.ns === undefined || t1.ns === undefined) ? true : undefined
    if (method === 'curl') {
        const c = /^dari-curl (\d+) (\S*) ?([\d.]+)?/.exec(out.find(l => l.startsWith('dari-curl ')) ?? '')
        const connect = num(c?.[3]) ?? 0
        result.httpStatus = num(c?.[1])
        result.remoteIp = c?.[2] || undefined
        if (connect > 0) {
            // connected; an HTTP or TLS error afterwards still means the port is reachable
            result.status = 'open'
            result.ms = Math.round(connect * 1000)
            result.coarse = undefined
        } else {
            // 6: could not resolve, 7: could not connect (refused, or no route), 28: timeout
            result.status = rc === 6 ? 'unresolved' : rc === 28 ? 'timeout'
                : rc === 7 ? (/No route|unreachable/i.test(text.join('\n')) ? 'failed' : 'refused') : classify(rc, text.join('\n'))
        }
        result.message = rc === 0 ? undefined : reason(text, result.status)
        return result
    }
    result.status = classify(rc, text.join('\n'))
    // BusyBox `nc -z` says nothing when the connection is refused (timeouts and bad names it reports)
    if (method === 'nc' && result.status === 'failed' && !text.some(l => l.trim())) {
        result.status = 'refused'
    }
    result.message = result.status === 'open' ? undefined : reason(text, result.status)
    return result
}
