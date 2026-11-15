/**
 * The TCP ports programs listen on, read from the kernel (/proc/net/tcp, tcp6) so it works without
 * ss or netstat (BusyBox, minimal containers). Which program: the socket inodes in /proc/<pid>/fd,
 * readable for the account's own processes (all of them as root); otherwise the owner is shown.
 * Nothing is installed. No `vscode` import (unit tested).
 */

export const PORTS_MARKER = '@@dari-ports 1'

/** Sent on stdin of `sh -s` (any login shell); BusyBox awk / ls are enough */
export const PORTS_SCRIPT = [
    `echo '${PORTS_MARKER}'`,
    'echo "@@uid $(id -u)"',
    "echo '@@tcp'; cat /proc/net/tcp 2>/dev/null",
    "echo '@@tcp6'; cat /proc/net/tcp6 2>/dev/null",
    // inodes of listening sockets (state 0A), then the processes holding them
    "L=$(awk '$4 == \"0A\" { printf \"%s \", $10 }' /proc/net/tcp /proc/net/tcp6 2>/dev/null)",
    "S=$(ls -l /proc/[0-9]*/fd 2>/dev/null | awk -v l=\"$L\" 'BEGIN { n = split(l, a, \" \"); for (i = 1; i <= n; i++) w[\"socket:[\" a[i] \"]\"] = 1 } /^\\/proc\\/[0-9]+\\/fd:$/ { split($0, p, \"/\"); pid = p[3]; next } ($NF in w) { s = $NF; gsub(/[^0-9]/, \"\", s); print pid, s }')",
    "echo '@@sockets'; echo \"$S\"",
    "echo '@@procs'",
    "for p in $(echo \"$S\" | awk '{ print $1 }' | sort -u); do printf '%s %s %s\\n' \"$p\" \"$(cat /proc/$p/comm 2>/dev/null)\" \"$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | cut -c1-300)\"; done",
    "echo '@@users'; awk -F: '{ print $3, $1 }' /etc/passwd 2>/dev/null",
    "echo '@@end'",
    '',
].join('\n')

export interface ListeningPort {
    port: number
    /** "0.0.0.0", "::", "127.0.0.1", "::1", "10.0.0.5"… (one port can listen on several) */
    addresses: string[]
    pid?: number
    /** Program name (comm), when the process is readable */
    program?: string
    /** Command line, when the process is readable */
    command?: string
    /** Owner of the socket */
    user: string
}

/** "0100007F" → "127.0.0.1" (each 32-bit word is in host byte order: little-endian on x86/ARM) */
export function decodeIPv4 (hex: string): string {
    const b = hex.match(/../g)!.map(x => parseInt(x, 16))
    return [b[3], b[2], b[1], b[0]].join('.')
}

export function decodeIPv6 (hex: string): string {
    const words = hex.match(/.{8}/g)!.map(w => w.match(/../g)!.reverse().join(''))
    const all = words.join('')
    // IPv4-mapped (::ffff:a.b.c.d): show as IPv4
    if (/^0{20}ffff/i.test(all)) {
        const v4 = all.slice(24).match(/../g)!.map(x => parseInt(x, 16))
        return v4.join('.')
    }
    const groups = all.match(/.{4}/g)!.map(g => parseInt(g, 16).toString(16))
    // collapse the longest run of zero groups (RFC 5952)
    let best = -1
    let bestLen = 1
    for (let i = 0; i < 8;) {
        let j = i
        while (j < 8 && groups[j] === '0') {
            j++
        }
        if (j - i > bestLen) {
            best = i
            bestLen = j - i
        }
        i = j === i ? i + 1 : j
    }
    if (best < 0) {
        return groups.join(':')
    }
    return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`
}

export function isLoopback (address: string): boolean {
    return address.startsWith('127.') || address === '::1'
}

export function isAnyAddress (address: string): boolean {
    return address === '0.0.0.0' || address === '::'
}

/** Where a forward from the server should connect to reach this listener */
export function forwardTarget (p: ListeningPort): string {
    const a = p.addresses
    if (a.some(x => x === '0.0.0.0' || x.startsWith('127.'))) {
        return a.find(x => x.startsWith('127.')) ?? '127.0.0.1'
    }
    if (a.includes('::1')) {
        return '::1'
    }
    if (a.includes('::')) {
        return 'localhost'
    }
    return a[0] ?? 'localhost'
}

export function parsePorts (stdout: string): { uid: number, ports: ListeningPort[] } {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(PORTS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const sections = new Map<string, string[]>()
    let uid = -1
    let current: string[] | undefined
    for (const line of lines.slice(start + 1)) {
        if (line.startsWith('@@')) {
            const [tag, value] = line.split(' ')
            if (tag === '@@uid') {
                uid = Number(value)
                current = undefined
            } else {
                current = []
                sections.set(tag, current)
            }
            continue
        }
        current?.push(line)
    }
    const users = new Map<string, string>()
    for (const line of sections.get('@@users') ?? []) {
        const [id, name] = line.trim().split(' ')
        if (id && name && !users.has(id)) {
            users.set(id, name)
        }
    }
    const pidOf = new Map<string, number>()
    for (const line of sections.get('@@sockets') ?? []) {
        const [pid, inode] = line.trim().split(' ')
        if (pid && inode && !pidOf.has(inode)) {
            pidOf.set(inode, Number(pid))
        }
    }
    const procs = new Map<number, { program: string, command: string }>()
    for (const line of sections.get('@@procs') ?? []) {
        const m = /^(\d+) (\S*) ?(.*)$/.exec(line)
        if (m) {
            procs.set(Number(m[1]), { program: m[2], command: m[3].trim() })
        }
    }
    const byPort = new Map<number, ListeningPort>()
    for (const [tag, v6] of [['@@tcp', false], ['@@tcp6', true]] as const) {
        for (const line of sections.get(tag) ?? []) {
            const f = line.trim().split(/\s+/)
            if (f[3] !== '0A' || !/^[0-9A-Fa-f]+:[0-9A-Fa-f]{4}$/.test(f[1] ?? '')) {
                continue
            }
            const [hexAddr, hexPort] = f[1].split(':')
            if (hexAddr.length !== (v6 ? 32 : 8)) {
                continue
            }
            const address = v6 ? decodeIPv6(hexAddr) : decodeIPv4(hexAddr)
            const port = parseInt(hexPort, 16)
            const pid = pidOf.get(f[9])
            const proc = pid !== undefined ? procs.get(pid) : undefined
            const entry = byPort.get(port) ?? { port, addresses: [], user: users.get(f[7]) ?? f[7] }
            if (!entry.addresses.includes(address)) {
                entry.addresses.push(address)
            }
            if (pid !== undefined && entry.pid === undefined) {
                entry.pid = pid
                entry.program = proc?.program || undefined
                entry.command = proc?.command || undefined
            }
            byPort.set(port, entry)
        }
    }
    return { uid, ports: [...byPort.values()].sort((a, b) => a.port - b.port) }
}
