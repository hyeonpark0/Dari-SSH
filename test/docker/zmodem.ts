/**
 * ZModem in an SSH terminal against real lrzsz (scenario 35): starts its own containers
 *   - zmodem-debian (2395): image zmodem-debian:test = sshtool-systemd + lrzsz (built here when missing;
 *     test images may install anything — the extension never installs on a server), account ops
 *   - zmodem-alpine (2396): dari-openssh:test, no lrzsz (sz / rz not found)
 * and drives a shell with a PTY the way the extension's pty does: the output goes through
 * ZmodemDetector, a detected start hands the channel to ZmodemReceiver / ZmodemSender.
 *   - sz -- (what the extension types): binary, every byte value, a Korean name with a space, an empty file
 *   - rz: three files, one already on the server (rz refuses it — never overwritten)
 *   - rz while the user takes 15 s in the file picker (rz repeats ZRINIT every 10 s)
 *   - cancelling sz and rz in the middle: the abort reaches lrzsz (no sz / rz left), the shell works again
 *   - sz of a missing file, and a server without lrzsz: nothing happens
 *   - time for 20 MB each way
 * Needs Docker and the image sshtool-systemd (see README.md):
 *   npm run test:zmodem
 */
import { spawnSync } from 'child_process'
import * as crypto from 'crypto'
import { Client, ClientChannel } from 'ssh2'
import { ZmodemDetector, ZmodemStart } from '../../src/terminal/zmodem'
import { FileSink, FileSource, SessionOptions, TransferResult, ZmodemReceiver, ZmodemSender } from '../../src/terminal/zmodemSession'

const PASSWORD = 'testpass'
const DEBIAN = { name: 'zmodem-debian', port: 2395, user: 'ops', image: 'zmodem-debian:test' }
const ALPINE = { name: 'zmodem-alpine', port: 2396, user: 'subroot', image: 'dari-openssh:test' }
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }
const ESC = String.fromCharCode(27)
/** Color and cursor codes */
const ANSI = new RegExp(ESC + '[[][0-9;?]*[A-Za-z]', 'g')
const BEL = String.fromCharCode(7)
/** Window title (OSC … BEL) */
const OSC = new RegExp(ESC + '[\\]][^' + BEL + ']*' + BEL, 'g')
/** Terminal text without color, cursor and title codes */
const plain = (text: string): string => text.replace(OSC, '').replace(ANSI, '').split(BEL).join('')
/** Control characters other than CR, LF, tab, BEL, BS and ESC: bytes of a transfer that reached the terminal */
const CONTROL = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(6) + String.fromCharCode(14) + '-' + String.fromCharCode(26) + String.fromCharCode(28) + '-' + String.fromCharCode(31) + ']')
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')

function docker (...args: string[]): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

function connect (port: number, username: string): Promise<Client> {
    return new Promise((resolve, reject) => {
        const c = new Client()
        c.on('ready', () => resolve(c))
        c.on('error', reject)
        c.connect({ host: '127.0.0.1', port, username, password: PASSWORD, tryKeyboard: false, readyTimeout: 20000 })
    })
}

async function waitForSsh (port: number, user: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            (await connect(port, user)).end()
            return
        } catch {
            await sleep(500)
        }
    }
    throw new Error(`no SSH on port ${port}`)
}

async function exec (c: Client, command: string): Promise<string> {
    return new Promise((resolve, reject) => c.exec(command, (err, ch) => {
        if (err) {
            reject(err)
            return
        }
        let out = ''
        ch.on('data', (d: Buffer) => (out += d.toString('utf8')))
        ch.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
        ch.on('close', () => resolve(out))
    }))
}

let failed = 0
const lines: string[] = []
function report (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    const text = `${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`
    lines.push(`${title}: ${text}`)
    console.log(`\n### ${title}\n${text}`)
}

interface Ended {
    result: TransferResult
    rest: string
    started: ZmodemStart
}

type Starter = (start: ZmodemStart, opts: SessionOptions) => { feed (d: Buffer): void, cancel (): void }

/** A shell with a PTY, its output routed like src/terminal/sshPty.ts does */
class Term {
    text = ''
    private detector = new ZmodemDetector()
    private session?: { feed (d: Buffer): void, cancel (): void }
    private starter?: Starter
    private ended?: (e: Ended) => void

    constructor (readonly ch: ClientChannel) {
        ch.on('data', (d: Buffer) => this.onData(d))
    }

    static async open (c: Client): Promise<Term> {
        const ch = await new Promise<ClientChannel>((resolve, reject) => c.shell({ term: 'xterm-256color', cols: 160, rows: 40 }, (err, s) => (err ? reject(err) : resolve(s))))
        const term = new Term(ch)
        await term.waitFor(/[$#] $/)
        return term
    }

    private onData (d: Buffer): void {
        if (this.session) {
            this.session.feed(d)
            return
        }
        const found = this.detector.feed(d)
        this.text += found.before.toString('utf8')
        if (found.start) {
            const start = found.start
            const starter = this.starter
            if (!starter) {
                this.text += `[unexpected ZModem start: ${start.kind}]`
                this.text += Buffer.concat([start.raw, start.rest]).toString('latin1')
                return
            }
            this.starter = undefined
            const opts: SessionOptions = {
                io: { write: data => this.ch.write(data), whenWritable: () => new Promise<void>(r => this.ch.once('drain', () => r())) },
                onEnd: (result, rest) => {
                    this.session = undefined
                    this.ended?.({ result, rest: rest.toString('utf8'), started: start })
                    if (rest.length) {
                        this.onData(rest)
                    }
                },
            }
            this.session = starter(start, opts)
            if (start.rest.length) {
                this.session.feed(start.rest)
            }
        }
    }

    get transferring (): boolean {
        return !!this.session
    }

    cancel (): void {
        this.session?.cancel()
    }

    type (s: string): void {
        this.ch.write(s)
    }

    /** Types a command and waits for the transfer it starts */
    run (command: string, starter: Starter): Promise<Ended> {
        this.starter = starter
        const ended = new Promise<Ended>(resolve => (this.ended = resolve))
        this.type(command + '\r')
        return ended
    }

    async waitFor (re: RegExp, timeoutMs = 15000, from = 0): Promise<string> {
        const until = Date.now() + timeoutMs
        while (!re.test(plain(this.text.slice(from)))) {
            if (Date.now() > until) {
                throw new Error(`timed out waiting for ${re} in ${JSON.stringify(this.text.slice(-300))}`)
            }
            await sleep(50)
        }
        return plain(this.text.slice(from))
    }

    /** Runs a shell command and returns its output (between markers) */
    async shell (command: string): Promise<string> {
        const tag = crypto.randomBytes(4).toString('hex')
        const from = this.text.length
        this.type(`echo B${tag}; ${command}; echo E${tag}\r`)
        const out = await this.waitFor(new RegExp(`[\\r\\n]E${tag}\\r?\\n`), 30000, from)
        const m = new RegExp(`[\\r\\n]B${tag}\\r?\\n([\\s\\S]*?)E${tag}`).exec(out)
        return m ? m[1] : ''
    }
}

function receiveInto (files: Map<string, Buffer>, opts?: { cancelAfterBytes?: number, term?: Term }): Starter {
    return (start, o) => {
        if (start.kind !== 'receive') {
            throw new Error(`expected sz, got ${start.kind}`)
        }
        let cancelled = false
        const r = new ZmodemReceiver({
            ...o,
            progress: p => {
                if (opts?.cancelAfterBytes && !cancelled && p.bytes >= opts.cancelAfterBytes) {
                    cancelled = true
                    setImmediate(() => opts.term!.cancel())
                }
            },
        }, {
            open: async offer => {
                const chunks: Buffer[] = []
                const sink: FileSink = {
                    write: c => void chunks.push(Buffer.from(c)),
                    close: async () => void files.set(offer.name, Buffer.concat(chunks)),
                    abort: async () => void files.set(`aborted:${offer.name}`, Buffer.concat(chunks)),
                }
                return sink
            },
        })
        r.start()
        return r
    }
}

function sendFiles (sources: [string, Buffer][], opts?: { delayMs?: number, cancelAfterBytes?: number, term?: Term }): Starter {
    return (start, o) => {
        if (start.kind !== 'send') {
            throw new Error(`expected rz, got ${start.kind}`)
        }
        let cancelled = false
        const s = new ZmodemSender({
            ...o,
            progress: p => {
                if (opts?.cancelAfterBytes && !cancelled && p.bytes >= opts.cancelAfterBytes) {
                    cancelled = true
                    setImmediate(() => opts.term!.cancel())
                }
            },
        }, start.header)
        const files: FileSource[] = sources.map(([name, data]) => ({ name, size: data.length, mtime: new Date(1700000000000), read: async (off, len) => data.subarray(off, off + len) }))
        setTimeout(() => void s.run(files), opts?.delayMs ?? 0)
        return s
    }
}

const fmt = (ms: number): string => `${(ms / 1000).toFixed(2)} s`
const mbps = (bytes: number, ms: number): string => `${(bytes / 1048576 / (ms / 1000)).toFixed(1)} MB/s`

async function debianScenario (): Promise<void> {
    const c = await connect(DEBIAN.port, DEBIAN.user)
    try {
        const version = (await exec(c, 'sz --version 2>&1 | head -1')).trim()
        console.log(`lrzsz: ${version}`)
        const term = await Term.open(c)
        await term.shell('mkdir -p ~/zm && cd ~/zm')

        // a. sz -- with the names quoted as the extension types them
        {
            const big = crypto.randomBytes(5 * 1024 * 1024)
            const every = Buffer.from(Array.from({ length: 256 * 64 }, (_, i) => i & 255))
            const korean = Buffer.from('안녕하세요\r\n\x18\x11\x13 zmodem\n')
            await new Promise<void>((resolve, reject) => c.sftp((err, sftp) => {
                if (err) {
                    reject(err)
                    return
                }
                let left = 4
                const put = (p: string, b: Buffer): void => sftp.writeFile(p, b, e => (e ? reject(e) : --left === 0 && resolve()))
                put('zm/big.bin', big)
                put('zm/every.bin', every)
                put('zm/한글 이름.txt', korean)
                put('zm/empty.txt', Buffer.alloc(0))
            }))
            const got = new Map<string, Buffer>()
            const from = term.text.length
            const t0 = Date.now()
            const e = await term.run(`sz -- 'big.bin' 'every.bin' '한글 이름.txt' 'empty.txt'`, receiveInto(got))
            const ms = Date.now() - t0
            const shown = term.text.slice(from)
            await term.waitFor(/[$#] $/, 5000, from)
            const after = await term.shell('echo shell-ok')
            report('35a. sz -- (따옴표 이름 4개)', [
                e.result.status !== 'done' && `status ${e.result.status} ${e.result.error ?? ''}`,
                !got.get('big.bin')?.equals(big) && 'big.bin',
                !got.get('every.bin')?.equals(every) && 'every.bin',
                !got.get('한글 이름.txt')?.equals(korean) && '한글 이름.txt',
                got.get('empty.txt')?.length !== 0 && 'empty.txt',
                after.trim() !== 'shell-ok' && `shell after: ${JSON.stringify(after)}`,
                CONTROL.test(shown.split(ESC).join('')) && `control bytes in the terminal: ${JSON.stringify(shown.slice(0, 200))}`,
            ], `${version}, 5 MB + 16 KB (바이트 0~255) + 한글 이름 + 빈 파일 → sha256 같음, ${fmt(ms)}, 터미널에는 ${JSON.stringify(shown.replace(ANSI, '').trim().slice(0, 80))}`)
        }

        // b. rz: one file is already on the server
        {
            await term.shell(`printf old > exists.txt`)
            const up1 = crypto.randomBytes(3 * 1024 * 1024)
            const up2 = Buffer.from('공백 있는 이름\r\n')
            const t0 = Date.now()
            const e = await term.run('rz', sendFiles([['up1.bin', up1], ['공백 이름.txt', up2], ['exists.txt', Buffer.from('new')]]))
            const ms = Date.now() - t0
            await term.waitFor(/[$#] $/, 5000)
            const sums = await exec(c, `cd ~/zm && sha256sum up1.bin '공백 이름.txt' && cat exists.txt`)
            report('35b. rz (서버에 있는 파일 하나)', [
                e.result.status !== 'done' && `status ${e.result.status} ${e.result.error ?? ''}`,
                !sums.includes(`${sha(up1)}  up1.bin`) && 'up1.bin',
                !sums.includes(`${sha(up2)}  공백 이름.txt`) && '공백 이름.txt',
                !sums.trim().endsWith('old') && 'exists.txt overwritten',
                JSON.stringify(e.result.files.map(f => f.status)) !== '["done","done","skipped"]' && `statuses ${e.result.files.map(f => f.status)}`,
            ], `3 MB + 한글 이름 → sha256 같음, exists.txt 는 rz 가 거부 (ZSKIP, 내용 그대로 "old"), ${fmt(ms)}`)
        }

        // c. the user takes 15 s to pick files: the sender waits for rz's next ZRINIT
        {
            const data = crypto.randomBytes(100000)
            const t0 = Date.now()
            const e = await term.run('rz', sendFiles([['late.bin', data]], { delayMs: 15000 }))
            const ms = Date.now() - t0
            await term.waitFor(/[$#] $/, 5000)
            const sums = await exec(c, 'cd ~/zm && sha256sum late.bin')
            report('35c. rz, 파일 고르는 데 15초', [
                e.result.status !== 'done' && `status ${e.result.status} ${e.result.error ?? ''}`,
                !sums.includes(sha(data)) && 'late.bin',
            ], `15초 뒤 보냄 → 다음 ZRINIT 를 기다렸다 보내서 성공 (${fmt(ms)})`)
        }

        // d. cancel sz in the middle
        {
            await exec(c, 'head -c 60000000 /dev/urandom > ~/zm/huge.bin')
            const got = new Map<string, Buffer>()
            const from = term.text.length
            const t0 = Date.now()
            const e = await term.run('sz -- huge.bin', receiveInto(got, { cancelAfterBytes: 3 * 1024 * 1024, term }))
            const ms = Date.now() - t0
            await term.waitFor(/[$#] $/, 10000, from)
            const after = await term.shell('echo shell-ok; pgrep -c -x sz || true')
            const shown = term.text.slice(from)
            report('35d. sz 도중 취소', [
                e.result.status !== 'cancelled' && `status ${e.result.status}`,
                !got.has('aborted:huge.bin') && 'partial file not aborted',
                !/shell-ok\r?\n0/.test(after) && `after: ${JSON.stringify(after)}`,
            ], `${(e.result.bytes / 1048576).toFixed(1)} MB 받은 뒤 취소 → ${fmt(ms)} 뒤 끝, 서버의 sz 0개, 셸 다시 됨, 취소 뒤 터미널 ${JSON.stringify(e.rest.replace(ANSI, '').trim().slice(0, 80))} (전체 ${shown.length}자)`)
        }

        // e. cancel rz in the middle
        {
            const data = crypto.randomBytes(60 * 1024 * 1024)
            const from = term.text.length
            const e = await term.run('rz', sendFiles([['cancelled.bin', data]], { cancelAfterBytes: 3 * 1024 * 1024, term }))
            await term.waitFor(/[$#] $/, 10000, from)
            const after = await term.shell('echo shell-ok; pgrep -c -x rz || true; ls -l cancelled.bin 2>&1 | wc -l')
            report('35e. rz 도중 취소', [
                e.result.status !== 'cancelled' && `status ${e.result.status}`,
                !/shell-ok\r?\n0\r?\n/.test(after) && `after: ${JSON.stringify(after)}`,
            ], `${(e.result.bytes / 1048576).toFixed(1)} MB 보낸 뒤 취소 → 서버의 rz 0개, 셸 다시 됨 (lrzsz 가 남긴 부분 파일: ${/\n1\r?\n?$/.test(after.trim() + '\n') ? '있음' : '없음'})`)
        }

        // f. sz of a missing file
        {
            const got = new Map<string, Buffer>()
            const from = term.text.length
            let started = false
            const ended = term.run('sz -- no-such-file', (start, o) => {
                started = true
                return receiveInto(got)(start, o)
            })
            const result = await Promise.race([ended, sleep(8000).then(() => undefined)])
            await term.waitFor(/[$#] $/, 10000, from)
            const shown = term.text.slice(from).replace(ANSI, '')
            report('35f. 없는 파일 sz', [
                result && result.result.files.length > 0 && 'files',
                term.transferring && 'still transferring',
                /command not found/.test(shown) && 'ZRINIT was typed into the shell',
            ], started
                ? `sz 가 세션을 열고 파일 없이 끝냄 → ${result?.result.status}, 파일 0개, 터미널 ${JSON.stringify(shown.trim().slice(0, 100))}`
                : `세션 없음, 터미널 ${JSON.stringify(shown.trim().slice(0, 100))}`)
        }

        // g. time for 20 MB each way
        {
            const data = crypto.randomBytes(20 * 1024 * 1024)
            const t0 = Date.now()
            const up = await term.run('rz', sendFiles([['speed.bin', data]]))
            const upMs = Date.now() - t0
            await term.waitFor(/[$#] $/, 5000)
            await term.shell('mv speed.bin speed-down.bin')
            const got = new Map<string, Buffer>()
            const t1 = Date.now()
            const down = await term.run('sz -- speed-down.bin', receiveInto(got))
            const downMs = Date.now() - t1
            await term.waitFor(/[$#] $/, 5000)
            report('35g. 20 MB 시간', [
                up.result.status !== 'done' && 'up',
                down.result.status !== 'done' && 'down',
                !got.get('speed-down.bin')?.equals(data) && 'content',
            ], `rz 올리기 ${fmt(upMs)} (${mbps(data.length, upMs)}), sz 내려받기 ${fmt(downMs)} (${mbps(data.length, downMs)})`)
        }
        await exec(c, 'rm -rf ~/zm')
        term.ch.close()
    } finally {
        c.end()
    }
}

async function alpineScenario (): Promise<void> {
    const c = await connect(ALPINE.port, ALPINE.user)
    try {
        const term = await Term.open(c)
        let started = false
        const from = term.text.length
        void term.run('sz -- hello.txt', () => {
            started = true
            throw new Error('no session expected')
        })
        await term.waitFor(/not found/, 10000, from)
        void term.run('rz', () => {
            started = true
            throw new Error('no session expected')
        })
        await term.waitFor(/not found[\s\S]*not found/, 10000, from)
        await sleep(1000)
        const shown = term.text.slice(from).replace(ANSI, '').replace(/\r/g, '')
        report('35h. lrzsz 없는 서버 (Alpine)', [started && 'a session started', term.transferring && 'transferring'],
            `셸이 ${JSON.stringify(shown.split('\n').filter(l => /not found/.test(l)).join(' / '))} → 아무 일도 없음 (설치하지 않음)`)
        term.ch.close()
    } finally {
        c.end()
    }
}

async function main (): Promise<void> {
    for (const s of [DEBIAN, ALPINE]) {
        spawnSync('docker', ['rm', '-f', s.name], { env })
    }
    if (spawnSync('docker', ['image', 'inspect', DEBIAN.image], { env }).status !== 0) {
        console.log(`building ${DEBIAN.image} (sshtool-systemd + lrzsz)…`)
        const r = spawnSync('docker', ['build', '-t', DEBIAN.image, '-'], {
            env,
            input: 'FROM sshtool-systemd\nRUN apt-get update && apt-get install -y --no-install-recommends lrzsz && rm -rf /var/lib/apt/lists/*\n',
            encoding: 'utf8',
        })
        if (r.status !== 0) {
            throw new Error(`docker build: ${r.stderr}`)
        }
    }
    try {
        docker('run', '-d', '--name', DEBIAN.name, '-p', `127.0.0.1:${DEBIAN.port}:22`, '--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', DEBIAN.image)
        docker('run', '-d', '--name', ALPINE.name, '-p', `127.0.0.1:${ALPINE.port}:22`, ALPINE.image)
        await waitForSsh(DEBIAN.port, DEBIAN.user)
        await waitForSsh(ALPINE.port, ALPINE.user)
        await debianScenario()
        await alpineScenario()
        console.log(`\n${lines.join('\n')}`)
    } finally {
        for (const s of [DEBIAN, ALPINE]) {
            spawnSync('docker', ['rm', '-f', s.name], { env })
        }
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
