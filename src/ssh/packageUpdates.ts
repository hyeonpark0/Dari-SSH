/**
 * Pending package updates of a server, with the package manager it has (apt, dnf, yum, apk, zypper,
 * pacman): which packages, current → new version, which are security updates (apt, dnf), how old
 * the package lists are, and whether a reboot is pending. Only reads (no root needed); refreshing
 * the lists and upgrading are commands for the UI to run. Nothing is installed.
 * No `vscode` import (unit tested).
 */

export type PackageManager = 'apt' | 'dnf' | 'yum' | 'apk' | 'zypper' | 'pacman'

export const UPDATES_MARKER = '@@dari-updates 1'

/** Sent on stdin of `sh -s`; reads the local package lists (no network, no root) */
export const UPDATES_SCRIPT = [
    'export LC_ALL=C',
    `echo '${UPDATES_MARKER}'`,
    'echo "@@uid $(id -u)"',
    'echo "@@now $(date +%s)"',
    'echo "@@kernel $(uname -r)"',
    "if [ -e /var/run/reboot-required ]; then echo '@@reboot'; cat /var/run/reboot-required.pkgs 2>/dev/null; fi",
    'if command -v apt-get >/dev/null 2>&1; then',
    "  echo '@@pm apt'",
    '  echo "@@age $(for f in /var/lib/apt/lists/*Release; do [ -e "$f" ] && stat -c %Y "$f"; done | sort -n | tail -n 1)"',
    "  echo '@@list'; apt list --upgradable 2>/dev/null",
    'elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then',
    '  P=dnf; command -v dnf >/dev/null 2>&1 || P=yum',
    '  echo "@@pm $P"',
    "  echo '@@list'; $P -q -C check-update 2>&1; echo \"@@rc $?\"",
    "  [ $P = dnf ] && { echo '@@security'; dnf -q -C updateinfo list --security 2>/dev/null; }",
    "  echo '@@installed'; rpm -qa --qf '%{NAME}.%{ARCH} %{VERSION}-%{RELEASE}\\n' 2>/dev/null",
    "  K=$(rpm -q --qf '%{VERSION}-%{RELEASE}.%{ARCH}\\n' kernel kernel-core 2>/dev/null | grep -v 'not installed' | sort -V | tail -n 1)",
    '  [ -n "$K" ] && [ "$K" != "$(uname -r)" ] && echo "@@newkernel $K"',
    'elif command -v apk >/dev/null 2>&1; then',
    "  echo '@@pm apk'",
    '  echo "@@age $(for f in /var/cache/apk/APKINDEX.*.tar.gz /etc/apk/cache/APKINDEX.*.tar.gz; do [ -e "$f" ] && stat -c %Y "$f"; done | sort -n | tail -n 1)"',
    "  echo '@@list'; apk list -u 2>&1",
    'elif command -v zypper >/dev/null 2>&1; then',
    "  echo '@@pm zypper'",
    "  echo '@@list'; zypper -q --non-interactive list-updates 2>/dev/null",
    'elif command -v pacman >/dev/null 2>&1; then',
    "  echo '@@pm pacman'",
    // checkupdates (pacman-contrib) syncs a temporary copy of the lists; pacman -Qu uses the local ones
    "  if command -v checkupdates >/dev/null 2>&1; then echo '@@list'; checkupdates 2>/dev/null; else",
    '    echo "@@age $(for f in /var/lib/pacman/sync/*.db; do [ -e "$f" ] && stat -c %Y "$f"; done | sort -n | tail -n 1)"',
    "    echo '@@list'; pacman -Qu 2>/dev/null; fi",
    '  pacman -Qq linux linux-lts >/dev/null 2>&1 && [ ! -d "/usr/lib/modules/$(uname -r)" ] && echo "@@newkernel installed"',
    'fi',
    "echo '@@end'",
    '',
].join('\n')

export interface PackageUpdate {
    name: string
    arch?: string
    current?: string
    available: string
    /** Repository or suite */
    repo?: string
    security: boolean
}

export interface UpdateReport {
    manager?: PackageManager
    uid: number
    /** Security updates first, then by name */
    updates: PackageUpdate[]
    rebootRequired: boolean
    /** Packages that asked for the reboot (Debian/Ubuntu), or the new kernel */
    rebootReasons: string[]
    /** Seconds since the package lists were refreshed, when the manager keeps them locally */
    listsAgeSeconds?: number
    /** No package lists to compare with (never refreshed, or the cache is empty) */
    noLists: boolean
    /** What the package manager said when it failed */
    error?: string
}

function sections (lines: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>()
    let current: string[] | undefined
    for (const line of lines) {
        if (/^@@[a-z]+$/.test(line)) {
            current = []
            out.set(line.slice(2), current)
        } else if (current && !/^@@[a-z]+ /.test(line)) {
            current.push(line)
        }
    }
    return out
}

/** "acl-2.4.0-1.el9_8.x86_64" → "acl.x86_64" */
function nameArchOfNevra (nevra: string): string | undefined {
    const m = /^(.+)-[^-]+-[^-]+\.([^.]+)$/.exec(nevra)
    return m ? `${m[1]}.${m[2]}` : undefined
}

function parseApt (lines: string[]): PackageUpdate[] {
    const out: PackageUpdate[] = []
    for (const line of lines) {
        // name/suite1,suite2 version arch [upgradable from: old]
        const m = /^([^/\s]+)\/(\S+)\s+(\S+)\s+(\S+)\s+\[upgradable from: ([^\]]+)\]/.exec(line)
        if (m) {
            out.push({ name: m[1], repo: m[2], available: m[3], arch: m[4], current: m[5], security: /(^|[,-])security\b/.test(m[2]) || /-security(,|$)/.test(m[2]) })
        }
    }
    return out
}

function parseRpmList (lines: string[], installed: string[], security: string[]): PackageUpdate[] {
    const current = new Map<string, string>()
    for (const l of installed) {
        const [key, ver] = l.trim().split(' ')
        if (key && ver && !current.has(key)) {
            current.set(key, ver)
        }
    }
    const secure = new Set<string>()
    for (const l of security) {
        const nevra = l.trim().split(/\s+/)[2]
        const key = nevra ? nameArchOfNevra(nevra) : undefined
        if (key) {
            secure.add(key)
        }
    }
    const out: PackageUpdate[] = []
    let pending: string[] = []
    for (const line of lines) {
        if (/^Obsoleting Packages/i.test(line)) {
            break
        }
        if (!line.trim() || /^(Error|Warning|Last metadata|Security:|Failed|Cache-only)/i.test(line.trim())) {
            continue
        }
        // a long name wraps: its version and repository come on the next line
        pending.push(...line.trim().split(/\s+/))
        if (pending.length < 3) {
            continue
        }
        const [nameArch, version, repo] = pending
        pending = []
        const dot = nameArch.lastIndexOf('.')
        if (dot <= 0) {
            continue
        }
        out.push({
            name: nameArch.slice(0, dot), arch: nameArch.slice(dot + 1), available: version, repo,
            current: current.get(nameArch), security: secure.has(nameArch),
        })
    }
    return out
}

function parseApk (lines: string[]): PackageUpdate[] {
    const out: PackageUpdate[] = []
    for (const line of lines) {
        // name-1.2.3-r4 arch {origin} (license) [upgradable from: name-1.2.2-r0]
        const m = /^(\S+)\s+(\S+)\s+\{[^}]*\}\s+\([^)]*\)\s+\[upgradable from: (\S+)\]/.exec(line)
        const nv = m ? /^(.+)-([^-]+-r\d+)$/.exec(m[1]) : null
        if (m && nv) {
            out.push({ name: nv[1], available: nv[2], arch: m[2], current: m[3].startsWith(`${nv[1]}-`) ? m[3].slice(nv[1].length + 1) : m[3], security: false })
        }
    }
    return out
}

function parseZypper (lines: string[]): PackageUpdate[] {
    const header = lines.find(l => /\|\s*Name\s*\|/.test(l))
    if (!header) {
        return []
    }
    const cols = header.split('|').map(c => c.trim())
    const col = (name: string): number => cols.indexOf(name)
    const out: PackageUpdate[] = []
    for (const line of lines) {
        const cells = line.split('|').map(c => c.trim())
        if (cells.length !== cols.length || line === header || /^-+\+/.test(line) || !cells[col('Name')]) {
            continue
        }
        out.push({
            name: cells[col('Name')], repo: cells[col('Repository')], current: cells[col('Current Version')],
            available: cells[col('Available Version')], arch: cells[col('Arch')], security: false,
        })
    }
    return out
}

function parsePacman (lines: string[]): PackageUpdate[] {
    const out: PackageUpdate[] = []
    for (const line of lines) {
        const m = /^(\S+)\s+(\S+)\s+->\s+(\S+)/.exec(line.trim())
        if (m) {
            out.push({ name: m[1], current: m[2], available: m[3], security: false })
        }
    }
    return out
}

export function parseUpdates (stdout: string): UpdateReport {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(UPDATES_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start + 1)
    const value = (tag: string): string | undefined => body.find(l => l.startsWith(`@@${tag} `))?.slice(tag.length + 3).trim()
    const s = sections(body)
    const manager = value('pm') as PackageManager | undefined
    const list = s.get('list') ?? []
    const now = Number(value('now'))
    const age = Number(value('age'))
    const report: UpdateReport = {
        manager, uid: Number(value('uid') ?? -1), updates: [], rebootRequired: false, rebootReasons: [], noLists: false,
        listsAgeSeconds: value('age') && Number.isFinite(now) && Number.isFinite(age) && age > 0 ? Math.max(0, now - age) : undefined,
    }
    if (s.has('reboot')) {
        report.rebootRequired = true
        report.rebootReasons.push(...(s.get('reboot') ?? []).map(l => l.trim()).filter(Boolean))
    }
    const newKernel = value('newkernel')
    if (newKernel) {
        report.rebootRequired = true
        report.rebootReasons.push(newKernel === 'installed' ? 'linux' : `kernel ${newKernel}`)
    }
    switch (manager) {
        case 'apt':
            report.updates = parseApt(list)
            report.noLists = (value('age') ?? '') === ''
            break
        case 'dnf':
        case 'yum': {
            const rc = Number(value('rc'))
            const text = list.join('\n')
            if (/Cache-only enabled but no cache|no cache for/i.test(text)) {
                report.noLists = true
            } else if (rc !== 0 && rc !== 100) {
                report.error = list.filter(l => l.trim()).slice(0, 3).join(' / ')
            }
            report.updates = parseRpmList(list, s.get('installed') ?? [], s.get('security') ?? [])
            break
        }
        case 'apk':
            report.updates = parseApk(list)
            report.noLists = list.some(l => /opening from cache .*No such file/i.test(l)) || (value('age') ?? '') === ''
            break
        case 'zypper':
            report.updates = parseZypper(list)
            break
        case 'pacman':
            report.updates = parsePacman(list)
            break
    }
    report.updates.sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name))
    return report
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9+._:@-]*$/

function sudo (root: boolean, command: string): string {
    return root ? command : `sudo ${command}`
}

/**
 * Refreshes the package lists. `root` false: needs sudo (apt, apk, zypper) — run it with `sudo -n`
 * or in a terminal; dnf / yum refresh into the user's own cache. Undefined: nothing to refresh
 * (pacman without checkupdates would need a partial sync, which Arch warns against).
 */
export function refreshCommand (pm: PackageManager): { command: string, needsRoot: boolean } | undefined {
    switch (pm) {
        case 'apt': return { command: 'apt-get update', needsRoot: true }
        case 'apk': return { command: 'apk update', needsRoot: true }
        case 'zypper': return { command: 'zypper --non-interactive refresh', needsRoot: true }
        case 'dnf':
        case 'yum': return { command: `${pm} -q makecache`, needsRoot: false }
        default: return undefined
    }
}

/** Typed into an SSH terminal: the package manager shows what it will do and asks */
export function upgradeAllCommand (pm: PackageManager, root: boolean): string {
    switch (pm) {
        case 'apt': return `${sudo(root, 'apt-get update')} && ${sudo(root, 'apt-get upgrade')}`
        case 'dnf': return sudo(root, 'dnf upgrade')
        case 'yum': return sudo(root, 'yum update')
        case 'apk': return `${sudo(root, 'apk update')} && ${sudo(root, 'apk upgrade')}`
        case 'zypper': return sudo(root, 'zypper update')
        case 'pacman': return sudo(root, 'pacman -Syu')
    }
}

/** One package; undefined for pacman (Arch supports whole-system upgrades only) */
export function upgradeOneCommand (pm: PackageManager, root: boolean, name: string): string | undefined {
    if (!SAFE_NAME.test(name)) {
        throw new Error(`not a package name: ${name}`)
    }
    switch (pm) {
        case 'apt': return sudo(root, `apt-get install --only-upgrade ${name}`)
        case 'dnf': return sudo(root, `dnf upgrade ${name}`)
        case 'yum': return sudo(root, `yum update ${name}`)
        case 'apk': return sudo(root, `apk upgrade ${name}`)
        case 'zypper': return sudo(root, `zypper update ${name}`)
        default: return undefined
    }
}
