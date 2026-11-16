/**
 * User accounts of a server: the accounts (`getent passwd`, so LDAP / SSSD accounts show up too,
 * else /etc/passwd), their groups, who may use sudo, the last login (`lastlog2`, `lastlog`, else
 * wtmp through `last`), the password / account state (/etc/shadow, reduced to a state on the server:
 * no password hash ever leaves it) and the number of authorized SSH keys. Only reads; /etc/shadow,
 * the sudoers files and other people's authorized_keys need root, so they are read with
 * passwordless `sudo -n` when the account may, and otherwise reported as not readable. Nothing is
 * installed. No `vscode` import (unit tested).
 */
import { shellQuote } from '../core/util'
import { Clock, LoginRecord, parseLast, tzMinutes } from './loginHistory'

export const ACCOUNTS_MARKER = '@@dari-accounts 1'

/** At most this many accounts and groups are read (a directory with enumeration can list thousands) */
export const ACCOUNT_LIMIT = 5000
/** Accounts with a login shell whose authorized_keys are counted */
export const KEY_ACCOUNT_LIMIT = 300

/** Shells that do not give a login: system accounts */
const NO_LOGIN_SHELL = /(?:^|\/)(?:nologin|false|sync|shutdown|halt)$/

/** Groups that usually give sudo / admin rights (Debian / Ubuntu, RHEL / Alpine / Arch, old Ubuntu) */
export const ADMIN_GROUPS = ['sudo', 'wheel', 'admin']

/** Counts the keys of `name<TAB>home` lines on stdin; run as root (sudo -n sh -c) or as the account */
const KEYS_SCRIPT = [
    'T=$(printf "\\t")',
    'while IFS="$T" read -r n h; do',
    '  [ -n "$n" ] || continue',
    '  f="$h/.ssh/authorized_keys"',
    '  if [ -r "$f" ]; then',
    '    echo "$n$T$(grep -cEv "^[[:space:]]*(#|$)" "$f")"',
    '    command -v ssh-keygen >/dev/null 2>&1 && ssh-keygen -lf "$f" 2>/dev/null | head -n 50 | while read -r l; do echo "$n${T}fp$T$l"; done',
    '  elif [ -e "$f" ] || { [ -d "$h" ] && ! [ -x "$h" ]; } || { [ -d "$h/.ssh" ] && ! [ -x "$h/.ssh" ]; }; then echo "$n${T}denied"',
    '  else echo "$n${T}0"',
    '  fi',
    'done',
    'exit 0',
].join('\n')

/** Reduces /etc/shadow to `name:state:lastchg:min:max:warn:inactive:expire` (no hashes) */
const SHADOW_AWK = [
    "awk -F: '{ p = $2; k = \"set\"",
    '  if (p == "") k = "empty"',
    '  else if (p ~ /^!/) { q = p; sub(/^!+/, "", q); k = (q == "" || q == "x" || q ~ /^[*]/) ? "nopassword" : "locked" }',
    '  else if (p == "x" || p ~ /^[*]/) k = "nopassword"',
    "  print $1 \":\" k \":\" $3 \":\" $4 \":\" $5 \":\" $6 \":\" $7 \":\" $8 }'",
].join('\n')

/** Sent on stdin of `sh -s` */
export const ACCOUNTS_SCRIPT = [
    'export LC_ALL=C',
    // useradd, usermod, lastlog2… are in sbin, which a normal account's PATH often lacks
    'PATH="$PATH:/usr/sbin:/sbin"',
    `echo '${ACCOUNTS_MARKER}'`,
    'U=$(id -u); echo "@@uid $U"; echo "@@user $(id -un 2>/dev/null)"',
    'echo "@@now $(date +%s)"; echo "@@tz $(date +%z)"',
    "[ -r /etc/login.defs ] && awk '$1 == \"UID_MIN\" || $1 == \"UID_MAX\" { print \"@@\" tolower($1) \" \" $2 }' /etc/login.defs",
    'P=',
    `command -v getent >/dev/null 2>&1 && P=$(getent passwd 2>/dev/null | head -n ${ACCOUNT_LIMIT + 1})`,
    `if [ -n "$P" ]; then echo '@@source getent'; else P=$(head -n ${ACCOUNT_LIMIT + 1} /etc/passwd); echo '@@source file'; fi`,
    "echo '@@passwd'; printf '%s\\n' \"$P\"",
    "echo '@@local'; cut -d: -f1 /etc/passwd 2>/dev/null",
    'G=',
    `command -v getent >/dev/null 2>&1 && G=$(getent group 2>/dev/null | head -n ${ACCOUNT_LIMIT + 1})`,
    `[ -n "$G" ] || G=$(head -n ${ACCOUNT_LIMIT + 1} /etc/group 2>/dev/null)`,
    "echo '@@group'; printf '%s\\n' \"$G\"",
    // root, or passwordless sudo (never a prompt), for /etc/shadow, the sudoers files and other people's keys
    'A=self; SU=',
    'if [ "$U" = 0 ]; then A=root',
    'elif command -v sudo >/dev/null 2>&1; then',
    '  if E=$(sudo -n true 2>&1); then A=sudo; SU="sudo -n"',
    "  else echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"",
    '  fi',
    'fi',
    'echo "@@access $A"',
    'if [ "$A" != self ] || [ -r /etc/shadow ]; then',
    `  echo '@@shadow'; $SU cat /etc/shadow 2>/dev/null | ${SHADOW_AWK} | head -n ${ACCOUNT_LIMIT + 1}`,
    "elif [ -e /etc/shadow ]; then echo '@@denied shadow'",
    'fi',
    'if [ "$A" != self ] || [ -r /etc/sudoers ]; then',
    "  echo '@@sudoers'",
    '  for f in /etc/sudoers $($SU find /etc/sudoers.d -maxdepth 1 -type f 2>/dev/null | sort); do',
    // sudo skips files in sudoers.d with a dot or ending in ~
    '    case "${f#/etc/sudoers.d/}" in *.*|*~) [ "$f" = /etc/sudoers ] || continue ;; esac',
    "    $SU cat \"$f\" 2>/dev/null | awk -v f=\"$f\" '!/^[[:space:]]*(#|$)/ || /^#include/ { print f \"\\t\" $0 }' | head -n 2000",
    '  done',
    "elif [ -e /etc/sudoers ]; then echo '@@denied sudoers'",
    'fi',
    // the account's own rights: sudo -l without a password works when a rule has NOPASSWD
    "[ \"$U\" != 0 ] && command -v sudo >/dev/null 2>&1 && { echo '@@mysudo'; sudo -n -l 2>&1 | head -n 100; }",
    'if command -v lastlog2 >/dev/null 2>&1 && [ -r /var/lib/lastlog/lastlog2.db ]; then',
    `  echo '@@lastlog lastlog2'; echo '@@logins'; lastlog2 -a 2>/dev/null | head -n ${ACCOUNT_LIMIT + 1}`,
    'elif command -v lastlog >/dev/null 2>&1 && [ -s /var/log/lastlog ]; then',
    `  echo '@@lastlog lastlog'; echo '@@logins'; lastlog 2>/dev/null | grep -v 'Never logged in' | head -n ${ACCOUNT_LIMIT + 1}`,
    'fi',
    // util-linux and wtmpdb: full times; BusyBox knows no options
    "echo '@@last'; L=$(last -F -w -i -n 2000 2>/dev/null) || L=$(last 2>&1 | head -n 2000); printf '%s\\n' \"$L\"",
    `K=$(printf '%s\\n' "$P" | awk -F: '$7 !~ /(^|\\/)(nologin|false|sync|shutdown|halt)$/ && $6 != "" { print $1 "\\t" $6 }' | head -n ${KEY_ACCOUNT_LIMIT})`,
    `KS=${shellQuote(KEYS_SCRIPT)}`,
    'if [ "$A" = sudo ] && R=$(printf \'%s\\n\' "$K" | sudo -n sh -c "$KS" 2>/dev/null) && [ -n "$R" ]; then echo \'@@keysvia sudo\'',
    "else R=$(printf '%s\\n' \"$K\" | sh -c \"$KS\")",
    'fi',
    "echo '@@keys'; printf '%s\\n' \"$R\"",
    "printf '@@tools'; for c in useradd usermod chage gpasswd passwd adduser addgroup delgroup; do command -v $c >/dev/null 2>&1 && printf ' %s' $c; done; echo",
    "echo '@@end'",
    '',
].join('\n')

export type PasswordState = 'set' | 'locked' | 'nopassword' | 'empty'

export interface PasswordInfo {
    state: PasswordState
    /** Epoch ms of the last change; undefined: never set / unknown */
    lastChange?: number
    /** chage -d 0: a new password at the next login */
    mustChange: boolean
    /** Epoch ms when the password stops working (last change + maximum days) */
    expires?: number
    passwordExpired: boolean
    /** Epoch ms; from then on nobody can log in with this account, not even with a key */
    accountExpires?: number
    accountExpired: boolean
}

export interface SudoRule {
    file: string
    /** The rule as written (continuation lines joined) */
    line: string
    /** Matched through a group: the group's name */
    group?: string
    nopasswd: boolean
    /** May run every command */
    all: boolean
}

export interface SudoInfo {
    /** From the sudoers files (read) or assumed from a group named sudo / wheel / admin (not read) */
    known: boolean
    /** Group memberships that give sudo (sudo, wheel, admin, or a %group rule) */
    groups: string[]
    rules: SudoRule[]
    /** Some rule allows every command */
    all: boolean
    /** Some rule needs no password */
    nopasswd: boolean
}

export type KeyState = { count: number, fingerprints: string[] } | 'denied'

export interface LastLogin {
    /** Epoch ms */
    time?: number
    port?: string
    from?: string
    source: 'lastlog' | 'lastlog2' | 'wtmp'
}

export interface Account {
    name: string
    uid: number
    gid: number
    /** Full name / comment (GECOS) */
    gecos: string
    home: string
    shell: string
    /** The shell gives a login (not nologin / false) */
    loginShell: boolean
    /** A person: root, or uid ≥ UID_MIN with a login shell; the rest are system accounts */
    person: boolean
    /** The account of this connection */
    current: boolean
    /** Not in /etc/passwd: from LDAP / SSSD / NIS */
    directory: boolean
    primaryGroup?: string
    /** All groups, the primary one first */
    groups: string[]
    /** Can use sudo or is root; undefined: no */
    sudo?: SudoInfo
    lastLogin?: LastLogin
    /** Undefined: /etc/shadow not readable, or no entry */
    password?: PasswordInfo
    /** Undefined: not looked at (no login shell, or past the limit) */
    keys?: KeyState
}

export type Access = 'root' | 'sudo' | 'self'

export interface AccountList {
    uid: number
    user: string
    now: number
    uidMin: number
    uidMax: number
    /** Where the accounts come from */
    source: 'getent' | 'file'
    /** More than ACCOUNT_LIMIT accounts: the rest are not shown */
    truncated: boolean
    /** How root-only files were read */
    access: Access
    sudoError?: string
    /** Read: /etc/shadow, the sudoers files */
    shadowRead: boolean
    sudoersRead: boolean
    /** Other people's authorized_keys were counted as root */
    keysAsRoot: boolean
    lastLogSource?: 'lastlog' | 'lastlog2'
    /** `sudo -n -l` of this account (not root) */
    mySudo: string[]
    /** Account tools on the server, for the commands offered in a terminal */
    tools: string[]
    /** Groups that give sudo through a %group rule, or the usual ones when the rules are not readable */
    adminGroups: string[]
    accounts: Account[]
}

interface PasswdEntry {
    name: string
    uid: number
    gid: number
    gecos: string
    home: string
    shell: string
}

export function parsePasswd (lines: string[]): PasswdEntry[] {
    const out: PasswdEntry[] = []
    const seen = new Set<string>()
    for (const line of lines) {
        const f = line.split(':')
        if (f.length < 7 || !f[0] || seen.has(f[0]) || /^[+-]/.test(f[0])) {
            continue
        }
        const uid = Number(f[2])
        const gid = Number(f[3])
        if (!Number.isInteger(uid) || !Number.isInteger(gid)) {
            continue
        }
        seen.add(f[0])
        out.push({ name: f[0], uid, gid, gecos: f[4].split(',')[0], home: f[5], shell: f.slice(6).join(':') })
    }
    return out
}

export interface GroupEntry {
    name: string
    gid: number
    members: string[]
}

export function parseGroups (lines: string[]): GroupEntry[] {
    const out: GroupEntry[] = []
    for (const line of lines) {
        const f = line.split(':')
        if (f.length < 3 || !f[0]) {
            continue
        }
        out.push({ name: f[0], gid: Number(f[2]), members: (f[3] ?? '').split(',').map(s => s.trim()).filter(Boolean) })
    }
    return out
}

const DAY = 86400000

/** `name:state:lastchg:min:max:warn:inactive:expire` (already reduced on the server) */
export function parseShadow (lines: string[], now: number): Map<string, PasswordInfo> {
    const out = new Map<string, PasswordInfo>()
    const days = (s: string | undefined): number | undefined => s && /^-?\d+$/.test(s) && Number(s) >= 0 ? Number(s) : undefined
    for (const line of lines) {
        const [name, state, last, , max, , inactive, expire] = line.split(':')
        if (!name || !['set', 'locked', 'nopassword', 'empty'].includes(state)) {
            continue
        }
        const lastDays = days(last)
        const maxDays = days(max)
        const mustChange = lastDays === 0
        const lastChange = lastDays ? lastDays * DAY : undefined
        // 99999 days is "never"
        const expires = lastChange !== undefined && maxDays !== undefined && maxDays < 99999 ? lastChange + maxDays * DAY : undefined
        const inactiveDays = days(inactive)
        const expireDays = days(expire)
        const accountExpires = expireDays !== undefined ? expireDays * DAY : undefined
        out.set(name, {
            state: state as PasswordState,
            lastChange,
            mustChange,
            expires,
            passwordExpired: mustChange || (expires !== undefined && now >= expires + (inactiveDays ?? 0) * DAY),
            accountExpires,
            accountExpired: accountExpires !== undefined && now >= accountExpires,
        })
    }
    return out
}

/** "Mon Nov 16 01:26:07 +0000 2026" at the end of a lastlog / lastlog2 line */
const LASTLOG_TIME = /\s([A-Z][a-z]{2}) ([A-Z][a-z]{2}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) ([+-]\d{4}) (\d{4})\s*$/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `lastlog` (shadow) and `lastlog2` (util-linux): "Username Port From Latest", without "Never logged in" */
export function parseLastlog (lines: string[], source: 'lastlog' | 'lastlog2'): Map<string, LastLogin> {
    const out = new Map<string, LastLogin>()
    for (const line of lines) {
        if (/^Username\s/.test(line) || /Never logged in/.test(line)) {
            continue
        }
        const m = LASTLOG_TIME.exec(line)
        if (!m) {
            continue
        }
        const [, , mon, d, h, mi, s, zone, y] = m
        const month = MONTHS.indexOf(mon)
        if (month < 0) {
            continue
        }
        const time = Date.UTC(Number(y), month, Number(d), Number(h), Number(mi), Number(s)) - tzMinutes(zone) * 60000
        const [name, ...middle] = line.slice(0, m.index).trim().split(/\s+/)
        let port: string | undefined
        let from: string | undefined
        if (middle.length >= 2) {
            port = middle[0]
            from = middle.slice(1).join(' ')
        } else if (middle.length === 1) {
            // only one column: a terminal (local login) or an address
            if (/^(pts\/|tty|console|ssh|:)/.test(middle[0])) {
                port = middle[0]
            } else {
                from = middle[0]
            }
        }
        out.set(name, { time, port, from, source })
    }
    return out
}

/** The newest login of each account in `last` (wtmp is newest first) */
export function lastLogins (records: LoginRecord[]): Map<string, LastLogin> {
    const out = new Map<string, LastLogin>()
    for (const r of records) {
        if (!r.system && !out.has(r.user)) {
            out.set(r.user, { time: r.start, port: r.tty, from: r.from, source: 'wtmp' })
        }
    }
    return out
}

interface SudoSpec {
    file: string
    line: string
    who: string[]
    nopasswd: boolean
    all: boolean
}

/** Splits at commas outside parentheses */
function splitList (s: string): string[] {
    const out: string[] = []
    let depth = 0
    let cur = ''
    for (const ch of s) {
        if (ch === '(') {
            depth++
        } else if (ch === ')') {
            depth = Math.max(0, depth - 1)
        }
        if (ch === ',' && depth === 0) {
            out.push(cur.trim())
            cur = ''
        } else {
            cur += ch
        }
    }
    if (cur.trim()) {
        out.push(cur.trim())
    }
    return out
}

/**
 * `file<TAB>line` from /etc/sudoers and /etc/sudoers.d: the user specifications ("who host=(runas)
 * TAGS: commands"), with User_Alias names expanded. Defaults and other aliases are skipped.
 */
export function parseSudoers (lines: string[]): SudoSpec[] {
    const joined: { file: string, line: string }[] = []
    for (const raw of lines) {
        const tab = raw.indexOf('\t')
        if (tab < 0) {
            continue
        }
        const file = raw.slice(0, tab)
        const text = raw.slice(tab + 1)
        const prev = joined[joined.length - 1]
        if (prev && prev.file === file && prev.line.endsWith('\\')) {
            prev.line = `${prev.line.slice(0, -1)} ${text.trim()}`
        } else {
            joined.push({ file, line: text.trim() })
        }
    }
    const userAliases = new Map<string, string[]>()
    const specs: SudoSpec[] = []
    for (const { file, line } of joined) {
        // a comment, but #1005 is a uid
        const clean = line.replace(/\s+#(?!\d).*$/, '').trim()
        if (!clean || /^(#|@)?include/.test(clean) || /^Defaults/.test(clean) || /^(Host|Runas|Cmnd|Cmd)_Alias\s/.test(clean)) {
            continue
        }
        const alias = /^User_Alias\s+(.*)$/.exec(clean)
        if (alias) {
            for (const def of alias[1].split(':')) {
                const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(def)
                if (m) {
                    userAliases.set(m[1], splitList(m[2]))
                }
            }
            continue
        }
        // who  host = (runas) TAGS: commands [: host = …]
        const m = /^(.+?)\s+([^\s=]+(?:\s*,\s*[^\s=]+)*)\s*=\s*(.*)$/.exec(clean)
        if (!m) {
            continue
        }
        const who: string[] = []
        const expand = (list: string[], depth: number): void => {
            for (const w of list) {
                const name = w.replace(/^!/, '')
                if (w.startsWith('!')) {
                    continue
                }
                const a = userAliases.get(name)
                if (a && depth < 5) {
                    expand(a, depth + 1)
                } else {
                    who.push(name)
                }
            }
        }
        expand(splitList(m[1]), 0)
        const rest = m[3]
        const nopasswd = /\bNOPASSWD\s*:/.test(rest)
        // the commands after the runas list and the tags
        const commands = rest.replace(/^\([^)]*\)\s*/, '').replace(/^(?:[A-Z_]+\s*:\s*)+/, '')
        const all = splitList(commands).some(c => c === 'ALL')
        specs.push({ file, line, who, nopasswd, all })
    }
    return specs
}

/** `sudo -n -l`: the rules after "User x may run the following commands on y:" */
export function parseSudoList (lines: string[]): SudoRule[] {
    const out: SudoRule[] = []
    let inRules = false
    for (const line of lines) {
        if (/^User \S+ may run the following commands/.test(line)) {
            inRules = true
            continue
        }
        const rule = line.trim()
        if (!inRules || !rule.startsWith('(')) {
            continue
        }
        const commands = rule.replace(/^\([^)]*\)\s*/, '').replace(/^(?:[A-Z_]+\s*:\s*)+/, '')
        out.push({ file: 'sudo -l', line: rule, nopasswd: /\bNOPASSWD\s*:/.test(rule), all: splitList(commands).some(c => c === 'ALL') })
    }
    return out
}

function specMatches (who: string, a: PasswdEntry, groups: string[]): string | true | undefined {
    if (who === 'ALL') {
        return true
    }
    if (who === a.name || who === `#${a.uid}`) {
        return true
    }
    const g = /^%:?(.+)$/.exec(who)
    if (g) {
        const name = g[1].startsWith('#') ? undefined : g[1]
        if (name ? groups.includes(name) : false) {
            return name
        }
    }
    return undefined
}

function sections (lines: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>()
    let current: string[] | undefined
    for (const line of lines) {
        if (/^@@[a-z_]+$/.test(line)) {
            current = []
            out.set(line.slice(2), current)
        } else if (/^@@[a-z_]+ /.test(line)) {
            current = undefined
        } else if (current) {
            current.push(line)
        }
    }
    return out
}

export function isLoginShell (shell: string): boolean {
    return !NO_LOGIN_SHELL.test(shell.trim())
}

export function parseAccounts (stdout: string): AccountList {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(ACCOUNTS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const body = lines.slice(start + 1)
    const value = (tag: string): string | undefined => body.find(l => l.startsWith(`@@${tag} `))?.slice(tag.length + 3).trim()
    const s = sections(body)
    const num = (v: string | undefined, fallback: number): number => v !== undefined && /^\d+$/.test(v) ? Number(v) : fallback
    const nowSec = Number(value('now'))
    const now = Number.isFinite(nowSec) ? nowSec * 1000 : Date.now()
    const clock: Clock = { now, tz: tzMinutes(value('tz')) }
    const uid = num(value('uid'), -1)
    const user = value('user') ?? ''
    const uidMin = num(value('uid_min'), 1000)
    const uidMax = num(value('uid_max'), 60000)
    const access = (['root', 'sudo', 'self'] as Access[]).find(a => a === value('access')) ?? 'self'

    const passwdLines = (s.get('passwd') ?? []).filter(l => l.trim())
    const truncated = passwdLines.length > ACCOUNT_LIMIT
    const passwd = parsePasswd(passwdLines.slice(0, ACCOUNT_LIMIT))
    const local = new Set((s.get('local') ?? []).map(l => l.trim()).filter(Boolean))
    const groups = parseGroups(s.get('group') ?? [])
    const groupByGid = new Map<number, string>()
    for (const g of groups) {
        if (!groupByGid.has(g.gid)) {
            groupByGid.set(g.gid, g.name)
        }
    }
    const membersOf = new Map<string, string[]>()
    for (const g of groups) {
        for (const m of g.members) {
            const list = membersOf.get(m) ?? []
            if (!list.includes(g.name)) {
                list.push(g.name)
            }
            membersOf.set(m, list)
        }
    }

    const shadowRead = s.has('shadow')
    const shadow = parseShadow(s.get('shadow') ?? [], now)
    const sudoersRead = s.has('sudoers')
    const specs = parseSudoers(s.get('sudoers') ?? [])
    const groupRules = [...new Set(specs.flatMap(sp => sp.who).map(w => /^%:?([^#].*)$/.exec(w)?.[1]).filter((g): g is string => !!g))]
    const knownGroups = new Set(groups.map(g => g.name))
    const adminGroups = sudoersRead
        ? groupRules.filter(g => knownGroups.has(g))
        : ADMIN_GROUPS.filter(g => knownGroups.has(g))

    const mySudo = (s.get('mysudo') ?? []).filter(l => l.trim())
    const mySudoRules = parseSudoList(mySudo)

    const lastLogSource = value('lastlog') === 'lastlog2' ? 'lastlog2' : value('lastlog') === 'lastlog' ? 'lastlog' : undefined
    const fromLastlog = lastLogSource ? parseLastlog(s.get('logins') ?? [], lastLogSource) : new Map<string, LastLogin>()
    const fromWtmp = lastLogins(parseLast(s.get('last') ?? [], clock))

    const keys = new Map<string, KeyState>()
    for (const line of s.get('keys') ?? []) {
        const [name, what, ...rest] = line.split('\t')
        if (!name || what === undefined) {
            continue
        }
        if (what === 'denied') {
            keys.set(name, 'denied')
        } else if (what === 'fp') {
            const k = keys.get(name)
            if (k && k !== 'denied') {
                k.fingerprints.push(rest.join('\t').trim())
            }
        } else if (/^\d+$/.test(what)) {
            keys.set(name, { count: Number(what), fingerprints: [] })
        }
    }

    const accounts: Account[] = passwd.map(p => {
        const primaryGroup = groupByGid.get(p.gid)
        const all = [...new Set([...primaryGroup ? [primaryGroup] : [], ...membersOf.get(p.name) ?? []])]
        const loginShell = isLoginShell(p.shell)
        let sudo: SudoInfo | undefined
        if (sudoersRead) {
            const rules: SudoRule[] = []
            for (const sp of specs) {
                for (const w of sp.who) {
                    const hit = specMatches(w, p, all)
                    if (hit) {
                        rules.push({ file: sp.file, line: sp.line, group: hit === true ? undefined : hit, nopasswd: sp.nopasswd, all: sp.all })
                        break
                    }
                }
            }
            if (rules.length) {
                sudo = {
                    known: true,
                    groups: [...new Set(rules.map(r => r.group).filter((g): g is string => !!g))],
                    rules, all: rules.some(r => r.all), nopasswd: rules.some(r => r.nopasswd),
                }
            }
        } else {
            const via = all.filter(g => ADMIN_GROUPS.includes(g))
            // this account's own rules are known from `sudo -n -l` when no rule wants a password
            const own = p.name === user ? mySudoRules : []
            if (own.length) {
                sudo = { known: true, groups: via, rules: own, all: own.some(r => r.all), nopasswd: own.some(r => r.nopasswd) }
            } else if (via.length) {
                sudo = { known: false, groups: via, rules: [], all: true, nopasswd: false }
            }
        }
        return {
            name: p.name, uid: p.uid, gid: p.gid, gecos: p.gecos, home: p.home, shell: p.shell,
            loginShell,
            person: p.uid === 0 || (loginShell && p.uid >= uidMin && p.uid !== 65534),
            current: p.name === user,
            directory: local.size > 0 && !local.has(p.name),
            primaryGroup,
            groups: all,
            sudo,
            lastLogin: fromLastlog.get(p.name) ?? fromWtmp.get(p.name),
            password: shadow.get(p.name),
            keys: keys.get(p.name),
        }
    })

    return {
        uid, user, now, uidMin, uidMax,
        source: value('source') === 'getent' ? 'getent' : 'file',
        truncated,
        access,
        sudoError: value('sudoerr') || undefined,
        shadowRead,
        sudoersRead,
        keysAsRoot: access === 'root' || body.includes('@@keysvia sudo'),
        lastLogSource,
        mySudo,
        tools: (value('tools') ?? '').split(/\s+/).filter(Boolean),
        adminGroups,
        accounts,
    }
}

/** Is root or may use sudo (as far as known) */
export function isAdmin (a: Account): boolean {
    return a.uid === 0 || !!a.sudo
}

/** Cannot log in at all (expired account) or not with a password */
export function isLocked (a: Account): boolean {
    return !!a.password && (a.password.accountExpired || a.password.state === 'locked')
}

export interface AccountSummary {
    people: number
    admins: number
    system: number
    /** System accounts that still have a login shell */
    systemWithShell: number
}

export function summarize (list: AccountList): AccountSummary {
    const people = list.accounts.filter(a => a.person)
    const system = list.accounts.filter(a => !a.person)
    return {
        people: people.length,
        admins: list.accounts.filter(isAdmin).length,
        system: system.length,
        systemWithShell: system.filter(a => a.loginShell).length,
    }
}

export type AccountChange = 'lock' | 'unlock' | 'expire' | 'unexpire' | 'mustChange' | 'password' | 'addAdmin' | 'removeAdmin'

/**
 * The command that makes a change, for the user to run in a terminal (the extension changes
 * nothing itself); undefined when the server has no tool for it. `sudo` unless root.
 */
export function changeCommand (change: AccountChange, name: string, opts: { root: boolean, tools: string[], group?: string }): string | undefined {
    const has = (c: string): boolean => opts.tools.includes(c)
    const s = opts.root ? '' : 'sudo '
    const n = shellQuote(name)
    const g = opts.group ? shellQuote(opts.group) : undefined
    switch (change) {
        case 'lock':
            return has('usermod') ? `${s}usermod -L ${n}` : has('passwd') ? `${s}passwd -l ${n}` : undefined
        case 'unlock':
            return has('usermod') ? `${s}usermod -U ${n}` : has('passwd') ? `${s}passwd -u ${n}` : undefined
        case 'expire':
            return has('usermod') ? `${s}usermod -e 1 ${n}` : undefined
        case 'unexpire':
            return has('usermod') ? `${s}usermod -e '' ${n}` : undefined
        case 'mustChange':
            return has('chage') ? `${s}chage -d 0 ${n}` : undefined
        case 'password':
            return has('passwd') ? `${s}passwd ${n}` : undefined
        case 'addAdmin':
            return !g ? undefined : has('usermod') ? `${s}usermod -aG ${g} ${n}` : has('gpasswd') ? `${s}gpasswd -a ${n} ${g}` : has('addgroup') ? `${s}addgroup ${n} ${g}` : undefined
        case 'removeAdmin':
            return !g ? undefined : has('gpasswd') ? `${s}gpasswd -d ${n} ${g}` : has('delgroup') ? `${s}delgroup ${n} ${g}` : undefined
    }
}

/** Adding an account: `useradd -m` and a password, else BusyBox / Debian `adduser` (asks for the password) */
export function addUserCommand (name: string, opts: { root: boolean, tools: string[] }): string | undefined {
    const s = opts.root ? '' : 'sudo '
    const n = shellQuote(name)
    if (opts.tools.includes('useradd')) {
        return `${s}useradd -m ${n} && ${s}passwd ${n}`
    }
    return opts.tools.includes('adduser') ? `${s}adduser ${n}` : undefined
}

/** POSIX-ish account names (useradd's default rule, plus capitals and dots as many systems allow) */
export function validAccountName (name: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(name)
}
