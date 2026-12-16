/**
 * In-process SSH + SFTP server for integration tests (replaces a Docker OpenSSH container).
 *
 * Users:
 *   pw     — password "secret"
 *   key    — public key auth with `clientKey`
 *   ki     — keyboard-interactive, answer "123456" to "Verification code:"
 *   twofa  — publickey first, then keyboard-interactive (partial success)
 *   web    — keyboard-interactive like GMTerminal's browser approval (DARI-05): the instructions
 *            carry WEB_APPROVAL_URL; Enter before approving gets the "not approved yet" round (in
 *            Korean, the link followed directly by Hangul), a second Enter is approved, "123456" too
 *
 * Shell: echoes input back as "echo:<data>", prints "TERM=<term> SIZE=<cols>x<rows>" on start,
 * reports window changes, closes on "exit\r", and sends OSC 7 / a title for "report-cwd <dir>" /
 * "set-title <text>" (what a shell prompt sends).
 * SFTP: served from a temporary directory (`root`); remote "/" maps to it.
 */
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { createHash, timingSafeEqual } from 'crypto'
import { Server, utils, Connection, ParsedKey, SFTPWrapper } from 'ssh2'
import { handleSudoExec } from './sudoFake'
import { FakeTar, handleTarExec } from './tarFake'
import { FakeWeb, fakeWebServer } from './webServerFake'
import { FakeZmodem, startFakeZmodem, zmodemCommand } from './zmodemFake'

const { OPEN_MODE, STATUS_CODE } = utils.sftp

/** The browser approval page user "web" is sent to (DARI-05) */
export const WEB_APPROVAL_URL = 'https://gmt.example.test/approve/req-7f3a?c=1'

/** direct-tcpip requests to this host get no answer at all (simulates a dropped connection) */
export const BLACKHOLE_HOST = 'blackhole.invalid'

export interface TestServer {
    port: number
    root: string
    hostKeyPublic: string
    clientKey: { private: string, public: string }
    encryptedClientKey: { private: string, public: string, passphrase: string }
    events: string[]
    /** Ports the fake listening-ports answer reports on 127.0.0.1 (set by the test; real local ports so forwards work) */
    listeningPorts: number[]
    /** The fake crontab of the login account (undefined: none installed); a test may change it "on the server" */
    crontab: { text?: string }
    /**
     * What the fake TLS certificates answer reports: certificate files (path → PEM; those below
     * /etc/letsencrypt/live are root's and read through sudo -n) and nginx server_name values
     */
    certs: { files: Record<string, string>, serverNames: string[] }
    /** The fake tar for archive transfers (see tarFake.ts); a test may take it away or limit the disk */
    tar: FakeTar
    /**
     * The fake authorized_keys files: account → file name → content (missing: no file). The login
     * account is "tester"; others are read through sudo -n. `sshd`: the sshd_config lines reported;
     * `changeBeforeWrite`: what "someone else" writes to the file right before the next write (then cleared).
     */
    authKeys: { files: Record<string, Record<string, string>>, sshd: string[], changeBeforeWrite?: string }
    /** The fake web servers (see webServerFake.ts): a broken config, sudo wanting a password */
    web: FakeWeb
    /** DARI-03: the software part of each client's SSH version string, in connection order */
    idents: string[]
    /** DARI-03: `NAME=value` of each env request on a session channel (all refused, like sshd without AcceptEnv) */
    envs: string[]
    close(): Promise<void>
}

function safeEq (a: Buffer, b: Buffer): boolean {
    return a.length === b.length && timingSafeEqual(a, b)
}

function toFsPath (root: string, remote: string): string {
    const normalized = path.posix.normalize('/' + remote)
    return path.join(root, ...normalized.split('/').filter(Boolean))
}

/** uid/gid reported for every file, and by `id` over exec — the test user owns everything */
export const TEST_UID = 1000
export const TEST_GID = 1000

function attrsOf (st: fs.Stats) {
    return {
        mode: st.mode,
        uid: TEST_UID,
        gid: TEST_GID,
        size: st.size,
        atime: Math.floor(st.atimeMs / 1000),
        mtime: Math.floor(st.mtimeMs / 1000),
    }
}

function errnoToStatus (e: NodeJS.ErrnoException): number {
    switch (e.code) {
        case 'ENOENT': return STATUS_CODE.NO_SUCH_FILE
        case 'EACCES':
        case 'EPERM': return STATUS_CODE.PERMISSION_DENIED
        default: return STATUS_CODE.FAILURE
    }
}

/** The value of `NAME='…'` (shellQuote form) in a script */
function shellVar (script: string, name: string): string {
    const m = new RegExp(`^${name}=((?:'[^']*'|\\\\')+)$`, 'm').exec(script)
    return m ? m[1].replace(/'\\''/g, '\'').replace(/^'|'$/g, '') : ''
}

/**
 * Compare across hosts: answers the folder listing script like GNU find -printf (honours the
 * depth limit and the -name exclusions), walking the served files in Node
 */
function fakeHostDiffList (root: string, script: string): string {
    const dir = toFsPath(root, shellVar(script, 'R'))
    const out = ['@@dari-hostdiff-list 1']
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return [...out, fs.existsSync(dir) ? '@@notdir' : '@@nodir', '@@end', ''].join('\n')
    }
    const depth = Number(/-mindepth 1 -maxdepth (\d+)/.exec(script)?.[1] ?? 10)
    const glob = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
    const excluded = [...script.matchAll(/-name '([^']*)'/g)].map(m => glob(m[1]))
    const lines: string[] = []
    let deep = false
    const walk = (abs: string, rel: string, level: number): void => {
        for (const name of fs.readdirSync(abs).sort()) {
            if (excluded.some(r => r.test(name))) {
                continue
            }
            const p = path.join(abs, name)
            const r = rel ? `${rel}/${name}` : name
            const st = fs.lstatSync(p)
            if (st.isSymbolicLink()) {
                lines.push(`l 0 ${Math.floor(st.mtimeMs / 1000)}.0000000000 ${r}`, `> ${fs.readlinkSync(p)}`)
            } else if (st.isDirectory()) {
                if (level + 1 === depth) {
                    deep = true
                } else {
                    walk(p, r, level + 1)
                }
            } else if (st.isFile()) {
                lines.push(`f ${st.size} ${Math.floor(st.mtimeMs / 1000)}.0000000000 ${r}`)
            }
        }
    }
    walk(dir, '', 0)
    return [...out, '@@tools sha256sum md5sum cksum', ...deep ? ['@@deep'] : [], '@@list gnu', ...lines, '@@end', ''].join('\n')
}

/** Compare across hosts: answers the hash script like sha256sum / md5sum / cksum reading stdin */
function fakeHostDiffHash (root: string, script: string): string {
    const dir = toFsPath(root, shellVar(script, 'R'))
    if (!fs.existsSync(dir)) {
        return ['@@dari-hostdiff-hash 1', '@@nodir', '@@end', ''].join('\n')
    }
    const tools = (/for t in ([^;]+);/.exec(script)?.[1] ?? '').split(' ').filter(x => ['sha256sum', 'md5sum', 'cksum'].includes(x))
    const lines = script.split('\n')
    const from = lines.findIndex(l => /<<'[^']+'$/.test(l))
    const eof = /<<'([^']+)'$/.exec(lines[from] ?? '')?.[1] ?? ''
    const paths = lines.slice(from + 1, lines.indexOf(eof, from + 1))
    const out = ['@@dari-hostdiff-hash 1', `@@tools ${tools.join(' ')}`]
    for (const p of paths) {
        out.push(`@@f ${p}`)
        const abs = path.join(dir, ...p.split('/'))
        if (!fs.existsSync(abs)) {
            out.push('@@missing')
            continue
        }
        if (fs.statSync(abs).isDirectory()) {
            out.push('@@dir')
            continue
        }
        const data = fs.readFileSync(abs)
        out.push(`@@size ${data.length}`)
        for (const tool of tools) {
            const hex = createHash(tool === 'md5sum' ? 'md5' : 'sha256').update(data).digest('hex')
            out.push(`@@h ${tool} ${tool === 'cksum' ? `${parseInt(hex.slice(0, 8), 16)} ${data.length}` : `${hex}  -`}`)
        }
    }
    return [...out, '@@end', ''].join('\n')
}

/** A folder the test user may read but not change, like root's /etc (sudo for files, sudoFake.ts) */
export const ROOT_OWNED_DIR = '/srv/root-owned'

function denyInRootOwned (...remote: string[]): void {
    if (remote.some(p => { const n = path.posix.normalize('/' + p); return n === ROOT_OWNED_DIR || n.startsWith(ROOT_OWNED_DIR + '/') })) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
    }
}

function serveSftp (sftp: SFTPWrapper, root: string): void {
    const handles = new Map<number, { fd?: number, dir?: string[] | null, dirPath?: string }>()
    let nextHandle = 1
    const newHandle = (h: { fd?: number, dir?: string[] | null, dirPath?: string }) => {
        const id = nextHandle++
        handles.set(id, h)
        const buf = Buffer.alloc(4)
        buf.writeUInt32BE(id)
        return buf
    }
    const getHandle = (b: Buffer) => handles.get(b.readUInt32BE(0))
    const fail = (reqid: number, e: unknown) => sftp.status(reqid, errnoToStatus(e as NodeJS.ErrnoException), String(e))

    sftp.on('REALPATH', (reqid, p) => {
        const resolved = path.posix.normalize(p === '.' || p === '' ? '/home' : (p.startsWith('/') ? p : '/home/' + p))
        sftp.name(reqid, [{ filename: resolved, longname: resolved, attrs: {} as never }])
    })
    sftp.on('STAT', (reqid, p) => {
        try {
            sftp.attrs(reqid, attrsOf(fs.statSync(toFsPath(root, p))))
        } catch (e) {
            fail(reqid, e)
        }
    })
    sftp.on('LSTAT', (reqid, p) => {
        try {
            sftp.attrs(reqid, attrsOf(fs.lstatSync(toFsPath(root, p))))
        } catch (e) {
            fail(reqid, e)
        }
    })
    sftp.on('FSTAT', (reqid, handle) => {
        const h = getHandle(handle)
        if (h?.fd === undefined) {
            return sftp.status(reqid, STATUS_CODE.FAILURE)
        }
        sftp.attrs(reqid, attrsOf(fs.fstatSync(h.fd)))
    })
    sftp.on('OPEN', (reqid, filename, flags, attrs) => {
        if (flags & OPEN_MODE.WRITE) {
            try {
                denyInRootOwned(filename)
            } catch (e) {
                return fail(reqid, e)
            }
        }
        let mode = 'r'
        if (flags & OPEN_MODE.WRITE) {
            mode = (flags & OPEN_MODE.TRUNC) ? 'w' : ((flags & OPEN_MODE.APPEND) ? 'a' : 'r+')
            if ((flags & OPEN_MODE.CREAT) && mode === 'r+' && !fs.existsSync(toFsPath(root, filename))) {
                mode = 'w'
            }
        }
        try {
            const fd = fs.openSync(toFsPath(root, filename), mode, attrs?.mode ?? 0o644)
            sftp.handle(reqid, newHandle({ fd }))
        } catch (e) {
            fail(reqid, e)
        }
    })
    sftp.on('READ', (reqid, handle, offset, length) => {
        const h = getHandle(handle)
        if (h?.fd === undefined) {
            return sftp.status(reqid, STATUS_CODE.FAILURE)
        }
        const buf = Buffer.alloc(length)
        const n = fs.readSync(h.fd, buf, 0, length, offset)
        if (n === 0) {
            return sftp.status(reqid, STATUS_CODE.EOF)
        }
        sftp.data(reqid, buf.subarray(0, n))
    })
    sftp.on('WRITE', (reqid, handle, offset, data) => {
        const h = getHandle(handle)
        if (h?.fd === undefined) {
            return sftp.status(reqid, STATUS_CODE.FAILURE)
        }
        fs.writeSync(h.fd, data, 0, data.length, offset)
        sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('CLOSE', (reqid, handle) => {
        const h = getHandle(handle)
        if (h?.fd !== undefined) {
            fs.closeSync(h.fd)
        }
        handles.delete(handle.readUInt32BE(0))
        sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('OPENDIR', (reqid, p) => {
        try {
            const dirPath = toFsPath(root, p)
            if (!fs.statSync(dirPath).isDirectory()) {
                return sftp.status(reqid, STATUS_CODE.FAILURE)
            }
            sftp.handle(reqid, newHandle({ dir: fs.readdirSync(dirPath), dirPath }))
        } catch (e) {
            fail(reqid, e)
        }
    })
    sftp.on('READDIR', (reqid, handle) => {
        const h = getHandle(handle)
        if (!h || h.dir === undefined) {
            return sftp.status(reqid, STATUS_CODE.FAILURE)
        }
        if (h.dir === null) {
            return sftp.status(reqid, STATUS_CODE.EOF)
        }
        const names = h.dir.map(name => {
            const st = fs.lstatSync(path.join(h.dirPath!, name))
            return { filename: name, longname: name, attrs: attrsOf(st) }
        })
        h.dir = null
        sftp.name(reqid, names)
    })
    const simple = (event: string, fn: (...args: string[]) => void) => {
        sftp.on(event as never, ((reqid: number, ...args: string[]) => {
            try {
                fn(...args)
                sftp.status(reqid, STATUS_CODE.OK)
            } catch (e) {
                fail(reqid, e)
            }
        }) as never)
    }
    simple('MKDIR', p => {
        denyInRootOwned(p)
        fs.mkdirSync(toFsPath(root, p))
    })
    simple('RMDIR', p => {
        denyInRootOwned(p)
        fs.rmdirSync(toFsPath(root, p))
    })
    simple('REMOVE', p => {
        denyInRootOwned(p)
        fs.unlinkSync(toFsPath(root, p))
    })
    simple('RENAME', (from, to) => {
        denyInRootOwned(from, to)
        // SFTP v3 semantics: refuse to overwrite
        if (fs.existsSync(toFsPath(root, to))) {
            throw Object.assign(new Error('exists'), { code: 'EEXIST' })
        }
        fs.renameSync(toFsPath(root, from), toFsPath(root, to))
    })
    sftp.on('SETSTAT', (reqid, p, attrs) => {
        try {
            denyInRootOwned(p)
            if (attrs.mode !== undefined) {
                fs.chmodSync(toFsPath(root, p), attrs.mode)
            }
            sftp.status(reqid, STATUS_CODE.OK)
        } catch (e) {
            fail(reqid, e)
        }
    })
    sftp.on('FSETSTAT', (reqid, handle, attrs) => {
        const h = getHandle(handle)
        if (h?.fd !== undefined && attrs.mode !== undefined) {
            fs.fchmodSync(h.fd, attrs.mode)
        }
        sftp.status(reqid, STATUS_CODE.OK)
    })
}

/**
 * An ed25519 key pair that ssh2 can read back: its generator now and then (about 1 in 200) writes an
 * unreadable private key, which made test servers fail to start at random ("Malformed OpenSSH private key").
 */
export function keyPair (opts?: { passphrase: string, cipher: string, rounds: number }): { private: string, public: string } {
    for (;;) {
        const pair = opts ? utils.generateKeyPairSync('ed25519', opts) : utils.generateKeyPairSync('ed25519')
        if (!(utils.parseKey(pair.private, opts?.passphrase) instanceof Error)) {
            return pair
        }
    }
}

export async function startTestServer (): Promise<TestServer> {
    const hostKey = keyPair()
    const clientKey = keyPair()
    const encryptedClientKey = { ...keyPair({ passphrase: 'keypass', cipher: 'aes256-ctr', rounds: 16 }), passphrase: 'keypass' }
    const allowedKeys = [clientKey.public, encryptedClientKey.public].map(k => utils.parseKey(k) as ParsedKey)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-it-'))
    fs.mkdirSync(path.join(root, 'home'))
    const events: string[] = []
    let statusCalls = 0
    const listeningPorts: number[] = []
    const crontab: { text?: string } = {}
    const certs: TestServer['certs'] = { files: {}, serverNames: [] }
    const tar: FakeTar = { available: true, gzip: true, diskLimit: 0 }
    const authKeys: TestServer['authKeys'] = { files: { tester: {} }, sshd: ['PasswordAuthentication no', 'KbdInteractiveAuthentication no'] }
    const web: FakeWeb = { broken: false, password: false }
    const connections = new Set<Connection>()
    const idents: string[] = []
    const envs: string[] = []

    const server = new Server({ hostKeys: [hostKey.private] }, (client, info) => {
        idents.push(info.header.versions.software)
        connections.add(client)
        client.on('close', () => connections.delete(client))
        const twofaStage = { key: false }
        client.on('authentication', ctx => {
            events.push(`auth:${ctx.username}:${ctx.method}`)
            const allow = (methods?: string[]) => (methods ? ctx.reject(methods as never, true) : ctx.accept())
            if (ctx.method === 'publickey' && (ctx.username === 'key' || ctx.username === 'twofa')) {
                const ok = allowedKeys.some(k => ctx.key.algo === k.type && safeEq(ctx.key.data, k.getPublicSSH()))
                if (!ok) {
                    return ctx.reject()
                }
                if (ctx.signature && !allowedKeys.some(k => k.verify(ctx.blob!, ctx.signature!, ctx.hashAlgo) === true)) {
                    return ctx.reject()
                }
                if (!ctx.signature) {
                    return ctx.accept() // key probe
                }
                if (ctx.username === 'twofa') {
                    twofaStage.key = true
                    return allow(['keyboard-interactive'])
                }
                return ctx.accept()
            }
            if (ctx.method === 'password' && (ctx.username === 'pw' || ctx.username === 'nox11')) {
                return ctx.password === 'secret' ? ctx.accept() : ctx.reject(['password', 'keyboard-interactive'])
            }
            if (ctx.method === 'keyboard-interactive' && (ctx.username === 'ki' || (ctx.username === 'twofa' && twofaStage.key))) {
                return ctx.prompt([{ prompt: 'Verification code: ', echo: false }], 'OTP', 'Enter the code', answers => {
                    return answers[0] === '123456' ? ctx.accept() : ctx.reject()
                })
            }
            if (ctx.method === 'keyboard-interactive' && ctx.username === 'web') {
                // GMTerminal's texts (crates/gmt-i18n/locales/*/ssh.ftl, AUTH-016)
                const prompt = [{ prompt: 'Code (or press Enter after approving): ', echo: true }]
                const ask = (round: number): void => {
                    const instructions = round === 1
                        ? `Enter the 6-digit code from your authenticator app, or approve this sign-in in your browser:\n    ${WEB_APPROVAL_URL}\nCheck that the page shows the code K7Q2, approve it there, then press Enter here. The link works for 5 minutes.`
                        : `\uC544\uC9C1 \uC2B9\uC778\uB418\uC9C0 \uC54A\uC558\uC2B5\uB2C8\uB2E4. ${WEB_APPROVAL_URL}\uC5D0\uC11C \uC2B9\uC778\uD55C \uB4A4(\uD655\uC778 \uCF54\uB4DC K7Q2) Enter\uB97C \uB204\uB974\uC138\uC694.`
                    events.push(`web:round:${round}`)
                    ctx.prompt(prompt, '', instructions, answers => {
                        if (answers[0] === '123456' || (answers[0] === '' && round >= 2)) {
                            return ctx.accept()
                        }
                        return answers[0] === '' ? ask(round + 1) : ctx.reject()
                    })
                }
                return ask(1)
            }
            const methods = ctx.username === 'pw' || ctx.username === 'nox11' ? ['password', 'keyboard-interactive']
                : ctx.username === 'ki' || ctx.username === 'web' ? ['keyboard-interactive']
                    : ['publickey']
            ctx.reject(methods as never)
        })
        let authUser = ''
        client.on('authentication', ctx => {
            authUser = ctx.username
        })
        client.on('ready', () => {
            events.push(`ready:${authUser}`)
            // direct-tcpip: jump hosts, local and dynamic forwards
            client.on('tcpip', (accept, reject, info) => {
                events.push(`tcpip:${info.destIP}:${info.destPort}`)
                if (info.destIP === BLACKHOLE_HOST) {
                    return // like a firewall that drops packets: never accept nor reject
                }
                const sock = net.connect(info.destPort, info.destIP)
                sock.once('connect', () => {
                    const ch = accept()
                    ch.pipe(sock).pipe(ch)
                    ch.on('close', () => sock.destroy())
                    sock.on('close', () => ch.close())
                })
                sock.once('error', () => reject())
            })
            // tcpip-forward: remote forwards
            const listeners = new Map<string, net.Server>()
            client.on('request', (accept, reject, name, info) => {
                const { bindAddr, bindPort } = info as { bindAddr: string, bindPort: number }
                if (name === 'tcpip-forward') {
                    const srv = net.createServer(sock => {
                        const port = (srv.address() as net.AddressInfo).port
                        client.forwardOut(bindAddr, port, sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0, (err, ch) => {
                            if (err) {
                                sock.destroy()
                                return
                            }
                            ch.pipe(sock).pipe(ch)
                            ch.on('close', () => sock.destroy())
                            sock.on('close', () => ch.close())
                        })
                    })
                    srv.listen(bindPort, '127.0.0.1', () => {
                        const port = (srv.address() as net.AddressInfo).port
                        listeners.set(`${bindAddr}:${port}`, srv)
                        events.push(`tcpip-forward:${port}`)
                        ;(accept as unknown as (port?: number) => void)?.(port)
                    })
                    srv.on('error', () => reject?.())
                } else if (name === 'cancel-tcpip-forward') {
                    const key = `${bindAddr}:${bindPort}`
                    listeners.get(key)?.close()
                    listeners.delete(key)
                    events.push(`cancel-tcpip-forward:${bindPort}`)
                    accept?.()
                } else {
                    reject?.()
                }
            })
            client.on('close', () => {
                for (const s of listeners.values()) {
                    s.close()
                }
            })
            client.on('session', accept => {
                const session = accept()
                let term = 'none'
                let size = '0x0'
                session.on('env', (_acceptEnv, rejectEnv, info) => {
                    envs.push(`${info.key}=${info.val}`)
                    rejectEnv?.()
                })
                session.on('pty', (acceptPty, _reject, info) => {
                    term = info.term
                    size = `${info.cols}x${info.rows}`
                    acceptPty?.()
                })
                session.on('window-change', (acceptWc, _reject, info) => {
                    events.push(`window:${info.cols}x${info.rows}`)
                    acceptWc?.()
                })
                // X11 forwarding: user "nox11" is refused (like sshd X11Forwarding no). Typing "xclient" in the
                // shell opens an X11 channel back with the cookie from the request ("xclient-bad": wrong cookie)
                let x11Cookie: string | undefined
                session.on('x11', (acceptX11, rejectX11, info) => {
                    if (authUser === 'nox11') {
                        rejectX11?.()
                        return
                    }
                    acceptX11?.()
                    // ssh2 hands the cookie over as the raw hex text of the request
                    x11Cookie = Buffer.isBuffer(info.cookie) ? (info.cookie as Buffer).toString('latin1') : info.cookie
                    events.push(`x11-req:${info.protocol}:${info.screen}`)
                })
                const openX11 = (good: boolean): void => {
                    client.x11('127.0.0.1', 6010, (err, ch) => {
                        if (err) {
                            events.push(`x11:error:${err.message}`)
                            return
                        }
                        const name = Buffer.from('MIT-MAGIC-COOKIE-1')
                        const cookie = good && x11Cookie ? Buffer.from(x11Cookie, 'hex') : Buffer.alloc(16, 7)
                        const head = Buffer.alloc(12)
                        head.write('l', 0)
                        head.writeUInt16LE(11, 2)
                        head.writeUInt16LE(name.length, 6)
                        head.writeUInt16LE(cookie.length, 8)
                        const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)])
                        ch.write(Buffer.concat([head, pad(name), pad(cookie), Buffer.from('REQUEST')]))
                        ch.on('data', (d: Buffer) => events.push(`x11:reply:${d.toString()}`))
                        ch.on('close', () => events.push('x11:closed'))
                    })
                }
                session.on('shell', acceptShell => {
                    const stream = acceptShell()
                    events.push(`shell:start:${term}:${size}`)
                    stream.write(`TERM=${term} SIZE=${size}\r\n`)
                    let buffer = ''
                    // sz / rz (zmodemFake.ts): while one runs, it gets the bytes
                    let zmodem: FakeZmodem | undefined
                    let asking = false
                    // plain-echo: echo like a real shell (Enter → new line, Backspace erases); ask-secret: a
                    // password prompt whose answer is not echoed (command suggestions)
                    let plainEcho = false
                    let secret = false
                    stream.on('data', (d: Buffer) => {
                        if (zmodem) {
                            zmodem.feed(d)
                            return
                        }
                        const s = d.toString('utf8')
                        events.push(`shell:data:${s}`)
                        buffer += s
                        if (secret) {
                            if (s.includes('\r')) {
                                secret = false
                                stream.write('\r\n')
                            }
                        } else if (plainEcho) {
                            stream.write(s.replace(/\x7f/g, '\b \b').replace(/\r/g, '\r\n'))
                        } else {
                            stream.write(`echo:${s}`)
                        }
                        if (buffer.endsWith('plain-echo\r')) {
                            plainEcho = true
                        }
                        if (buffer.endsWith('ask-secret\r')) {
                            secret = true
                            stream.write('Password: ')
                        }
                        if (buffer.endsWith('xclient\r') || buffer.endsWith('xclient-bad\r')) {
                            openX11(buffer.endsWith('xclient\r'))
                        }
                        // trigger-ask: a prompt without a line break; the next line is the answer (output triggers)
                        if (asking && s.endsWith('\r')) {
                            asking = false
                            const answer = buffer.slice(buffer.lastIndexOf('[y/N] ') + 6).replace(/\r$/, '')
                            events.push(`shell:answer:${answer}`)
                            stream.write(`\nanswer:${answer}\r\ndeploy finished\r\n`)
                        }
                        if (buffer.endsWith('trigger-ask\r')) {
                            asking = true
                            buffer += '[y/N] '
                            stream.write('\nDeploy to production? \x1b[1m[y/N]\x1b[0m ')
                        }
                        // report-cwd <dir> / set-title <text>: what a shell prompt sends (OSC 7 / OSC 0), for drop to upload
                        const reported = /report-cwd (\S+)\r$/.exec(buffer)
                        if (reported) {
                            stream.write(`\x1b]7;file://e2e${reported[1]}\x07`)
                        }
                        const titled = /set-title ([^\r]+)\r$/.exec(buffer)
                        if (titled) {
                            stream.write(`\x1b]0;${titled[1]}\x07`)
                        }
                        if (buffer.endsWith('exit\r')) {
                            stream.exit(0)
                            stream.end()
                        }
                        const zcmd = zmodemCommand(buffer)
                        if (zcmd) {
                            buffer = ''
                            zmodem = startFakeZmodem(zcmd, stream, path.join(root, 'home'), events, () => (zmodem = undefined))
                        }
                    })
                })
                session.on('sftp', acceptSftp => serveSftp(acceptSftp(), root))
                // exec: `id -u; id -G` like a real server, plus test commands (test:echo, test:exit,
                // test:stderr, test:big, test:hang)
                session.on('exec', (acceptExec, _reject, info) => {
                    const stream = acceptExec()
                    events.push(`exec:${info.command}`)
                    const [cmd, ...rest] = info.command.split(' ')
                    const arg = rest.join(' ')
                    const finish = (code: number): void => {
                        stream.exit(code)
                        stream.end()
                    }
                    if (info.command === 'id -u; id -G') {
                        stream.write(`${TEST_UID}
${TEST_GID} 27
`)
                        finish(0)
                    } else if (handleSudoExec(info.command, stream, root, events, finish)) {
                        // sudo for files (sudoFake.ts)
                    } else if (cmd === 'test:echo') {
                        stream.write(arg)
                        finish(0)
                    } else if (cmd === 'test:exit') {
                        finish(Number(arg))
                    } else if (cmd === 'test:stderr') {
                        stream.stderr.write(arg)
                        finish(2)
                    } else if (cmd === 'test:big') {
                        const chunk = Buffer.alloc(64 * 1024, 'x')
                        let left = Number(arg)
                        const pump = (): void => {
                            while (left > 0) {
                                const n = Math.min(left, chunk.length)
                                left -= n
                                if (!stream.write(chunk.subarray(0, n))) {
                                    stream.once('drain', pump)
                                    return
                                }
                            }
                            finish(0)
                        }
                        pump()
                    } else if (info.command.includes('@@tool docker compose')) {
                        // a fake compose project "shop" in /home/shop: web unhealthy, db running
                        events.push('compose:list')
                        const labels = (service: string): Record<string, string> => ({
                            'com.docker.compose.project': 'shop', 'com.docker.compose.service': service, 'com.docker.compose.container-number': '1', 'com.docker.compose.oneoff': 'False',
                            'com.docker.compose.project.working_dir': '/home/shop', 'com.docker.compose.project.config_files': '/home/shop/compose.yaml',
                        })
                        stream.write(['@@tool docker compose', '@@containers',
                            JSON.stringify({ id: 'c'.repeat(64), name: '/shop-web-1', image: 'nginx:1.27', state: { Status: 'running', Running: true, Health: { Status: 'unhealthy' } }, labels: labels('web') }),
                            JSON.stringify({ id: 'd'.repeat(64), name: '/shop-db-1', image: 'postgres:16', state: { Status: 'running', Running: true }, labels: labels('db') }),
                            ''].join('\n'))
                        finish(0)
                    } else if (/docker compose .* -p '\\''[a-z0-9_-]+'\\'' (up -d|down -v|down|restart|pull|ps -a|logs -f --tail \d+) 2>&1/.test(info.command)) {
                        // inside sh -c '…' every quote of the command is written '\''
                        const inner = info.command.replace(/'\\''/g, "'")
                        const [, project, action] = /-p '([a-z0-9_-]+)' (up -d|down -v|down|restart|pull|ps -a|logs -f --tail \d+) 2>&1/.exec(inner)!
                        const files = inner.includes("cd '/home/shop' && docker compose --project-directory '/home/shop' -f '/home/shop/compose.yaml'")
                        events.push(`compose:${action.split(' ').slice(0, action.startsWith('down') ? 2 : 1).join(' ')}:${project}:${files ? 'files' : 'nofiles'}`)
                        if (action.startsWith('logs')) {
                            stream.write('web-1  | started\r\n')
                            const tick = setInterval(() => stream.write('db-1  | ready\r\n'), 100)
                            stream.resume()
                            stream.on('close', () => {
                                clearInterval(tick)
                                events.push('compose:logs:closed')
                            })
                        } else {
                            stream.write(action === 'ps -a' ? 'NAME         IMAGE         SERVICE   STATUS\nshop-web-1   nginx:1.27    web       Up 2 hours (unhealthy)\nshop-db-1    postgres:16   db        Up 2 hours\n' : ` Container shop-web-1  ${action}\n`)
                            finish(0)
                        }
                    } else if (info.command.includes('docker ps -a')) {
                        // a fake docker: web is running, db exited
                        stream.write([
                            `{"ID":"${'a'.repeat(64)}","Image":"nginx:1.27","Names":"web","Ports":"0.0.0.0:8080->80/tcp","State":"running","Status":"Up 2 hours"}`,
                            `{"ID":"${'b'.repeat(64)}","Image":"postgres:16","Names":"db","Ports":"","State":"exited","Status":"Exited (0) 1 day ago"}`,
                            '',
                        ].join('\n'))
                        finish(0)
                    } else if (info.command.includes('docker logs -f')) {
                        events.push(`docker:logs:${/logs -f --tail \d+ ([0-9a-f]+)/.exec(info.command)?.[1]}`)
                        stream.write('web started\r\nGET / 200\r\n')
                        const tick = setInterval(() => stream.write('GET /health 200\r\n'), 100)
                        // read what the client sends (Ctrl+C), or the channel never reports its close
                        stream.resume()
                        stream.on('close', () => {
                            clearInterval(tick)
                            events.push('docker:logs:closed')
                        })
                    } else if (/docker (start|stop|restart) [0-9a-f]{64}/.test(info.command)) {
                        const [, action, id] = /docker (start|stop|restart) ([0-9a-f]{64})/.exec(info.command)!
                        events.push(`docker:${action}:${id.slice(0, 4)}`)
                        stream.write(`${id}\n`)
                        finish(0)
                    } else if (/apt-get update'?$/.test(info.command)) {
                        events.push(`pkg:refresh:${info.command.includes('sudo -n') ? 'sudo' : 'plain'}`)
                        finish(0)
                    } else if (info.command.includes('@@tz') && info.command.includes('crontab')) {
                        // reading a crontab: the server's UTC offset, then crontab -l and its exit code
                        events.push('crontab:read')
                        stream.write(`@@tz +0900\n${crontab.text ?? 'no crontab for key\n'}@@rc ${crontab.text === undefined ? 1 : 0}\n`)
                        finish(0)
                    } else if (/crontab -'?$/.test(info.command)) {
                        let text = ''
                        stream.on('data', (d: Buffer) => {
                            text += d.toString('utf8')
                        })
                        stream.on('end', () => {
                            crontab.text = text
                            events.push(`crontab:install:${text.split('\n').length - 1}`)
                            finish(0)
                        })
                    } else if (/(sudo -n )?kill -(TERM|KILL) (\d+)/.test(info.command)) {
                        // ending a fake process (see @@dari-procs): stubborn ignores SIGTERM, sshd is root's
                        const [, sudo, signal, pid] = /(sudo -n )?kill -(TERM|KILL) (\d+)/.exec(info.command)!
                        events.push(`kill:${sudo ? 'sudo:' : ''}${signal}:${pid}`)
                        if (sudo) {
                            stream.stderr.write('sudo: a password is required\n')
                            finish(4)
                        } else {
                            finish(pid === '4343' && signal === 'TERM' ? 5 : 0)
                        }
                    } else if (info.command.includes('@@dari-du')) {
                        // a fake du over the served folder: sizes in KiB of what is directly inside
                        const dir = /D=\W*(\/[^'\\]*)/.exec(info.command)![1]
                        const abs = toFsPath(root, dir)
                        events.push(`du:${dir}`)
                        const kb = (p: string): number => {
                            const st = fs.statSync(p)
                            return st.isDirectory()
                                ? 4 + fs.readdirSync(p).reduce((sum, n) => sum + kb(path.join(p, n)), 0)
                                : Math.ceil(st.size / 1024)
                        }
                        const names = fs.readdirSync(abs)
                        const child = (n: string) => (dir === '/' ? '' : dir) + '/' + n
                        stream.write([
                            '@@dari-du 1', '@@df', '/dev/vda1 10000000 4000000 6000000 40% /',
                            '@@dirs', ...names.filter(n => fs.statSync(path.join(abs, n)).isDirectory()).map(child),
                            '@@mounts', '/', '/proc',
                            '@@du', ...names.map(n => `${kb(path.join(abs, n))}\t${child(n)}`), `${kb(abs)}\t${dir}`,
                            '@@end', '',
                        ].join('\n'))
                        finish(0)
                    } else if (info.command.includes('rm -rf -- ')) {
                        const target = /rm -rf -- \W*(\/[^'\\]*)/.exec(info.command)![1]
                        events.push(`rm:${target}`)
                        fs.rmSync(toFsPath(root, target), { recursive: true, force: true })
                        finish(0)
                    } else if (/systemctl (start|stop|restart|reload|enable|disable) /.test(info.command)) {
                        // a fake systemd: web runs, worker failed; changes go through sudo -n (not root)
                        const [, action, unit] = /(?:sudo -n )?systemctl (\w+) \W*([\w@.-]+\.(?:service|timer))/.exec(info.command)!
                        events.push(`systemctl:${info.command.includes('sudo -n systemctl') ? 'sudo:' : ''}${action}:${unit}`)
                        if (unit === 'locked.service' || unit === 'locked.timer') {
                            stream.stderr.write('sudo: a password is required\n')
                            finish(1)
                        } else if (unit === 'broken.service') {
                            stream.stderr.write('Job for broken.service failed because the control process exited with error code.\n')
                            finish(1)
                        } else {
                            finish(0)
                        }
                    } else if (info.command.includes('systemctl cat')) {
                        events.push(`systemctl:cat:${[...info.command.matchAll(/([\w@.-]+\.(?:service|timer))/g)].map(m => m[1]).join(',')}`)
                        stream.write('# /etc/systemd/system/backup.timer\n[Timer]\nOnCalendar=*-*-* 03:00:00\nPersistent=true\n\n# /etc/systemd/system/backup.service\n[Service]\nType=oneshot\nExecStart=/usr/local/bin/backup\n')
                        finish(0)
                    } else if (info.command.includes('systemctl status')) {
                        stream.write('● web.service - Test web server\n     Loaded: loaded (/etc/systemd/system/web.service; enabled; preset: enabled)\n     Active: active (running) since Sun 2026-11-15 10:00:00 UTC; 2h ago\n')
                        finish(0)
                    } else if (info.command.includes('journalctl -f')) {
                        events.push(`journal:${/-u \W*([\w@.-]+\.service)/.exec(info.command)?.[1]}`)
                        stream.write('Nov 15 10:00:00 box web[42]: started\r\n')
                        const tick = setInterval(() => stream.write('Nov 15 10:00:01 box web[42]: GET /health 200\r\n'), 100)
                        stream.resume()
                        stream.on('close', () => {
                            clearInterval(tick)
                            events.push('journal:closed')
                        })
                    } else if (info.command.includes('tail -n') && info.command.includes('-F')) {
                        events.push(info.command.includes('sudo -n tail') ? 'tail:start:sudo' : 'tail:start')
                        stream.write('line 1\r\nERROR boom\r\nline 3\r\n')
                        let n = 0
                        const tick = setInterval(() => stream.write(`tick ${++n}\r\n`), 100)
                        stream.on('data', (d: Buffer) => {
                            if (d.includes(3)) {
                                events.push('tail:ctrl-c')
                            }
                        })
                        stream.on('close', () => {
                            clearInterval(tick)
                            events.push('tail:closed')
                        })
                    } else if (info.command === 'sh -s') {
                        // The server status script arrives on stdin: answer like a small Linux box
                        // whose CPU counters move between calls
                        let script = ''
                        stream.on('data', (d: Buffer) => {
                            script += d.toString('utf8')
                        })
                        stream.on('end', () => {
                            const webAnswer = fakeWebServer(script, web, events, TEST_UID)
                            if (webAnswer !== undefined) {
                                stream.write(webAnswer)
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-updates')) {
                                // like apt on Debian: one security update, a pending reboot, lists from 2 days ago
                                events.push('updates:check')
                                stream.write([
                                    '@@dari-updates 1', `@@uid ${TEST_UID}`, '@@now 1000000', '@@kernel 6.1.0-9-amd64',
                                    '@@reboot', 'linux-image-6.1.0-99-amd64', '@@pm apt', `@@age ${1000000 - 2 * 86400}`, '@@list', 'Listing...',
                                    'curl/stable 7.88.1-10+deb12u9 amd64 [upgradable from: 7.88.1-10+deb12u5]',
                                    'openssl/stable-security 3.0.15-1~deb12u1 amd64 [upgradable from: 3.0.11-1~deb12u2]',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-logins')) {
                                // like Debian 12 as a normal account: one PTY session, wtmp, the journal through sudo -n
                                events.push('logins:read')
                                stream.write([
                                    '@@dari-logins 1', `@@uid ${TEST_UID}`, '@@now 1794760208', '@@since 1794155408', '@@tz +0000', '@@client 172.17.0.1',
                                    '@@who', 'ops      pts/0        Nov 15 16:30 (172.17.0.1)',
                                    '@@last', 'ops      pts/0        172.17.0.1       Sun Nov 15 16:30:05 2026   still logged in',
                                    'reboot   system boot  0.0.0.0          Sun Nov 15 16:22:33 2026   still running', '', 'wtmp begins Sun Nov 15 16:22:33 2026',
                                    '@@source journal', '@@via sudo', '@@failed',
                                    '2026-11-15T16:24:08+0000 web sshd[530]: Failed password for root from 203.0.113.9 port 49598 ssh2',
                                    '2026-11-15T16:24:11+0000 web sshd[545]: Failed password for root from 203.0.113.9 port 49606 ssh2',
                                    '2026-11-15T16:24:11+0000 web sshd[560]: Invalid user admin from 198.51.100.4 port 49622',
                                    '2026-11-15T16:24:15+0000 web sshd[560]: Disconnected from invalid user admin 198.51.100.4 port 49622 [preauth]',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-errors')) {
                                // like Debian 12 as a normal account: the journal through sudo -n, a failing unit, a program, the kernel
                                const hours = Number(/@@hours (\d+)/.exec(script)?.[1] ?? 24)
                                events.push(`errors:read:${hours}`)
                                stream.write([
                                    '@@dari-errors 1', `@@uid ${TEST_UID}`, '@@now 1794760208', `@@since ${1794760208 - hours * 3600}`, '@@tz +0000', `@@hours ${hours}`, '@@limit 5000',
                                    '@@source journal', '@@via sudo', '@@json',
                                    '{"__REALTIME_TIMESTAMP":"1794759000000000","_TRANSPORT":"kernel","SYSLOG_IDENTIFIER":"kernel","PRIORITY":"3","MESSAGE":"EXT4-fs error (device vda1): bad block"}',
                                    '{"__REALTIME_TIMESTAMP":"1794759100000000","_TRANSPORT":"stdout","_SYSTEMD_UNIT":"web.service","SYSLOG_IDENTIFIER":"node","_PID":"812","PRIORITY":"3","MESSAGE":"cannot open /etc/web.conf"}',
                                    '{"__REALTIME_TIMESTAMP":"1794759200000000","_TRANSPORT":"syslog","_SYSTEMD_UNIT":"session-3.scope","SYSLOG_IDENTIFIER":"backupd","_PID":"900","PRIORITY":"2","MESSAGE":"backup aborted"}',
                                    '{"__REALTIME_TIMESTAMP":"1794759300000000","_TRANSPORT":"stdout","_SYSTEMD_UNIT":"web.service","SYSLOG_IDENTIFIER":"node","_PID":"812","PRIORITY":"3","MESSAGE":"listen EADDRINUSE :8080"}',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-procs')) {
                                events.push('procs:list')
                                // pid (name) state ppid … utime(14) … starttime(22) vsize rss(24)
                                const stat = (pid: number, name: string, utime: number, start: number) =>
                                    `${pid} (${name}) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 ${utime} 0 0 0 20 0 1 0 ${start} 1000000 2560 0`
                                const sample = (busy: number) => [
                                    '@@dari-status 1', '@@cpu', `cpu  ${busy} 0 0 1000 0 0 0 0`, 'cpu0 0 0 0 0 0 0 0 0',
                                    '@@mem', 'MemTotal: 2000000 kB', 'MemAvailable: 1000000 kB', '@@page', '4096',
                                    '@@proc', stat(900, 'sshd', 5, 10), stat(4242, 'worker', busy, 500), stat(4343, 'stubborn', 7, 600), '@@end',
                                ]
                                stream.write([
                                    '@@dari-procs 1', '@@self 99999', `@@uid ${TEST_UID}`,
                                    '@@a', ...sample(100), '@@b', ...sample(150),
                                    '@@owners', '900 0', `4242 ${TEST_UID}`, `4343 ${TEST_UID}`,
                                    '@@users', '0 root', `${TEST_UID} tester`,
                                    '@@cmdlines', '900 sshd: /usr/sbin/sshd -D', '4242 python3 worker.py --busy', '4343 ./stubborn',
                                    '@@done', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-certs-read')) {
                                // the certificate files asked for, one `r '<path>'` line each
                                const paths = [...script.matchAll(/^r '(.*)'$/gm)].map(m => m[1].replace(/'\\''/g, "'"))
                                events.push(`certs:read:${paths.length}`)
                                stream.write(['@@dari-certs-read 1', ...paths.flatMap(p => certs.files[p]
                                    ? [`@@file ${p.startsWith('/etc/letsencrypt/') ? 'sudo' : '-'} ${p}`, certs.files[p]]
                                    : [`@@missing ${p}`]), '@@end', ''].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-certs')) {
                                // like nginx with a Let's Encrypt folder only root can list (sudo -n ls allowed), then the listening ports
                                events.push('certs:discover')
                                const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0')
                                const le = Object.keys(certs.files).map(p => /^\/etc\/letsencrypt\/live\/([^/]+)\/cert\.pem$/.exec(p)?.[1]).filter(Boolean)
                                stream.write([
                                    '@@dari-certs 1', `@@uid ${TEST_UID}`, '@@now 1794761582', '@@hostname e2e-box', '@@openssl OpenSSL 3.0.13 30 Jan 2024',
                                    '@@letsencrypt', '@@via sudo', 'README', ...le as string[],
                                    '@@config', `/etc/nginx/sites-enabled/default:    server_name ${certs.serverNames.join(' ')};`,
                                    ...Object.keys(certs.files).filter(p => !p.startsWith('/etc/letsencrypt/')).map(p => `/etc/nginx/sites-enabled/default:    ssl_certificate ${p};`),
                                    '@@end',
                                    '@@dari-ports 1', `@@uid ${TEST_UID}`, '@@tcp',
                                    ...listeningPorts.map((p, i) => `   ${i}: 0100007F:${hex(p)} 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 ${2000 + i} 1`),
                                    '@@tcp6', '@@sockets', '@@procs', '@@users', '0 root', '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-firewall')) {
                                // (before @@dari-ports: the firewall script includes the ports script)
                                // like ufw on Debian as a normal account through sudo -n: deny by default, 22 and 443 open,
                                // 5432 for 10.0.0.0/8; sshd listens on 22 and 8080, nothing on 443
                                events.push('firewall:read')
                                stream.write([
                                    '@@dari-firewall 1', `@@uid ${TEST_UID}`, '@@ssh 127.0.0.1 50000 127.0.0.1 22', '@@has ufw', '@@ufwconf yes',
                                    '@@out ufw sudo 0', 'Status: active', 'Logging: on (low)', 'Default: deny (incoming), allow (outgoing), disabled (routed)',
                                    'New profiles: skip', '', 'To                         Action      From', '--                         ------      ----',
                                    '22/tcp                     ALLOW IN    Anywhere', '443/tcp                    ALLOW IN    Anywhere',
                                    '5432/tcp                   ALLOW IN    10.0.0.0/8',
                                    '@@out ufwnum sudo 0', 'Status: active', '', '     To                         Action      From', '     --                         ------      ----',
                                    '[ 1] 22/tcp                     ALLOW IN    Anywhere', '[ 2] 443/tcp                    ALLOW IN    Anywhere',
                                    '[ 3] 5432/tcp                   ALLOW IN    10.0.0.0/8', '@@end',
                                    '@@dari-ports 1', `@@uid ${TEST_UID}`, '@@tcp', '  sl  local_address rem_address   st',
                                    '   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 900 1',
                                    '   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 901 1',
                                    '@@tcp6', '@@sockets', '@@procs', '@@users', '0 root', '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-authkeys-write')) {
                                // the authorized_keys write script: refuses when the file is not what was read, else keeps a backup
                                const unquote = (name: string): string => new RegExp(`^${name}='((?:[^']|'\\\\'')*)'`, 'm').exec(script)?.[1].replace(/'\\''/g, "'") ?? ''
                                const file = unquote('F')
                                const m = /^\/home\/tester\/\.ssh\/(authorized_keys2?)$/.exec(file)
                                const expected = /^ES=(\S+);/m.exec(script)?.[1]
                                const files = authKeys.files.tester
                                const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
                                if (m && authKeys.changeBeforeWrite !== undefined) {
                                    files[m[1]] = authKeys.changeBeforeWrite
                                    authKeys.changeBeforeWrite = undefined
                                }
                                let result: string
                                if (!m) {
                                    result = 'failed temp'
                                } else if (files[m[1]] === undefined ? expected !== '-' : expected !== sha(files[m[1]])) {
                                    result = 'changed'
                                } else {
                                    if (files[m[1]] !== undefined) {
                                        files[m[1] + '.dari-bak'] = files[m[1]]
                                    }
                                    files[m[1]] = unquote('N')
                                    result = `ok sha256 ${sha(files[m[1]])}`
                                }
                                events.push(`authkeys:write:${result.split(' ')[0]}`)
                                stream.write(`@@dari-authkeys-write 1\n@@result ${result}\n`)
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-authkeys')) {
                                // like Debian as "tester" with NOPASSWD sudo: other accounts' keys through sudo -n
                                const user = /^T='([^']*)'/m.exec(script)?.[1] || 'tester'
                                const nonce = /^N='([^']*)'/m.exec(script)?.[1] ?? ''
                                events.push(`authkeys:read:${user}`)
                                const files = authKeys.files[user]
                                const out = ['@@dari-authkeys 1', '@@user tester', `@@uid ${TEST_UID}`]
                                if (!files) {
                                    out.push(`@@nouser ${user}`, '@@end', '')
                                } else {
                                    out.push(`@@target ${user}`, `@@home /home/${user}`, '@@sshdfile /etc/ssh/sshd_config', ...authKeys.sshd.map(l => `@@sshd /etc/ssh/sshd_config\t${l}`),
                                        user === 'tester' ? '@@via self' : '@@via sudo')
                                    for (const name of ['authorized_keys', 'authorized_keys2']) {
                                        const text = files[name]
                                        out.push(text === undefined ? `@@file ${name} missing` : `@@file ${name} ok 600 1000 1000 0 1\n${text}\n@@end-${nonce}`)
                                    }
                                    out.push('@@end', '')
                                }
                                stream.write(out.join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-accounts')) {
                                // like Debian 12 as an account with NOPASSWD: ALL: shadow, sudoers and keys through sudo -n
                                events.push('accounts:read')
                                stream.write([
                                    '@@dari-accounts 1', `@@uid ${TEST_UID}`, '@@user tester', '@@now 1794792650', '@@tz +0000', '@@uid_min 1000', '@@uid_max 60000', '@@source getent',
                                    '@@passwd', 'root:x:0:0:root:/root:/bin/bash', 'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin', 'sshd:x:101:65534::/run/sshd:/usr/sbin/nologin',
                                    'postgres:x:999:997::/var/lib/postgresql:/bin/bash', `tester:x:${TEST_UID}:1000:Test User,,,:/home/tester:/bin/bash`,
                                    'alice:x:1002:1002::/home/alice:/bin/bash', 'locked:x:1003:1003::/home/locked:/bin/bash', 'ldapuser:x:50001:100::/home/ldapuser:/bin/bash',
                                    '@@local', 'root', 'daemon', 'sshd', 'postgres', 'tester', 'alice', 'locked',
                                    '@@group', 'root:x:0:', 'sudo:x:27:alice', 'users:x:100:', 'postgres:x:997:', 'tester:x:1000:', 'alice:x:1002:', 'locked:x:1003:',
                                    '@@access sudo',
                                    '@@shadow', 'root:nopassword:20761:0:99999:7::', 'daemon:nopassword:20761:0:99999:7::', 'sshd:nopassword:20772:::::', 'postgres:nopassword:20773:::::',
                                    'tester:set:20772:0:99999:7::', 'alice:set:20773:0:99999:7::', 'locked:locked:20773:0:99999:7::',
                                    '@@sudoers', '/etc/sudoers\troot\tALL=(ALL:ALL) ALL', '/etc/sudoers\t%sudo\tALL=(ALL:ALL) ALL', '/etc/sudoers.d/tester\ttester ALL=(ALL) NOPASSWD: ALL',
                                    '@@mysudo', 'User tester may run the following commands on e2e-box:', '    (ALL) NOPASSWD: ALL',
                                    '@@lastlog lastlog', '@@logins', 'Username         Port     From                                       Latest',
                                    'alice            pts/0    172.17.0.1                                Mon Nov 16 01:26:05 +0000 2026',
                                    '@@last', 'alice    pts/0        172.17.0.1       Mon Nov 16 01:26:05 2026 - Mon Nov 16 01:26:07 2026  (00:00)',
                                    '@@keysvia sudo', '@@keys', 'root\t0', 'postgres\t0', 'tester\t1', 'tester\tfp\t256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM tester@pc (ED25519)',
                                    'alice\t0', 'locked\t2', 'ldapuser\t0',
                                    '@@tools useradd usermod chage gpasswd passwd adduser',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-net')) {
                                // like Debian 12 with iproute2 behind systemd-resolved's stub
                                events.push('net:read')
                                stream.write([
                                    '@@dari-net 1', `@@uid ${TEST_UID}`, '@@hostname e2e-box', '@@conn 172.17.0.1 50122 10.0.0.5 22',
                                    '@@ipj', JSON.stringify([
                                        { ifname: 'lo', flags: ['LOOPBACK', 'UP'], mtu: 65536, operstate: 'UNKNOWN', link_type: 'loopback', address: '00:00:00:00:00:00', addr_info: [{ family: 'inet', local: '127.0.0.1', prefixlen: 8, scope: 'host' }] },
                                        { ifname: 'ens3', flags: ['BROADCAST', 'UP'], mtu: 1500, operstate: 'UP', link_type: 'ether', address: '52:54:00:12:34:56', addr_info: [{ family: 'inet', local: '10.0.0.5', prefixlen: 24, scope: 'global' }, { family: 'inet6', local: '2001:db8::5', prefixlen: 64, scope: 'global' }] },
                                    ]),
                                    '@@dev', '  ens3: 123456 10 0 0 0 0 0 0 654321 8 0 0 0 0 0 0', '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
                                    '@@iproute', 'default via 10.0.0.1 dev ens3 proto dhcp src 10.0.0.5 metric 100', '10.0.0.0/24 dev ens3 proto kernel scope link src 10.0.0.5',
                                    '@@iproute6', 'default via fe80::1 dev ens3 proto ra metric 1024 pref medium',
                                    '@@resolvlink ../run/systemd/resolve/stub-resolv.conf', '@@resolv', 'nameserver 127.0.0.53', 'options edns0 trust-ad', 'search corp.example',
                                    '@@upstream', 'nameserver 10.0.0.2', 'nameserver 10.0.0.3', 'search corp.example',
                                    '@@hosts', '127.0.0.1 localhost', '10.0.0.5 e2e-box', '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-reach')) {
                                // the target arrives as H='…'; db.internal answers, closed.internal refuses, other names do not resolve
                                const host = /^H='([^']*)'/m.exec(script)?.[1] ?? ''
                                events.push(`reach:${host}`)
                                const head = ['@@dari-reach 1', '@@tools bash perl timeout getent', '@@resolver getent']
                                const known = host === 'db.internal' || host === 'closed.internal'
                                stream.write([
                                    ...head, `@@rrc ${known ? 0 : 2}`, '@@addrs', ...known ? ['10.0.0.20      STREAM ' + host] : [],
                                    ...known ? ['@@method bash', '@@t0 1794761907478313378 659.75', `@@rc ${host === 'db.internal' ? 0 : 1}`, '@@t1 1794761907490313378 659.76', '@@out',
                                        ...host === 'db.internal' ? [] : ['dari: connect: Connection refused', `dari: line 1: /dev/tcp/${host}/5432: Connection refused`]] : [],
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-ports')) {
                                // like /proc/net/tcp: sshd of root on 0.0.0.0:22 (program hidden), the test ports on 127.0.0.1
                                events.push('ports:list')
                                const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0')
                                stream.write([
                                    '@@dari-ports 1', `@@uid ${TEST_UID}`, '@@tcp', '  sl  local_address rem_address   st',
                                    '   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 900 1',
                                    ...listeningPorts.map((p, i) => `   ${i + 1}: 0100007F:${hex(p)} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${TEST_UID}        0 ${1000 + i} 1`),
                                    '@@tcp6', '@@sockets', ...listeningPorts.map((_p, i) => `${4242 + i} ${1000 + i}`),
                                    '@@procs', ...listeningPorts.map((_p, i) => `${4242 + i} node node server.js --port ${listeningPorts[i]}`),
                                    '@@users', '0 root', `${TEST_UID} tester`, '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-timers')) {
                                // like systemd 252: backup waits for 03:00, broken's last run failed, spare is disabled (not loaded)
                                events.push(`timers:list${script.includes('sudo -n systemctl') ? ':sudo' : ''}`)
                                stream.write([
                                    '@@dari-timers 1', `@@uid ${TEST_UID}`, '@@list',
                                    'NEXT                        LEFT       LAST                        PASSED   UNIT         ACTIVATES',
                                    'Mon 2026-11-16 00:10:00 UTC 2h left    Sun 2026-11-15 22:10:00 UTC 3min ago broken.timer broken.service',
                                    'Mon 2026-11-16 03:00:00 UTC 5h left    Sun 2026-11-15 03:00:00 UTC 19h ago  backup.timer backup.service',
                                    'Tue 2026-11-17 00:00:00 UTC 1 day left -                           -        locked.timer locked.service',
                                    '', '3 timers listed.', '@@list-exit 0',
                                    '@@files', 'backup.timer enabled enabled', 'broken.timer enabled enabled', 'locked.timer enabled enabled', 'spare.timer disabled enabled',
                                    '@@show',
                                    'Unit=backup.service', 'TimersCalendar={ OnCalendar=*-*-* 03:00:00 ; next_elapse=Mon 2026-11-16 03:00:00 UTC }', 'Persistent=yes',
                                    'Id=backup.timer', 'Description=Nightly backup', 'LoadState=loaded', 'ActiveState=active', 'SubState=waiting', 'UnitFileState=enabled', '',
                                    'Unit=broken.service', 'TimersMonotonic={ OnUnitActiveUSec=2h ; next_elapse=0 }', 'TimersMonotonic={ OnBootUSec=5min ; next_elapse=0 }',
                                    'Persistent=no', 'Id=broken.timer', 'Description=Broken job', 'LoadState=loaded', 'ActiveState=active', 'SubState=waiting', 'UnitFileState=enabled', '',
                                    'Unit=locked.service', 'TimersCalendar={ OnCalendar=*-*-* 00:00:00 ; next_elapse=Tue 2026-11-17 00:00:00 UTC }', 'Persistent=no',
                                    'Id=locked.timer', 'Description=Needs a sudo password', 'LoadState=loaded', 'ActiveState=active', 'SubState=waiting', 'UnitFileState=enabled', '',
                                    'Unit=spare.service', 'TimersCalendar={ OnCalendar=Mon *-*-* 00:00:00 ; next_elapse=(null) }', 'Persistent=no',
                                    'Id=spare.timer', 'Description=Spare', 'LoadState=loaded', 'ActiveState=inactive', 'SubState=dead', 'UnitFileState=disabled',
                                    '@@services',
                                    'Result=success', 'ExecMainStartTimestamp=Sun 2026-11-15 03:00:00 UTC', 'ExecMainExitTimestamp=Sun 2026-11-15 03:04:10 UTC', 'ExecMainStatus=0',
                                    'Id=backup.service', 'Description=Backup', 'ActiveState=inactive', 'SubState=dead', '',
                                    'Result=exit-code', 'ExecMainStartTimestamp=Sun 2026-11-15 22:10:00 UTC', 'ExecMainExitTimestamp=Sun 2026-11-15 22:10:01 UTC', 'ExecMainStatus=2',
                                    'Id=broken.service', 'Description=Broken', 'ActiveState=failed', 'SubState=failed',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-services')) {
                                events.push('services:list')
                                stream.write([
                                    '@@dari-services 1', `@@uid ${TEST_UID}`, '@@units',
                                    'web.service      loaded active running Test web server',
                                    'worker.service   loaded failed failed  Test worker',
                                    'locked.service   loaded active running Needs a sudo password',
                                    '@@units-exit 0', '@@files',
                                    'web.service enabled enabled', 'worker.service enabled enabled', 'spare.service disabled enabled',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-hostdiff-list')) {
                                events.push(`hostdiff:list:${shellVar(script, 'R')}`)
                                stream.write(fakeHostDiffList(root, script))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-hostdiff-hash')) {
                                events.push(`hostdiff:hash:${shellVar(script, 'R')}`)
                                stream.write(fakeHostDiffHash(root, script))
                                finish(0)
                                return
                            }
                            if (script.includes('@@dari-fleet')) {
                                // (before the status fallback: the fleet script contains the status script)
                                // A busy 4-core systemd box with a full /var, a failed unit, a pending reboot and the clock 5 minutes behind
                                events.push(`fleet:${authUser}`)
                                stream.write([
                                    '@@dari-fleet 1', '@@dari-status 1', '@@now', String(Math.floor(Date.now() / 1000) - 300),
                                    '@@host', 'e2e-box', '@@kernel', 'Linux 6.1.0 x86_64', '@@os', 'Test Linux 12',
                                    '@@uptime', '93784.5 100.0', '@@load', '5.20 3.00 2.00 3/180 99',
                                    '@@cpu', 'cpu  100 0 100 1000 0 0 0 0', 'cpu0 1 0 0 0', 'cpu1 1 0 0 0', 'cpu2 1 0 0 0', 'cpu3 1 0 0 0',
                                    '@@mem', 'MemTotal: 2000000 kB', 'MemAvailable: 500000 kB', 'SwapTotal: 1000000 kB', 'SwapFree: 900000 kB',
                                    '@@page', '4096',
                                    '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on',
                                    '/dev/vda1 10000000 4000000 6000000 40% /', '/dev/vdb1 1000000 930000 70000 93% /var',
                                    '@@init', 'systemd',
                                    '@@failed', 'backup.service loaded failed failed Nightly backup', '#rc 0',
                                    '@@reboot', 'file /var/run/reboot-required', 'pkg linux-image-6.1.0-20-amd64',
                                    '@@end', '',
                                ].join('\n'))
                                finish(0)
                                return
                            }
                            if (!script.includes('@@dari-status')) {
                                finish(1)
                                return
                            }
                            statusCalls++
                            events.push(script.includes('@@proc') ? 'status:full' : 'status:brief')
                            const busy = statusCalls * 60
                            stream.write([
                                '@@dari-status 1', '@@host', 'e2e-box', '@@kernel', 'Linux 6.1.0 x86_64', '@@os', 'Test Linux',
                                '@@uptime', '3700.5 100.0', '@@load', '0.10 0.20 0.30 1/42 99',
                                '@@cpu', `cpu  ${busy} 0 0 ${statusCalls * 40} 0 0 0 0`, 'cpu0 0 0 0 0 0 0 0 0',
                                '@@mem', 'MemTotal: 2000000 kB', 'MemAvailable: 1500000 kB', 'SwapTotal: 0 kB', 'SwapFree: 0 kB',
                                '@@page', '4096',
                                '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/vda1 10000000 4000000 6000000 40% /',
                                '@@proc', `1 (init) S 0 1 1 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 1 1000 200 0`,
                                `7 (worker <b>x</b>) R 1 7 7 0 -1 0 0 0 0 0 ${busy} 0 0 0 20 0 1 0 1 1000 900 0`,
                                '@@end', '',
                            ].join('\n'))
                            finish(0)
                        })
                    } else if (handleTarExec(info.command, stream, p => toFsPath(root, p), tar, events)) {
                        // archive transfers: handled by the fake tar
                    } else if (cmd === 'test:hang') {
                        for (const ev of ['close', 'end', 'eof', 'finish']) {
                            stream.on(ev, () => events.push(`exec:hang:${ev}`))
                        }
                    } else {
                        stream.stderr.write(`sh: ${cmd}: not found
`)
                        finish(127)
                    }
                })
                // Agent forwarding: like sshd, open an auth-agent channel back to the client and talk to
                // the forwarded agent. ssh2's Server has no public API for this channel type, so use the
                // same internals as its openChannel() (test-only).
                session.on('auth-agent', acceptAgent => {
                    acceptAgent?.()
                    events.push('auth-agent-req')
                    const conn = client as unknown as {
                        _chanMgr: { add(cb: unknown): number }
                        _protocol: { openssh_authAgent(chan: number, window: number, packet: number): void }
                    }
                    const wrapper = Object.assign((err: Error | undefined, ch: import('ssh2').ServerChannel) => {
                        if (err) {
                            events.push(`agent-channel-error:${err.message}`)
                            return
                        }
                        let got = ''
                        ch.on('data', (d: Buffer) => {
                            got += d.toString()
                            events.push(`agent-reply:${got}`)
                        })
                        ch.write('PING-FROM-SERVER')
                    }, { type: 'auth-agent@openssh.com' })
                    setTimeout(() => {
                        const local = conn._chanMgr.add(wrapper)
                        conn._protocol.openssh_authAgent(local, 2 * 1024 * 1024, 32768)
                    }, 50)
                })
            })
        })
        client.on('error', () => undefined)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port

    return {
        port,
        root,
        hostKeyPublic: hostKey.public,
        clientKey,
        encryptedClientKey,
        events,
        listeningPorts,
        crontab,
        certs,
        tar,
        authKeys,
        web,
        idents,
        envs,
        close: async () => {
            for (const c of connections) {
                c.end()
            }
            await new Promise<void>(resolve => server.close(() => resolve()))
            fs.rmSync(root, { recursive: true, force: true })
        },
    }
}
