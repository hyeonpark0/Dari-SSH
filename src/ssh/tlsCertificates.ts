/**
 * The TLS certificates a server uses and how long until they expire. Read-only, nothing is installed:
 *   - ports: every listening TCP port (read like "Listening Ports…") gets a TLS handshake through a
 *     direct-tcpip channel of the SSH connection, and the certificate it sends is parsed here in
 *     Node (`X509Certificate`), so the server needs no tool at all. When the server does not allow
 *     TCP forwarding, the server's own `openssl s_client` is used instead, if it has one. Names
 *     from the web server configs and the certificates themselves are sent as SNI to find the
 *     certificates of other virtual hosts on the same port.
 *   - files: /etc/letsencrypt/live/<name>/cert.pem and the files named by `ssl_certificate`
 *     (nginx) and `SSLCertificateFile` (Apache). Only their text is read (`cat`); the Let's Encrypt
 *     folders are root's, so passwordless `sudo -n` is tried when the account cannot read them.
 * The CA store (/etc/ssl/certs) is not looked at. No `vscode` import (unit tested).
 */
import { X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import { forwardTarget, ListeningPort, parsePorts, PORTS_SCRIPT } from './listeningPorts'

export const CERTS_MARKER = '@@dari-certs 1'
export const CERTS_READ_MARKER = '@@dari-certs-read 1'
export const CERTS_OPENSSL_MARKER = '@@dari-certs-openssl 1'

/** Days before the end of validity from which a certificate is shown as a warning */
export const WARN_DAYS = 30

const DAY = 86400 * 1000

/** Sent on stdin of `sh -s`: the Let's Encrypt names, the web server config lines, then the listening ports */
export const DISCOVERY_SCRIPT = [
    'export LC_ALL=C',
    `echo '${CERTS_MARKER}'`,
    'U=$(id -u); echo "@@uid $U"; echo "@@now $(date +%s)"',
    'echo "@@hostname $(hostname -f 2>/dev/null || hostname 2>/dev/null || cat /etc/hostname 2>/dev/null)"',
    'echo "@@openssl $(openssl version 2>/dev/null | head -n 1)"',
    'SUDO=; [ "$U" != 0 ] && command -v sudo >/dev/null 2>&1 && SUDO=1',
    'L=/etc/letsencrypt/live',
    'if [ -d $L ]; then',
    "  echo '@@letsencrypt'",
    '  if [ -r $L ] && [ -x $L ]; then ls -1 $L 2>/dev/null',
    "  elif [ -n \"$SUDO\" ] && E=$(sudo -n ls -1 $L 2>&1); then echo '@@via sudo'; printf '%s\\n' \"$E\"",
    "  else echo '@@denied'; [ -n \"$SUDO\" ] && echo \"@@sudoerr $(printf '%s' \"$E\" | head -n 1)\"",
    '  fi',
    'fi',
    "echo '@@config'",
    "grep -rsiE '^[[:space:]]*(ssl_certificate|server_name|SSLCertificateFile|ServerName|ServerAlias)[[:space:]]' /etc/nginx /etc/apache2 /etc/httpd 2>/dev/null | head -n 5000",
    "echo '@@end'",
    PORTS_SCRIPT,
].join('\n')

export interface Discovery {
    uid: number
    /** Epoch ms, the server's clock */
    now: number
    hostname?: string
    /** "OpenSSL 3.0.13 30 Jan 2024", when the server has openssl */
    openssl?: string
    letsencrypt?: { names: string[], viaSudo: boolean, denied: boolean, sudoError?: string }
    /** Certificate files named in the web server configs */
    configFiles: string[]
    /** server_name / ServerName / ServerAlias of the web server configs */
    serverNames: string[]
    ports: ListeningPort[]
}

/** nginx: relative paths are below the prefix (/etc/nginx); Apache: below ServerRoot (/etc/apache2, /etc/httpd) */
export function configPath (root: string, value: string): string | undefined {
    const v = value.trim().replace(/;.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2')
    if (!v || v.includes('$') || v.startsWith('data:') || v.startsWith('engine:') || /^(pkcs11|store):/.test(v)) {
        return undefined
    }
    return v.startsWith('/') ? v : `${root}/${v.replace(/^\.\//, '')}`
}

/** A name worth sending as SNI: a host name, not a wildcard, regex, IP or catch-all */
export function isSniName (name: string): boolean {
    return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(name) && !isIP(name) && name.toLowerCase() !== 'localhost.localdomain'
}

export function parseDiscovery (stdout: string): Discovery {
    const text = stdout.replace(/\r/g, '')
    const lines = text.split('\n')
    const start = lines.indexOf(CERTS_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const d: Discovery = { uid: -1, now: Date.now(), configFiles: [], serverNames: [], ports: [] }
    let section = ''
    for (const line of lines.slice(start + 1)) {
        if (line === '@@end') {
            break
        }
        const tag = /^@@(\w+)(?: (.*))?$/.exec(line)
        if (tag && ['uid', 'now', 'hostname', 'openssl', 'letsencrypt', 'via', 'denied', 'sudoerr', 'config'].includes(tag[1])) {
            const value = (tag[2] ?? '').trim()
            switch (tag[1]) {
                case 'uid': d.uid = Number(value); break
                case 'now': if (/^\d+$/.test(value)) {
                    d.now = Number(value) * 1000
                } break
                case 'hostname': d.hostname = value || undefined; break
                case 'openssl': d.openssl = value || undefined; break
                case 'letsencrypt': d.letsencrypt = { names: [], viaSudo: false, denied: false }; break
                case 'via': if (d.letsencrypt) {
                    d.letsencrypt.viaSudo = true
                } break
                case 'denied': if (d.letsencrypt) {
                    d.letsencrypt.denied = true
                } break
                case 'sudoerr': if (d.letsencrypt) {
                    d.letsencrypt.sudoError = value.replace(/^sudo: /, '') || undefined
                } break
            }
            section = tag[1]
            continue
        }
        if (section === 'letsencrypt' || section === 'via') {
            const name = line.trim()
            if (name && name !== 'README' && !name.includes('/') && d.letsencrypt && !d.letsencrypt.denied) {
                d.letsencrypt.names.push(name)
            }
        } else if (section === 'config') {
            const m = /^(\/etc\/(?:nginx|apache2|httpd))(\/[^:]*)?:\s*(\S+)\s+(.*)$/.exec(line)
            if (!m) {
                continue
            }
            const [, root, , key, rest] = m
            const k = key.toLowerCase()
            if (k === 'ssl_certificate' || k === 'sslcertificatefile') {
                const p = configPath(root, rest)
                if (p && !d.configFiles.includes(p)) {
                    d.configFiles.push(p)
                }
            } else {
                for (const word of rest.replace(/[;#].*$/, '').split(/\s+/)) {
                    const n = word.replace(/^(["'])(.*)\1$/, '$2').replace(/:\d+$/, '').replace(/\.$/, '').toLowerCase()
                    if (isSniName(n) && !d.serverNames.includes(n)) {
                        d.serverNames.push(n)
                    }
                }
            }
        }
    }
    if (text.includes('@@dari-ports')) {
        d.ports = parsePorts(text).ports
    }
    return d
}

function shellQuote (s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`
}

/** Reads certificate files (sent on stdin of `sh -s`); a file the account cannot read is tried with `sudo -n cat` */
export function buildReadScript (paths: string[]): string {
    return [
        'export LC_ALL=C',
        `echo '${CERTS_READ_MARKER}'`,
        'U=$(id -u); SUDO=; [ "$U" != 0 ] && command -v sudo >/dev/null 2>&1 && SUDO=1',
        'r() {',
        '  if [ -r "$1" ] && [ -f "$1" ]; then echo "@@file - $1"; head -c 1048576 "$1"; echo',
        '  elif [ -n "$SUDO" ] && C=$(sudo -n cat "$1" 2>&1); then echo "@@file sudo $1"; printf \'%s\\n\' "$C" | head -c 1048576; echo',
        '  elif [ -n "$SUDO" ]; then case "$C" in *"No such file"*) echo "@@missing $1";; *) echo "@@denied $1"; echo "@@sudoerr $(printf \'%s\' "$C" | head -n 1)";; esac',
        '  elif [ -e "$1" ]; then echo "@@denied $1"',
        '  else echo "@@missing $1"',
        '  fi',
        '}',
        ...paths.map(p => `r ${shellQuote(p)}`),
        "echo '@@end'",
        '',
    ].join('\n')
}

export interface FileRead {
    path: string
    /** The first certificate of the file (PEM) */
    pem?: string
    viaSudo: boolean
}

export interface FilesResult {
    read: FileRead[]
    denied: string[]
    missing: string[]
    sudoError?: string
}

const PEM_RE = /-----BEGIN (?:TRUSTED |X509 )?CERTIFICATE-----[\s\S]*?-----END (?:TRUSTED |X509 )?CERTIFICATE-----/

export function parseReadOutput (stdout: string): FilesResult {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(CERTS_READ_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const res: FilesResult = { read: [], denied: [], missing: [] }
    let current: { path: string, viaSudo: boolean, body: string[] } | undefined
    const flush = (): void => {
        if (current) {
            const pem = PEM_RE.exec(current.body.join('\n'))?.[0]
            res.read.push({ path: current.path, viaSudo: current.viaSudo, pem: pem?.replace(/TRUSTED |X509 /g, '') })
            current = undefined
        }
    }
    for (const line of lines.slice(start + 1)) {
        const m = /^@@(file|missing|denied|sudoerr|end)(?: (.*))?$/.exec(line)
        if (!m) {
            current?.body.push(line)
            continue
        }
        flush()
        const value = m[2] ?? ''
        if (m[1] === 'end') {
            break
        } else if (m[1] === 'file') {
            const sp = value.indexOf(' ')
            current = { path: value.slice(sp + 1), viaSudo: value.slice(0, sp) === 'sudo', body: [] }
        } else if (m[1] === 'missing') {
            res.missing.push(value)
        } else if (m[1] === 'denied') {
            res.denied.push(value)
        } else if (m[1] === 'sudoerr' && value) {
            res.sudoError = value.replace(/^sudo: /, '')
        }
    }
    flush()
    return res
}

export interface ProbeRequest {
    /** Address on the server to connect to (127.0.0.1, ::1, localhost…) */
    host: string
    port: number
    /** SNI */
    serverName?: string
}

export interface ProbeResult {
    req: ProbeRequest
    pem?: string
    error?: string
    /** The server refused the direct-tcpip channel (AllowTcpForwarding no) */
    prohibited?: boolean
}

/** `openssl s_client` on the server for each request (when TCP forwarding is not allowed) */
export function buildOpensslScript (reqs: ProbeRequest[], timeoutSeconds = 5): string {
    return [
        'export LC_ALL=C',
        `echo '${CERTS_OPENSSL_MARKER}'`,
        `T=; command -v timeout >/dev/null 2>&1 && T="timeout ${timeoutSeconds}"`,
        'p() {',
        '  echo "@@probe $2 $1 $3"',
        '  if [ -n "$3" ]; then $T openssl s_client -connect "$1:$2" -servername "$3" </dev/null 2>/dev/null',
        '  else $T openssl s_client -connect "$1:$2" </dev/null 2>/dev/null',
        "  fi | sed -n '/-BEGIN CERTIFICATE-/,/-END CERTIFICATE-/p'",
        '}',
        ...reqs.map(r => `p ${shellQuote(r.host.includes(':') ? `[${r.host}]` : r.host)} ${r.port} ${shellQuote(r.serverName ?? '')}`),
        "echo '@@end'",
        '',
    ].join('\n')
}

export function parseOpensslOutput (stdout: string, reqs: ProbeRequest[]): ProbeResult[] {
    const lines = stdout.replace(/\r/g, '').split('\n')
    const start = lines.indexOf(CERTS_OPENSSL_MARKER)
    if (start < 0) {
        throw new Error('unexpected output from the server')
    }
    const bodies: string[][] = []
    for (const line of lines.slice(start + 1)) {
        if (line === '@@end') {
            break
        }
        if (line.startsWith('@@probe ')) {
            bodies.push([])
        } else {
            bodies[bodies.length - 1]?.push(line)
        }
    }
    return reqs.map((req, i) => {
        const pem = PEM_RE.exec((bodies[i] ?? []).join('\n'))?.[0]
        return pem ? { req, pem } : { req, error: 'no TLS' }
    })
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping the order of the results */
async function mapLimit<T, R> (items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length)
    let next = 0
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const i = next++
            out[i] = await fn(items[i])
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return out
}

/**
 * A TLS handshake over `socket` (any stream to the port, e.g. an SSH direct-tcpip channel); resolves
 * with the server's certificate. Only the certificate is read, so any protocol version and cipher
 * is accepted and the certificate is not checked against a CA.
 */
export function fetchCertificate (socket: Duplex, serverName: string | undefined, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        let done = false
        const options: tls.ConnectionOptions = {
            socket,
            servername: serverName && !isIP(serverName) ? serverName : undefined,
            rejectUnauthorized: false,
            minVersion: 'TLSv1',
        }
        let s: tls.TLSSocket
        try {
            // OpenSSL (Node): also old ciphers and small keys. VS Code's BoringSSL knows no
            // @SECLEVEL (INVALID_COMMAND) and accepts those without it
            s = tls.connect({ ...options, ciphers: 'DEFAULT:@SECLEVEL=0' })
        } catch {
            s = tls.connect(options)
        }
        const finish = (err?: Error, pem?: string): void => {
            if (done) {
                return
            }
            done = true
            clearTimeout(timer)
            s.destroy()
            socket.destroy()
            if (err) {
                reject(err)
            } else {
                resolve(pem!)
            }
        }
        const timer = setTimeout(() => finish(new Error('no TLS answer')), timeoutMs)
        s.once('secureConnect', () => {
            const raw = s.getPeerCertificate(false)?.raw
            if (!raw?.length) {
                finish(new Error('no certificate'))
                return
            }
            finish(undefined, new X509Certificate(raw).toString())
        })
        s.once('error', e => finish(e))
        s.once('close', () => finish(new Error('closed')))
    })
}

export type CertStatus = 'ok' | 'warning' | 'expired'

export type CertLocation =
    | { kind: 'port', port: number, serverName?: string }
    | { kind: 'file', path: string, viaSudo: boolean }

export interface TlsCertificate {
    /** SHA-256 fingerprint, "AB:CD:…" */
    fingerprint: string
    /** The subject's CN, else the first DNS name, else the whole subject */
    name: string
    subject: string
    commonName?: string
    /** DNS names and IP addresses (subjectAltName) */
    altNames: string[]
    issuer: string
    /** The issuer's CN, else O */
    issuerName: string
    /** Epoch ms */
    notBefore: number
    notAfter: number
    /** Whole days until notAfter (negative once expired) */
    daysLeft: number
    status: CertStatus
    selfSigned: boolean
    serialNumber: string
    /** "RSA 2048", "EC prime256v1" */
    key?: string
    locations: CertLocation[]
    pem: string
}

function field (dn: string, key: string): string | undefined {
    return new RegExp(`^${key}=(.*)$`, 'm').exec(dn)?.[1]
}

function parseDate (s: string): number {
    const t = Date.parse(s)
    return Number.isNaN(t) ? 0 : t
}

/** Parses a certificate (PEM) into what the list shows, `now` decides days left and the status */
export function describeCertificate (pem: string, now: number): Omit<TlsCertificate, 'locations'> {
    const x = new X509Certificate(pem)
    const subject = x.subject
    const commonName = field(subject, 'CN')
    const altNames = (x.subjectAltName ?? '').split(/,\s*/).map(s => s.trim()).filter(Boolean)
        .map(s => s.replace(/^DNS:/, '').replace(/^IP Address:/, ''))
    const issuer = x.issuer
    let selfSigned: boolean
    try {
        selfSigned = x.checkIssued(x) && x.verify(x.publicKey)
    } catch {
        selfSigned = false
    }
    const notAfter = parseDate(x.validTo)
    const daysLeft = Math.floor((notAfter - now) / DAY)
    let key: string | undefined
    try {
        const k = x.publicKey
        const det = k.asymmetricKeyDetails
        key = [k.asymmetricKeyType?.toUpperCase(), det?.modulusLength ?? det?.namedCurve].filter(Boolean).join(' ') || undefined
    } catch {
        key = undefined
    }
    return {
        fingerprint: x.fingerprint256,
        name: commonName ?? altNames[0] ?? (subject.replace(/\n/g, ', ') || '?'),
        subject: subject.replace(/\n/g, ', '),
        commonName,
        altNames,
        issuer: issuer.replace(/\n/g, ', '),
        issuerName: field(issuer, 'CN') ?? field(issuer, 'O') ?? (issuer.replace(/\n/g, ', ') || '?'),
        notBefore: parseDate(x.validFrom),
        notAfter,
        daysLeft,
        status: notAfter <= now ? 'expired' : daysLeft < WARN_DAYS ? 'warning' : 'ok',
        selfSigned,
        serialNumber: x.serialNumber,
        key,
        pem: x.toString(),
    }
}

/** What a server has to offer to this reader: run a script, open a channel to a port on the server */
export interface CertTransport {
    exec (script: string): Promise<{ stdout: string, stderr: string, code: number | null }>
    openTunnel (host: string, port: number): Promise<Duplex>
}

export interface TlsReport {
    /** Epoch ms used for days left (this PC's clock) */
    now: number
    hostname?: string
    /** Soonest expiry first */
    certificates: TlsCertificate[]
    ports: {
        /** forward: TLS through the SSH connection; openssl: the server's openssl; none: ports not checked */
        method: 'forward' | 'openssl' | 'none'
        /** Why ports were not checked (method "none") */
        reason?: 'no-forwarding-no-openssl' | 'no-ports'
        checked: number[]
        tls: number[]
        /** Listening ports beyond the limit, not checked */
        skipped: number
    }
    files: FilesResult & { letsencryptDenied: boolean }
    openssl?: string
}

export interface ReadOptions {
    /** SNI for the first handshake on each port (the host name the profile connects to) */
    serverName?: string
    now?: number
    timeoutMs?: number
    maxPorts?: number
    concurrency?: number
}

function isProhibited (e: unknown): boolean {
    const err = e as { reason?: unknown, message?: unknown }
    return err?.reason === 1 || /prohibited/i.test(String(err?.message ?? ''))
}

/** Reads everything (see the top of the file); throws only when the server's answers make no sense */
export async function readTlsCertificates (transport: CertTransport, opts: ReadOptions = {}): Promise<TlsReport> {
    const now = opts.now ?? Date.now()
    const timeoutMs = opts.timeoutMs ?? 4000
    const maxPorts = opts.maxPorts ?? 64
    const concurrency = opts.concurrency ?? 8

    const disc = await transport.exec(DISCOVERY_SCRIPT)
    let d: Discovery
    try {
        d = parseDiscovery(disc.stdout)
    } catch {
        throw new Error(disc.stderr.trim() || `exit code ${disc.code}`)
    }

    // files
    const paths: string[] = []
    for (const n of d.letsencrypt?.names ?? []) {
        paths.push(`/etc/letsencrypt/live/${n}/cert.pem`)
    }
    for (const p of d.configFiles) {
        // fullchain.pem next to a cert.pem already listed is the same leaf
        const le = /^(\/etc\/letsencrypt\/live\/[^/]+)\/fullchain\.pem$/.exec(p)
        if (!paths.includes(p) && !(le && paths.includes(`${le[1]}/cert.pem`))) {
            paths.push(p)
        }
    }
    let files: FilesResult = { read: [], denied: [], missing: [] }
    if (paths.length) {
        const r = await transport.exec(buildReadScript(paths))
        files = parseReadOutput(r.stdout)
    }
    if (d.letsencrypt?.denied) {
        // already reported as the whole folder
        files.denied = files.denied.filter(p => !p.startsWith('/etc/letsencrypt/live/'))
        files.sudoError ??= d.letsencrypt.sudoError
    }

    const byFp = new Map<string, TlsCertificate>()
    const add = (pem: string, loc: CertLocation): TlsCertificate | undefined => {
        let info: Omit<TlsCertificate, 'locations'>
        try {
            info = describeCertificate(pem, now)
        } catch {
            return undefined
        }
        const c = byFp.get(info.fingerprint) ?? { ...info, locations: [] }
        if (!c.locations.some(l => JSON.stringify(l) === JSON.stringify(loc))) {
            c.locations.push(loc)
        }
        byFp.set(info.fingerprint, c)
        return c
    }
    for (const f of files.read) {
        if (f.pem) {
            add(f.pem, { kind: 'file', path: f.path, viaSudo: f.viaSudo })
        }
    }

    // ports
    const listening = d.ports.slice(0, maxPorts)
    const ports: TlsReport['ports'] = { method: 'forward', checked: [], tls: [], skipped: Math.max(0, d.ports.length - maxPorts) }
    if (!listening.length) {
        ports.method = 'none'
        ports.reason = 'no-ports'
    }
    const first = opts.serverName && isSniName(opts.serverName) ? opts.serverName : undefined
    const viaTunnel = (reqs: ProbeRequest[]): Promise<ProbeResult[]> => mapLimit(reqs, concurrency, async req => {
        let ch: Duplex
        try {
            ch = await new Promise<Duplex>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('no answer')), timeoutMs)
                transport.openTunnel(req.host, req.port).then(c => {
                    clearTimeout(timer)
                    resolve(c)
                }, e => {
                    clearTimeout(timer)
                    reject(e)
                })
            })
        } catch (e) {
            return { req, error: String((e as Error)?.message ?? e), prohibited: isProhibited(e) }
        }
        try {
            return { req, pem: await fetchCertificate(ch, req.serverName, timeoutMs) }
        } catch (e) {
            return { req, error: String((e as Error)?.message ?? e) }
        }
    })
    const viaOpenssl = async (reqs: ProbeRequest[]): Promise<ProbeResult[]> => {
        if (!reqs.length) {
            return []
        }
        const r = await transport.exec(buildOpensslScript(reqs, Math.ceil(timeoutMs / 1000)))
        return parseOpensslOutput(r.stdout, reqs)
    }
    let probe = viaTunnel
    const firstReqs: ProbeRequest[] = listening.map(p => ({ host: forwardTarget(p), port: p.port, serverName: first }))
    let results = firstReqs.length ? await probe(firstReqs) : []
    if (results.some(r => r.prohibited)) {
        if (d.openssl) {
            ports.method = 'openssl'
            probe = viaOpenssl
            results = await probe(firstReqs)
        } else {
            ports.method = 'none'
            ports.reason = 'no-forwarding-no-openssl'
            results = []
        }
    }
    if (ports.method !== 'none') {
        ports.checked = listening.map(p => p.port)
    }
    const defaultFp = new Map<number, string>()
    for (const r of results) {
        if (r.pem) {
            const c = add(r.pem, { kind: 'port', port: r.req.port })
            if (c) {
                defaultFp.set(r.req.port, c.fingerprint)
                ports.tls.push(r.req.port)
            }
        }
    }

    // other virtual hosts on the TLS ports: names from the configs, Let's Encrypt and the certificates
    const names = new Set<string>()
    for (const n of [...d.serverNames, ...d.letsencrypt?.names ?? [], ...[...byFp.values()].flatMap(c => [c.commonName ?? '', ...c.altNames])]) {
        const name = n.toLowerCase()
        if (isSniName(name) && name !== first) {
            names.add(name)
        }
    }
    const sniReqs: ProbeRequest[] = []
    for (const r of results) {
        if (r.pem && defaultFp.has(r.req.port)) {
            for (const name of [...names].slice(0, 30)) {
                sniReqs.push({ host: r.req.host, port: r.req.port, serverName: name })
            }
        }
    }
    for (const r of sniReqs.length ? await probe(sniReqs) : []) {
        if (!r.pem) {
            continue
        }
        let fp: string
        try {
            fp = new X509Certificate(r.pem).fingerprint256
        } catch {
            continue
        }
        if (fp !== defaultFp.get(r.req.port)) {
            add(r.pem, { kind: 'port', port: r.req.port, serverName: r.req.serverName })
        }
    }

    const certificates = [...byFp.values()].sort((a, b) => a.notAfter - b.notAfter || a.name.localeCompare(b.name))
    for (const c of certificates) {
        c.locations.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'port' ? -1 : 1))
    }
    return {
        now,
        hostname: d.hostname,
        certificates,
        ports,
        files: { ...files, letsencryptDenied: !!d.letsencrypt?.denied },
        openssl: d.openssl,
    }
}

/** "port 443", "port 443 (old.example.test)", "/etc/…/cert.pem (sudo)" */
export function locationText (l: CertLocation, sudoLabel = 'sudo'): string {
    if (l.kind === 'port') {
        return l.serverName ? `:${l.port} (${l.serverName})` : `:${l.port}`
    }
    return l.viaSudo ? `${l.path} (${sudoLabel})` : l.path
}
