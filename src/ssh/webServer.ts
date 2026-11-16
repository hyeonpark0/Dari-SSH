/**
 * The web servers of a host (nginx, Apache) through their own tools, nothing installed:
 *   - which ones there are (`nginx`, Debian `apache2ctl` / RHEL `httpd`), their version, and their
 *     state (systemd's, or whether the process runs);
 *   - the config test (`nginx -t`, `apachectl configtest`) — as root, so through `sudo -n` for
 *     other accounts (nginx cannot even open its pid file without root);
 *   - the sites: nginx `server` blocks from `nginx -T` (when the test passes and may run), else
 *     from the config files themselves (read with `sudo -n cat` when needed), includes followed
 *     here; Apache `VirtualHost` blocks from the config files, `apachectl -S` (`httpd -S` on RHEL,
 *     whose apachectl has no -S) telling which ones are loaded; Debian's sites-available /
 *     sites-enabled with what is enabled.
 * Changes are small root scripts: test, then reload (systemctl, or `nginx -s reload` /
 * `apachectl graceful` / `httpd -k graceful` without systemd) only when the test passed; enabling /
 * disabling a Debian site (the sites-enabled link, a2ensite / a2dissite) followed by a test.
 * No `vscode` import (unit tested).
 */
import { posix as posixPath } from 'path'
import { shellQuote } from '../core/util'
import { configPath } from './tlsCertificates'

export const WEB_MARKER = '@@dari-webserver 1'
export const WEB_ACTION_MARKER = '@@dari-webserver-action 1'

/** Largest config file read (a site file is a few KB) */
const MAX_FILE = 262144

export type WebServerKind = 'nginx' | 'apache'

export interface WebSite {
    server: WebServerKind
    file: string
    line: number
    /** nginx `listen` values ("443 ssl", "[::]:80 default_server"), Apache VirtualHost addresses ("*:443") */
    listen: string[]
    /** server_name / ServerName + ServerAlias */
    names: string[]
    root?: string
    /** nginx proxy_pass targets; Apache "ProxyPass /api http://…" as "/api → http://…" */
    proxyPass: string[]
    sslCertificate?: string
    accessLogs: string[]
    errorLogs: string[]
    /** In the running configuration: included from the main config (nginx), listed by `-S` (Apache) */
    loaded: boolean
    /** Debian sites-available name, when the block is in one of those files */
    site?: string
    /** nginx: http or stream */
    context?: string
    /** Apache: the main server (no VirtualHost at all) */
    main?: boolean
}

export interface DebianSite {
    name: string
    /** /etc/nginx/sites-available/app */
    path: string
    enabled: boolean
    /** The entry in sites-enabled, when enabled */
    link?: string
    /** symlink (the usual), or a plain file copied there (cannot be disabled by unlinking) */
    linkKind?: 'symlink' | 'file'
}

/** How the config test went: as root (directly or through sudo -n), or not run for want of root */
export type ConfigTestState = 'ok' | 'failed' | 'unknown'

export interface WebServer {
    kind: WebServerKind
    /** "nginx/1.22.1", "Apache/2.4.62 (Rocky Linux)" */
    version?: string
    /** /usr/sbin/nginx, /usr/sbin/apache2 or /usr/sbin/httpd */
    binary: string
    /** Apache's control script (apache2ctl / apachectl) */
    ctl?: string
    layout: 'debian' | 'rhel' | 'other'
    /** /etc/nginx, /etc/apache2, /etc/httpd */
    configRoot: string
    mainConfig: string
    /** systemd unit (nginx, apache2, httpd) when systemd runs and has one */
    unit?: string
    /** systemd: active, inactive, failed…; without it: running / stopped (from /proc) */
    state: string
    /** systemd is-enabled (enabled, disabled…) */
    enabled?: string
    running: boolean
    test: ConfigTestState
    /** What the test printed */
    testOutput: string
    /** The test (and dump) went through sudo -n */
    viaSudo: boolean
    /** Why sudo -n did not work, when it did not */
    sudoError?: string
    /** Where the sites come from: the server's own dump (nginx -T / -S) or the config files */
    source: 'dump' | 'files'
    sites: WebSite[]
    /** Debian sites-available (empty elsewhere) */
    available: DebianSite[]
    /** a2ensite / a2dissite exist (Debian Apache) */
    siteTools: boolean
    /** Log files: the global ones first, then the sites' (paths with variables left out) */
    logs: string[]
    /** Files the account could not read even with sudo -n */
    unreadable: string[]
}

export interface WebServerReport {
    uid: number
    systemd: boolean
    servers: WebServer[]
}

const PATH_LINE = 'PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"; export PATH'

/** Shell functions shared by the scripts: root through sudo -n, files with every line prefixed by | */
const COMMON = [
    'LC_ALL=C; export LC_ALL',
    PATH_LINE,
    'U=$(id -u)',
    'S=; [ "$U" != 0 ] && command -v sudo >/dev/null 2>&1 && S=1',
    'asroot() { if [ "$U" = 0 ]; then "$@"; elif [ -n "$S" ]; then sudo -n "$@"; else echo "sudo: command not found" >&2; return 127; fi; }',
    'pre() { sed \'s/^/|/\'; }',
    // the path is not there, as far as this account can see: its nearest existing folder can be searched
    'gone() { d=$(dirname "$1"); while [ ! -e "$d" ]; do d=$(dirname "$d"); done; [ -x "$d" ]; }',
]

/** Sent on stdin of `sh -s`: both servers, their tests, dumps and config files, Debian's site folders */
export const WEB_SCRIPT = [
    ...COMMON,
    `echo '${WEB_MARKER}'`,
    'echo "@@uid $U"',
    'SD=0; [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && SD=1',
    'echo "@@systemd $SD"',
    'SEEN="|"',
    'dump() {',
    '  case "$SEEN" in *"|$1|"*) return 0;; esac; SEEN="$SEEN$1|"',
    // an unmatched glob, or a file that is not there (when the folder can be searched): nothing to read
    '  case "$1" in *\'*\'*) return 0;; esac',
    '  if [ ! -e "$1" ] && gone "$1"; then return 0; fi',
    '  C=',
    '  if [ -r "$1" ]; then [ -f "$1" ] || return 0; echo "@@file $1"; head -c ' + MAX_FILE + ' "$1" | pre; echo',
    '  elif [ -n "$S" ] && C=$(sudo -n cat "$1" 2>&1); then echo "@@file $1 sudo"; printf \'%s\\n\' "$C" | head -c ' + MAX_FILE + ' | pre',
    '  else case "$C" in *"No such file"*|*"Is a directory"*) ;; *) echo "@@unreadable $1"; [ -n "$C" ] && echo "@@sudoerr $(printf \'%s\' "$C" | head -n 1)";; esac',
    '  fi',
    '}',
    // systemd's view of the unit (when it has one), and whether the process runs (any init)
    'state() {',
    '  if [ "$SD" = 1 ] && [ "$(systemctl show -p LoadState --value "$1" 2>/dev/null)" = loaded ]; then',
    '    echo "@@unit $1 $(systemctl is-active "$1" 2>/dev/null) $(systemctl is-enabled "$1" 2>/dev/null)"',
    '  fi',
    '  if grep -qx "$2" /proc/[0-9]*/comm 2>/dev/null; then echo "@@running 1"; else echo "@@running 0"; fi',
    '}',
    // The test as root; when sudo -n cannot, the account itself (works where it may read everything)
    'test_as() {',
    '  W=sudo; [ "$U" = 0 ] && W=root',
    '  T=$(asroot "$@" 2>&1); E=$?',
    '  if [ "$E" != 0 ] && [ "$U" != 0 ] && printf \'%s\\n\' "$T" | grep -qiE \'^sudo:|a password is required|a terminal is required|not in the sudoers|not allowed to (execute|run)|may not run sudo\'; then',
    '    echo "@@sudoerr $(printf \'%s\\n\' "$T" | grep -iE \'^sudo:|password|sudoers|not allowed|may not\' | head -n 1)"',
    '    W=plain; T=$("$@" 2>&1); E=$?',
    '  fi',
    '  echo "@@test $E $W"; printf \'%s\\n\' "$T" | pre',
    '}',
    'run_as() { if [ "$W" = plain ]; then "$@"; else asroot "$@"; fi; }',
    'sites() {',
    '  [ -d "$1/sites-available" ] || return 0',
    '  echo "@@sites $1"',
    '  for f in "$1"/sites-available/*; do [ -f "$f" ] && echo "@@available $f"; done',
    '  for f in "$1"/sites-enabled/*; do if [ -L "$f" ]; then echo "@@enabled $f -> $(readlink "$f")"; elif [ -f "$f" ]; then echo "@@enabled $f"; fi; done',
    '  for f in "$1"/sites-available/*; do dump "$f"; done',
    '}',
    'N=$(command -v nginx 2>/dev/null)',
    'if [ -n "$N" ]; then',
    '  echo "@@server nginx $N"',
    '  V=$("$N" -V 2>&1)',
    '  printf \'%s\\n\' "$V" | sed -n \'s/^nginx version: /@@version /p\'',
    '  printf \'%s\\n\' "$V" | tr \' \' \'\\n\' | grep -E \'^--(prefix|conf-path|error-log-path|http-log-path)=\' | sed \'s/^/@@build /\'',
    '  C=$(printf \'%s\\n\' "$V" | tr \' \' \'\\n\' | sed -n \'s/^--conf-path=//p\' | head -n 1); [ -n "$C" ] || C=/etc/nginx/nginx.conf',
    '  D=$(dirname "$C")',
    '  echo "@@conf $C"',
    '  state nginx nginx',
    '  test_as "$N" -t',
    '  if [ "$E" = 0 ]; then echo "@@dump"; run_as "$N" -T 2>/dev/null | head -c 8388608 | pre; fi',
    '  echo "@@files"',
    '  if [ "$E" != 0 ]; then for f in "$C" "$D"/*.conf "$D"/conf.d/* "$D"/sites-enabled/* "$D"/snippets/* "$D"/default.d/* "$D"/modules-enabled/*; do dump "$f"; done; fi',
    '  sites "$D"',
    'fi',
    'A=$(command -v apache2ctl 2>/dev/null || command -v apachectl 2>/dev/null)',
    'H=$(command -v apache2 2>/dev/null || command -v httpd 2>/dev/null)',
    'if [ -n "$A$H" ]; then',
    '  R=/etc/httpd; P=httpd; [ -d /etc/apache2 ] && { R=/etc/apache2; P=apache2; }',
    '  echo "@@server apache ${H:-$A}"',
    '  [ -n "$A" ] && echo "@@ctl $A"',
    '  echo "@@conf $R"',
    // Debian's apache2 needs the environment its apache2ctl sets; RHEL's apachectl has no -S
    '  if [ "$P" = apache2 ] && [ -n "$A" ]; then X="$A"; else X="${H:-$A}"; fi',
    '  "$X" -v 2>/dev/null | sed -n \'s/^Server version: /@@version /p\'',
    '  state $P $P',
    '  if [ -n "$A" ]; then test_as "$A" configtest; else test_as "$H" -t; fi',
    '  O=$(run_as "$X" -S 2>&1); echo "@@vhosts $?"; printf \'%s\\n\' "$O" | pre',
    '  command -v a2ensite >/dev/null 2>&1 && echo "@@sitetools"',
    '  echo "@@files"',
    '  for f in "$R"/envvars "$R"/apache2.conf "$R"/ports.conf "$R"/conf/httpd.conf "$R"/conf.d/*.conf "$R"/conf-enabled/*.conf "$R"/sites-enabled/* $(printf \'%s\\n\' "$O" | sed -n \'s/.*(\\(\\/[^():]*\\):[0-9]*)$/\\1/p\' | sort -u); do dump "$f"; done',
    '  sites "$R"',
    'fi',
    "echo '@@end'",
    '',
].join('\n')

// ---------------------------------------------------------------------------------------------
// Script output

interface RawServer {
    kind: WebServerKind
    binary: string
    ctl?: string
    version?: string
    build: Map<string, string>
    conf: string
    unit?: { name: string, active: string, enabled: string }
    running: boolean
    test?: { code: number, how: string, output: string[] }
    sudoError?: string
    dump?: string[]
    vhosts?: { code: number, output: string[] }
    files: Map<string, string[]>
    sitesRoot?: string
    available: string[]
    enabled: { path: string, target?: string }[]
    siteTools: boolean
    unreadable: string[]
}

function parseRaw (stdout: string): { uid: number, systemd: boolean, servers: RawServer[] } {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(WEB_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const out = { uid: -1, systemd: false, servers: [] as RawServer[] }
    let cur: RawServer | undefined
    /** Where the |-prefixed lines go */
    let sink: string[] | undefined
    for (const line of lines.slice(start + 1)) {
        if (line.startsWith('|')) {
            sink?.push(line.slice(1))
            continue
        }
        if (!line.startsWith('@@')) {
            continue
        }
        sink = undefined
        const sp = line.indexOf(' ')
        const tag = sp < 0 ? line.slice(2) : line.slice(2, sp)
        const rest = sp < 0 ? '' : line.slice(sp + 1)
        if (tag === 'end') {
            break
        }
        if (tag === 'uid') {
            out.uid = Number(rest)
            continue
        }
        if (tag === 'systemd') {
            out.systemd = rest === '1'
            continue
        }
        if (tag === 'server') {
            const [kind, ...bin] = rest.split(' ')
            cur = {
                kind: kind as WebServerKind, binary: bin.join(' '), build: new Map(), conf: '', running: false, files: new Map(),
                available: [], enabled: [], siteTools: false, unreadable: [],
            }
            out.servers.push(cur)
            continue
        }
        if (!cur) {
            continue
        }
        switch (tag) {
            case 'ctl': cur.ctl = rest; break
            case 'version': cur.version = rest.trim() || undefined; break
            case 'build': {
                const m = /^--([\w-]+)=(.*)$/.exec(rest)
                if (m) {
                    cur.build.set(m[1], m[2])
                }
                break
            }
            case 'conf': cur.conf = rest; break
            case 'unit': {
                const [name, active, enabled] = rest.split(' ')
                cur.unit = { name, active: active ?? '', enabled: enabled ?? '' }
                break
            }
            case 'running': cur.running = rest === '1'; break
            case 'sudoerr': cur.sudoError ??= rest.replace(/^sudo: /, '') || undefined; break
            case 'test': {
                const [code, how] = rest.split(' ')
                cur.test = { code: Number(code), how: how ?? '', output: [] }
                sink = cur.test.output
                break
            }
            case 'dump': cur.dump = []; sink = cur.dump; break
            case 'vhosts': cur.vhosts = { code: Number(rest), output: [] }; sink = cur.vhosts.output; break
            case 'sitetools': cur.siteTools = true; break
            case 'file': {
                const path = rest.replace(/ sudo$/, '')
                const content: string[] = []
                cur.files.set(path, content)
                sink = content
                break
            }
            case 'unreadable': cur.unreadable.push(rest); break
            case 'sites': cur.sitesRoot = rest; break
            case 'available': cur.available.push(rest); break
            case 'enabled': {
                const m = /^(.*?) -> (.*)$/.exec(rest)
                cur.enabled.push(m ? { path: m[1], target: m[2] } : { path: rest })
                break
            }
        }
    }
    return out
}

/** nginx -T: "# configuration file /etc/nginx/nginx.conf:" then that file, for every file it read */
export function splitNginxDump (lines: string[]): Map<string, string[]> {
    const files = new Map<string, string[]>()
    let cur: string[] | undefined
    for (const line of lines) {
        const m = /^# configuration file (.+):$/.exec(line)
        if (m) {
            cur = []
            files.set(m[1], cur)
            continue
        }
        cur?.push(line)
    }
    // nginx ends every file with an empty line of its own
    for (const content of files.values()) {
        if (content.length && content[content.length - 1] === '') {
            content.pop()
        }
    }
    return files
}

// ---------------------------------------------------------------------------------------------
// nginx config

export interface NginxDirective {
    name: string
    args: string[]
    line: number
    block?: NginxDirective[]
}

/** Tokens of nginx's config syntax: words and quoted strings, `;`, `{`, `}`; `#` comments to the end of the line */
export function parseNginxConfig (text: string): NginxDirective[] {
    const root: NginxDirective[] = []
    const stack: NginxDirective[][] = [root]
    let words: string[] = []
    let wordLine = 0
    let line = 1
    let i = 0
    const end = (block: boolean): void => {
        if (words.length) {
            const d: NginxDirective = { name: words[0], args: words.slice(1), line: wordLine }
            stack[stack.length - 1].push(d)
            if (block) {
                d.block = []
                stack.push(d.block)
            }
        } else if (block) {
            // "{" without a name: keep the nesting right
            const d: NginxDirective = { name: '', args: [], line, block: [] }
            stack[stack.length - 1].push(d)
            stack.push(d.block!)
        }
        words = []
    }
    while (i < text.length) {
        const c = text[i]
        if (c === '\n') {
            line++
            i++
        } else if (c === ' ' || c === '\t' || c === '\r') {
            i++
        } else if (c === '#') {
            while (i < text.length && text[i] !== '\n') {
                i++
            }
        } else if (c === ';') {
            end(false)
            i++
        } else if (c === '{') {
            end(true)
            i++
        } else if (c === '}') {
            end(false)
            if (stack.length > 1) {
                stack.pop()
            }
            i++
        } else {
            if (!words.length) {
                wordLine = line
            }
            let word = ''
            if (c === '"' || c === "'") {
                i++
                while (i < text.length && text[i] !== c) {
                    if (text[i] === '\\' && i + 1 < text.length) {
                        i++
                    }
                    if (text[i] === '\n') {
                        line++
                    }
                    word += text[i++]
                }
                i++
            } else {
                while (i < text.length && !/[\s;{}]/.test(text[i])) {
                    // ${var} is a variable, not a block
                    if (text[i] === '$' && text[i + 1] === '{') {
                        const close = text.indexOf('}', i)
                        if (close > 0) {
                            word += text.slice(i, close + 1)
                            i = close + 1
                            continue
                        }
                    }
                    word += text[i++]
                }
            }
            words.push(word)
        }
    }
    return root
}

/** `include` glob (relative to the config folder) → the matching files among those read, sorted like nginx does */
export function matchInclude (pattern: string, base: string, files: Iterable<string>): string[] {
    const full = pattern.startsWith('/') ? pattern : posixPath.join(base, pattern)
    if (!/[*?[]/.test(full)) {
        return [...files].includes(full) ? [full] : []
    }
    const re = new RegExp(`^${full.split('').map(ch => ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|\\\]]/g, '\\$&')).join('').replace(/\\?\[/g, '[')}$`)
    return [...files].filter(f => re.test(f)).sort()
}

const NGINX_MAX_DEPTH = 12

interface NginxWalk {
    files: Map<string, string[]>
    parsed: Map<string, NginxDirective[]>
    base: string
    prefix: string
    reached: Set<string>
}

function parsedFile (w: NginxWalk, file: string): NginxDirective[] {
    let p = w.parsed.get(file)
    if (!p) {
        p = parseNginxConfig((w.files.get(file) ?? []).join('\n'))
        w.parsed.set(file, p)
    }
    return p
}

/** The directives of a block with its includes put in place, each with the file it is in */
function expand (w: NginxWalk, dirs: NginxDirective[], file: string, depth = 0): { d: NginxDirective, file: string }[] {
    const out: { d: NginxDirective, file: string }[] = []
    for (const d of dirs) {
        if (d.name === 'include' && !d.block && d.args[0] && depth < NGINX_MAX_DEPTH) {
            for (const f of matchInclude(d.args[0], w.base, w.files.keys())) {
                w.reached.add(f)
                out.push(...expand(w, parsedFile(w, f), f, depth + 1))
            }
        } else {
            out.push({ d, file })
        }
    }
    return out
}

function logPath (w: NginxWalk, args: string[]): string | undefined {
    const p = args[0]
    if (!p || p === 'off' || p === 'stderr' || p.startsWith('syslog:') || p.startsWith('memory:') || p.includes('$')) {
        return undefined
    }
    return p.startsWith('/') ? p : posixPath.join(w.prefix, p)
}

interface Inherited {
    root?: string
    ssl?: string
    accessLogs: string[]
    errorLogs: string[]
}

function nginxSite (w: NginxWalk, server: NginxDirective, file: string, context: string, inherited: Inherited, loaded: boolean): WebSite {
    const site: WebSite = {
        server: 'nginx', file, line: server.line, listen: [], names: [], proxyPass: [], accessLogs: [], errorLogs: [], loaded, context,
    }
    const own = expand(w, server.block ?? [], file)
    for (const { d } of own) {
        switch (d.name) {
            case 'listen': site.listen.push(d.args.join(' ')); break
            case 'server_name': site.names.push(...d.args.filter(n => n !== '""' && n !== '')); break
            case 'root': site.root ??= d.args[0]; break
            case 'ssl_certificate': site.sslCertificate ??= d.args[0] && !d.args[0].includes('$') ? configPath(w.base, d.args[0]) : undefined; break
            case 'access_log': {
                const p = logPath(w, d.args)
                if (p && !site.accessLogs.includes(p)) {
                    site.accessLogs.push(p)
                }
                break
            }
            case 'error_log': {
                const p = logPath(w, d.args)
                if (p && !site.errorLogs.includes(p)) {
                    site.errorLogs.push(p)
                }
                break
            }
        }
    }
    let locationRoot: string | undefined
    // proxy_pass (and its relatives) anywhere below, in locations too
    const deep = (dirs: { d: NginxDirective, file: string }[], depth: number): void => {
        for (const { d, file: f } of dirs) {
            if (['proxy_pass', 'fastcgi_pass', 'uwsgi_pass', 'grpc_pass'].includes(d.name) && d.args[0]) {
                const target = d.name === 'proxy_pass' ? d.args[0] : `${d.name.replace(/_pass$/, '')} ${d.args[0]}`
                if (!site.proxyPass.includes(target)) {
                    site.proxyPass.push(target)
                }
            }
            if (d.name === 'root' && depth > 0 && d.args[0]) {
                locationRoot ??= d.args[0]
            }
            if (d.block && depth < NGINX_MAX_DEPTH) {
                deep(expand(w, d.block, f), depth + 1)
            }
        }
    }
    deep(own, 0)
    site.root ??= inherited.root ?? locationRoot
    site.sslCertificate ??= inherited.ssl
    if (!site.accessLogs.length) {
        site.accessLogs.push(...inherited.accessLogs)
    }
    if (!site.errorLogs.length) {
        site.errorLogs.push(...inherited.errorLogs)
    }
    if (!site.listen.length) {
        // nginx's default: *:80 as root, *:8000 otherwise; servers run as root
        site.listen.push(context === 'http' ? '80' : '')
    }
    site.listen = site.listen.filter(Boolean)
    return site
}

/** Server blocks under `dirs` (http / stream context), and the global settings they inherit */
function nginxServers (w: NginxWalk, dirs: NginxDirective[], file: string, loaded: boolean, context: string[], inherited: Inherited, globalLogs: string[]): WebSite[] {
    const out: WebSite[] = []
    const items = expand(w, dirs, file)
    const here: Inherited = { ...inherited, accessLogs: [...inherited.accessLogs], errorLogs: [...inherited.errorLogs] }
    let ownAccess = false
    let ownError = false
    for (const { d } of items) {
        if (d.block) {
            continue
        }
        if (d.name === 'root') {
            here.root = d.args[0]
        } else if (d.name === 'ssl_certificate' && d.args[0] && !d.args[0].includes('$')) {
            here.ssl = configPath(w.base, d.args[0])
        } else if (d.name === 'access_log' || d.name === 'error_log') {
            const p = logPath(w, d.args)
            const list = d.name === 'access_log' ? here.accessLogs : here.errorLogs
            if (d.name === 'access_log' ? !ownAccess : !ownError) {
                list.length = 0
            }
            if (d.name === 'access_log') {
                ownAccess = true
            } else {
                ownError = true
            }
            if (p) {
                list.push(p)
                if (!globalLogs.includes(p)) {
                    globalLogs.push(p)
                }
            }
        }
    }
    for (const { d, file: f } of items) {
        if (!d.block) {
            continue
        }
        const ctx = context[context.length - 1]
        if (d.name === 'server' && (ctx === 'http' || ctx === 'stream')) {
            out.push(nginxSite(w, d, f, ctx, here, loaded))
        } else if (['http', 'stream', 'events', 'mail'].includes(d.name) || context.length === 0) {
            out.push(...nginxServers(w, d.block, f, loaded, [...context, d.name], here, globalLogs))
        }
    }
    return out
}

// ---------------------------------------------------------------------------------------------
// Apache config

interface ApacheLine {
    name: string
    args: string[]
    line: number
    /** `<VirtualHost …>` / `</VirtualHost>` */
    open?: boolean
    close?: boolean
}

/** Splits like Apache does: quotes group words, a trailing backslash joins the next line, # starts a comment line */
export function apacheWords (s: string): string[] {
    const out: string[] = []
    const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(s))) {
        out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] ?? m[3])
    }
    return out
}

function apacheLines (content: string[]): ApacheLine[] {
    const out: ApacheLine[] = []
    for (let i = 0; i < content.length; i++) {
        const first = i + 1
        let text = content[i]
        while (/\\\s*$/.test(text) && i + 1 < content.length) {
            text = text.replace(/\\\s*$/, ' ') + content[++i]
        }
        const trimmed = text.trim()
        if (!trimmed || trimmed.startsWith('#')) {
            continue
        }
        const section = /^<(\/?)([A-Za-z]+)\s*([^>]*)>/.exec(trimmed)
        if (section) {
            out.push({ name: section[2].toLowerCase(), args: apacheWords(section[3]), line: first, open: !section[1], close: !!section[1] })
            continue
        }
        const words = apacheWords(trimmed)
        out.push({ name: words[0].toLowerCase(), args: words.slice(1), line: first })
    }
    return out
}

interface ApacheEnv {
    root: string
    vars: Map<string, string>
}

function apachePath (env: ApacheEnv, p: string | undefined): string | undefined {
    if (!p) {
        return undefined
    }
    const v = p.replace(/\$\{(\w+)\}/g, (all, name: string) => env.vars.get(name) ?? all)
    if (v.includes('${') || v.startsWith('|') || v.includes('$')) {
        return undefined
    }
    return v.startsWith('/') ? v : posixPath.join(env.root, v)
}

/** /etc/apache2/envvars: `export APACHE_LOG_DIR=/var/log/apache2$SUFFIX` */
export function parseEnvvars (content: string[]): Map<string, string> {
    const vars = new Map<string, string>()
    for (const line of content) {
        const m = /^\s*export\s+(APACHE_\w+)=(.*)$/.exec(line)
        if (m && !vars.has(m[1])) {
            vars.set(m[1], m[2].replace(/\$SUFFIX|\$\{SUFFIX\}/g, '').replace(/^(["'])(.*)\1$/, '$2').trim())
        }
    }
    return vars
}

/** One site per VirtualHost; `main` collects what is outside (Listen, DocumentRoot, logs, ServerName) */
function apacheSites (env: ApacheEnv, file: string, content: string[], main: { listen: string[], root?: string, names: string[], errorLogs: string[], accessLogs: string[], line?: number }): WebSite[] {
    const out: WebSite[] = []
    let vhost: WebSite | undefined
    /** Inside <IfModule> / <IfDefine>…: maybe not in effect (Debian's Listen 443 waits for mod_ssl) */
    let conditional = 0
    for (const l of apacheLines(content)) {
        if (l.name === 'virtualhost' && l.open) {
            vhost = {
                server: 'apache', file, line: l.line, listen: [...l.args], names: [], proxyPass: [], accessLogs: [], errorLogs: [], loaded: false,
            }
            continue
        }
        if (l.name === 'virtualhost' && l.close) {
            if (vhost) {
                out.push(vhost)
            }
            vhost = undefined
            continue
        }
        if (l.open || l.close) {
            if (l.name.startsWith('if')) {
                conditional = Math.max(0, conditional + (l.open ? 1 : -1))
            }
            continue
        }
        const a = l.args
        if (!vhost) {
            switch (l.name) {
                case 'listen': if (a[0] && !conditional && !main.listen.includes(a.join(' '))) {
                    main.listen.push(a.join(' '))
                    main.line ??= l.line
                } break
                case 'documentroot': main.root ??= a[0]; break
                case 'servername': if (a[0] && !main.names.includes(a[0])) {
                    main.names.push(a[0])
                } break
                case 'errorlog': {
                    const p = apachePath(env, a[0])
                    if (p && !main.errorLogs.includes(p)) {
                        main.errorLogs.push(p)
                    }
                    break
                }
                case 'customlog': case 'transferlog': {
                    const p = apachePath(env, a[0])
                    if (p && !main.accessLogs.includes(p)) {
                        main.accessLogs.push(p)
                    }
                    break
                }
            }
            continue
        }
        switch (l.name) {
            case 'servername': if (a[0]) {
                vhost.names.unshift(a[0])
            } break
            case 'serveralias': vhost.names.push(...a); break
            case 'documentroot': vhost.root ??= a[0]; break
            case 'sslcertificatefile': vhost.sslCertificate ??= configPath(env.root, a[0] ?? ''); break
            case 'errorlog': {
                const p = apachePath(env, a[0])
                if (p && !vhost.errorLogs.includes(p)) {
                    vhost.errorLogs.push(p)
                }
                break
            }
            case 'customlog': case 'transferlog': {
                const p = apachePath(env, a[0])
                if (p && !vhost.accessLogs.includes(p)) {
                    vhost.accessLogs.push(p)
                }
                break
            }
            case 'proxypass': case 'proxypassmatch': {
                // "ProxyPass /api http://…" at the top of the vhost, "ProxyPass http://…" inside <Location>
                const [from, to] = a.length >= 2 && !/^!$/.test(a[1]) ? [a[0], a[1]] : [undefined, a[0]]
                if (to && to !== '!') {
                    const v = from ? `${from} → ${to}` : to
                    if (!vhost.proxyPass.includes(v)) {
                        vhost.proxyPass.push(v)
                    }
                }
                break
            }
        }
    }
    return out
}

/** `apachectl -S`: the file:line of every loaded VirtualHost, ServerRoot, the main DocumentRoot / ErrorLog */
export function parseApacheS (lines: string[]): { vhosts: Set<string>, serverRoot?: string, documentRoot?: string, errorLog?: string } {
    const out: { vhosts: Set<string>, serverRoot?: string, documentRoot?: string, errorLog?: string } = { vhosts: new Set() }
    for (const line of lines) {
        const v = /\((\/[^():]+):(\d+)\)\s*$/.exec(line)
        if (v) {
            out.vhosts.add(`${v[1]}:${v[2]}`)
            continue
        }
        const kv = /^(ServerRoot|Main DocumentRoot|Main ErrorLog): "(.*)"$/.exec(line.trim())
        if (kv) {
            if (kv[1] === 'ServerRoot') {
                out.serverRoot = kv[2]
            } else if (kv[1] === 'Main DocumentRoot') {
                out.documentRoot = kv[2]
            } else {
                out.errorLog = kv[2]
            }
        }
    }
    return out
}

// ---------------------------------------------------------------------------------------------
// Report

function debianSites (raw: RawServer): DebianSite[] {
    if (!raw.sitesRoot) {
        return []
    }
    const enabledDir = `${raw.sitesRoot}/sites-enabled`
    return raw.available.map(path => {
        const name = posixPath.basename(path)
        const link = raw.enabled.find(e => {
            if (e.target === undefined) {
                return posixPath.basename(e.path) === name
            }
            const target = e.target.startsWith('/') ? e.target : posixPath.join(enabledDir, e.target)
            return posixPath.normalize(target) === path
        })
        return { name, path, enabled: !!link, link: link?.path, linkKind: link ? (link.target === undefined ? 'file' as const : 'symlink' as const) : undefined }
    }).sort((a, b) => a.name.localeCompare(b.name))
}

/** The Debian site a file belongs to: sites-available/<name>, or a sites-enabled entry pointing at it */
function siteOf (available: DebianSite[], file: string): string | undefined {
    return available.find(s => s.path === file || s.link === file)?.name
}

function testState (raw: RawServer): ConfigTestState {
    if (!raw.test) {
        return 'unknown'
    }
    if (raw.test.code === 0) {
        return 'ok'
    }
    // The account itself (no sudo): failing on files only root may open says nothing about the config
    if (raw.test.how === 'plain' && /Permission denied|could not open error log|must be root|Operation not permitted/i.test(raw.test.output.join('\n'))) {
        return 'unknown'
    }
    return 'failed'
}

function layoutOf (raw: RawServer, root: string): WebServer['layout'] {
    if (raw.sitesRoot || root === '/etc/apache2') {
        return 'debian'
    }
    return root === '/etc/httpd' ? 'rhel' : 'other'
}

function nginxServer (raw: RawServer): WebServer {
    const conf = raw.conf || '/etc/nginx/nginx.conf'
    const base = posixPath.dirname(conf)
    const available = debianSites(raw)
    const dumped = raw.dump ? splitNginxDump(raw.dump) : undefined
    const files = new Map<string, string[]>([...raw.files, ...(dumped ?? [])])
    const w: NginxWalk = { files, parsed: new Map(), base, prefix: raw.build.get('prefix') ?? base, reached: new Set([conf]) }
    const defaults: Inherited = { accessLogs: [], errorLogs: [] }
    const globalLogs: string[] = []
    // the built-in log files, used when the config names none
    const builtError = logPath(w, [raw.build.get('error-log-path') ?? ''])
    const builtAccess = logPath(w, [raw.build.get('http-log-path') ?? ''])
    const sites = files.has(conf) ? nginxServers(w, parsedFile(w, conf), conf, true, [], defaults, globalLogs) : []
    // Debian sites that are not enabled: read on their own, as if included in http
    for (const s of available) {
        if (s.enabled || !files.has(s.path)) {
            continue
        }
        sites.push(...nginxServers(w, parsedFile(w, s.path), s.path, false, ['http'], defaults, []))
    }
    for (const s of sites) {
        s.site = siteOf(available, s.file)
    }
    if (!globalLogs.some(l => /error/.test(l)) && builtError) {
        globalLogs.unshift(builtError)
    }
    if (builtAccess && !sites.some(s => s.accessLogs.length) && !globalLogs.includes(builtAccess)) {
        globalLogs.push(builtAccess)
    }
    return {
        kind: 'nginx',
        version: raw.version,
        binary: raw.binary,
        layout: layoutOf(raw, base),
        configRoot: base,
        mainConfig: conf,
        ...common(raw),
        source: dumped ? 'dump' : 'files',
        sites,
        available,
        siteTools: false,
        logs: collectLogs(globalLogs, sites),
    }
}

function apacheServer (raw: RawServer): WebServer {
    const s = raw.vhosts && raw.vhosts.code === 0 ? parseApacheS(raw.vhosts.output) : undefined
    const root = s?.serverRoot ?? (raw.conf || '/etc/httpd')
    const available = debianSites(raw)
    const env: ApacheEnv = { root, vars: parseEnvvars(raw.files.get(`${root}/envvars`) ?? []) }
    if (!env.vars.has('APACHE_LOG_DIR') && root === '/etc/apache2') {
        env.vars.set('APACHE_LOG_DIR', '/var/log/apache2')
    }
    const main = { listen: [] as string[], names: [] as string[], errorLogs: [] as string[], accessLogs: [] as string[], root: undefined as string | undefined, line: undefined as number | undefined }
    const sites: WebSite[] = []
    const mainConfig = [`${root}/apache2.conf`, `${root}/conf/httpd.conf`].find(f => raw.files.has(f)) ?? `${root}/conf/httpd.conf`
    let mainLine: number | undefined
    for (const [file, content] of raw.files) {
        if (file.endsWith('/envvars')) {
            continue
        }
        const availableFile = available.some(a => a.path === file)
        const before = main.line
        const found = apacheSites(env, file, content, availableFile ? { listen: [], names: [], errorLogs: [], accessLogs: [] } : main)
        if (file === mainConfig && main.line !== before) {
            mainLine = main.line
        }
        for (const site of found) {
            const enabledSite = available.find(a => a.path === file || a.link === file)
            // A sites-available file stands for itself only when it is not enabled (its sites-enabled entry is the loaded one)
            if (availableFile && enabledSite?.enabled && raw.files.has(enabledSite.link ?? '')) {
                continue
            }
            site.loaded = s ? s.vhosts.has(`${file}:${site.line}`) : availableFile ? false : true
            site.site = enabledSite?.name
            sites.push(site)
        }
    }
    const globalError = s?.errorLog ?? main.errorLogs[0]
    // A VirtualHost without its own logs writes to the main server's
    for (const site of sites) {
        if (!site.errorLogs.length && globalError) {
            site.errorLogs.push(globalError)
        }
        if (!site.accessLogs.length) {
            site.accessLogs.push(...main.accessLogs)
        }
    }
    // The main server answers on the Listen ports no loaded VirtualHost takes
    const vhostPorts = new Set(sites.filter(x => x.loaded).flatMap(x => x.listen.map(portOf)))
    if (main.listen.some(l => !vhostPorts.has(portOf(l)))) {
        sites.unshift({
            server: 'apache', file: mainConfig, line: mainLine ?? 1, listen: main.listen.filter(l => !vhostPorts.has(portOf(l))), names: main.names, root: s?.documentRoot ?? main.root,
            proxyPass: [], accessLogs: [...main.accessLogs], errorLogs: globalError ? [globalError] : [], loaded: true, main: true,
        })
    }
    return {
        kind: 'apache',
        version: raw.version,
        binary: raw.binary,
        ctl: raw.ctl,
        layout: layoutOf(raw, root),
        configRoot: root,
        mainConfig,
        ...common(raw),
        source: s ? 'dump' : 'files',
        sites: sites.sort((a, b) => Number(b.loaded) - Number(a.loaded)),
        available,
        siteTools: raw.siteTools,
        logs: collectLogs([...(globalError ? [globalError] : []), ...main.accessLogs], sites),
    }
}

/** "*:443", "443 https", "[::]:8080" → "443" */
function portOf (listen: string): string {
    const first = listen.trim().split(/\s+/)[0] ?? ''
    const m = /:(\d+)$/.exec(first) ?? /^(\d+)$/.exec(first)
    return m ? m[1] : first
}

function common (raw: RawServer): Pick<WebServer, 'unit' | 'state' | 'enabled' | 'running' | 'test' | 'testOutput' | 'viaSudo' | 'sudoError' | 'unreadable'> {
    return {
        unit: raw.unit?.name,
        state: raw.unit?.active || (raw.running ? 'running' : 'stopped'),
        enabled: raw.unit?.enabled || undefined,
        running: raw.running,
        test: testState(raw),
        testOutput: (raw.test?.output ?? []).join('\n').trim(),
        viaSudo: raw.test?.how === 'sudo',
        sudoError: raw.sudoError,
        unreadable: raw.unreadable,
    }
}

function collectLogs (global: string[], sites: WebSite[]): string[] {
    const out: string[] = []
    for (const p of [...global, ...sites.filter(s => s.loaded).flatMap(s => [...s.errorLogs, ...s.accessLogs])]) {
        if (!out.includes(p)) {
            out.push(p)
        }
    }
    return out
}

export function parseWebServers (stdout: string): WebServerReport {
    const raw = parseRaw(stdout)
    return {
        uid: raw.uid,
        systemd: raw.systemd,
        servers: raw.servers.map(s => s.kind === 'nginx' ? nginxServer(s) : apacheServer(s)),
    }
}

// ---------------------------------------------------------------------------------------------
// Actions

export interface ActionStep {
    /** test, reload, enable, disable */
    name: string
    /** argv, run as root (sudo -n for other accounts) */
    argv: string[]
}

export interface StepResult {
    name: string
    code: number
    output: string
}

/** The config test of a server */
export function testStep (s: WebServer): ActionStep {
    if (s.kind === 'nginx') {
        return { name: 'test', argv: [s.binary, '-t'] }
    }
    return { name: 'test', argv: s.ctl ? [s.ctl, 'configtest'] : [s.binary, '-t'] }
}

/** Reload without dropping connections: systemd's when it runs the server, the server's own signal otherwise */
export function reloadStep (s: WebServer): ActionStep {
    if (s.unit && s.state === 'active') {
        return { name: 'reload', argv: ['systemctl', 'reload', s.unit] }
    }
    if (s.kind === 'nginx') {
        return { name: 'reload', argv: [s.binary, '-s', 'reload'] }
    }
    // RHEL's apachectl hands graceful to systemctl; Debian's apache2ctl signals the server itself without systemd
    if (s.layout === 'debian' && s.ctl) {
        return { name: 'reload', argv: [s.ctl, 'graceful'] }
    }
    return { name: 'reload', argv: [s.binary, '-k', 'graceful'] }
}

const SITE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/

/** Enabling / disabling a Debian site: the sites-enabled link for nginx, a2ensite / a2dissite for Apache */
export function siteStep (s: WebServer, site: DebianSite, enable: boolean): ActionStep {
    if (!SITE_NAME.test(site.name)) {
        throw new Error(`not a site name: ${site.name}`)
    }
    if (s.kind === 'apache' && s.siteTools) {
        const name = site.name.replace(/\.conf$/, '')
        return { name: enable ? 'enable' : 'disable', argv: [enable ? 'a2ensite' : 'a2dissite', '-q', name] }
    }
    const link = `${s.configRoot}/sites-enabled/${site.name}`
    if (enable) {
        return { name: 'enable', argv: ['ln', '-s', site.path, link] }
    }
    if (site.linkKind !== 'symlink' || !site.link) {
        throw new Error(`${site.name} is not a link in sites-enabled`)
    }
    return { name: 'disable', argv: ['rm', site.link] }
}

/**
 * Runs the steps as root one after the other (sent on stdin of `sh -s`), stopping at the first
 * that fails: so a reload never follows a failed test.
 */
export function actionScript (steps: ActionStep[]): string {
    return [
        ...COMMON,
        `echo '${WEB_ACTION_MARKER}'`,
        ...steps.flatMap(st => [
            `echo '@@step ${st.name}'`,
            `O=$(asroot ${st.argv.map(shellQuote).join(' ')} 2>&1); E=$?`,
            'printf \'%s\\n\' "$O" | pre',
            'echo "@@exit $E"',
            '[ "$E" = 0 ] || exit 0',
        ]),
        "echo '@@end'",
        '',
    ].join('\n')
}

export function parseActionOutput (stdout: string): StepResult[] {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(WEB_ACTION_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const out: StepResult[] = []
    let cur: { name: string, output: string[] } | undefined
    for (const line of lines.slice(start + 1)) {
        if (line.startsWith('|')) {
            cur?.output.push(line.slice(1))
        } else if (line.startsWith('@@step ')) {
            cur = { name: line.slice(7), output: [] }
        } else if (line.startsWith('@@exit ') && cur) {
            out.push({ name: cur.name, code: Number(line.slice(7)), output: cur.output.join('\n').trim() })
            cur = undefined
        }
    }
    return out
}

/** Typed into an SSH terminal when sudo needs a password: each step through sudo, stopping at the first failure */
export function terminalCommand (steps: ActionStep[]): string {
    return steps.map(st => `sudo ${st.argv.map(a => SAFE_WORD.test(a) ? a : shellQuote(a)).join(' ')}`).join(' && ')
}

const SAFE_WORD = /^[A-Za-z0-9_./:=@+-]+$/

/** "Can this account read the log, and how": sent on stdin of `sh -s` */
export function logAccessScript (path: string): string {
    const p = shellQuote(path)
    return [
        ...COMMON,
        `echo '${WEB_ACTION_MARKER}'`,
        `if [ -r ${p} ]; then echo '@@log read'`,
        `elif [ ! -e ${p} ] && gone ${p}; then echo '@@log missing'`,
        // tail -n 0 does not even open the file: read a byte, keep only what sudo or tail say
        `elif [ -n "$S" ] && E=$(sudo -n tail -c 1 -- ${p} 2>&1 >/dev/null); then echo '@@log sudo'`,
        `elif [ -n "$S" ]; then case "$E" in *"No such file"*) echo '@@log missing';; *) echo "@@log denied $(printf '%s' "$E" | head -n 1)";; esac`,
        `elif [ -e ${p} ]; then echo '@@log denied'`,
        "else echo '@@log missing'",
        'fi',
        '',
    ].join('\n')
}

export interface LogAccess {
    how: 'read' | 'sudo' | 'missing' | 'denied'
    /** Why it may not be read (sudo's message) */
    message?: string
}

export function parseLogAccess (stdout: string): LogAccess {
    const m = /^@@log (\w+) ?(.*)$/m.exec(stdout.replace(/\r/g, ''))
    if (!m) {
        throw new Error('unexpected output from the server')
    }
    if (m[1] === 'denied') {
        return { how: 'denied', message: m[2].replace(/^sudo: /, '') || undefined }
    }
    return { how: m[1] as 'read' | 'sudo' | 'missing' }
}

/** Follows a log (on a PTY, so Ctrl+C ends it): as the account, or through sudo -n */
export function followLogScript (path: string, viaSudo: boolean, lines = 200): string {
    const n = Math.max(0, Math.floor(lines))
    const p = shellQuote(path)
    return `${viaSudo ? 'exec sudo -n ' : 'exec '}tail -n ${n} -F -- ${p}`
}

/** "app.example.test www.app…" or the file name for a site without a name */
export function siteLabel (s: WebSite): string {
    const name = s.names.find(n => n !== '_' && n !== '""')
    if (name) {
        return name
    }
    return s.site ?? posixPath.basename(s.file)
}
