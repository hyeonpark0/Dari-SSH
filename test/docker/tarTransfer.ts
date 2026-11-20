/**
 * Archive transfers on real servers (scenario 31): starts its own containers (tarxfer-*, host ports
 * 2350-2351, a 1 MB tmpfs at /mnt/small), then with the server's own tar:
 *   - Debian 12 (sshtool-systemd): GNU tar 1.34 + gzip, as ops
 *   - Alpine (dari-openssh:test): BusyBox 1.36 tar, as subroot
 * uploads a local folder of ~2000 small files (+ long names) as one tar stream and file by file over
 * SFTP, downloads it back both ways (timings compared), saves an archive and checks modes, symlinks
 * and long names that the real tar wrote, sends that archive back (round trip), and checks the
 * errors: full disk, permission denied, no tar on the PATH.
 * Needs Docker and the two images (see README.md):
 *   npm run test:tar
 */
import { spawnSync } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import { Client, ClientChannel, SFTPWrapper } from 'ssh2'
import { TarHeader, TarReader } from '../../src/sftp/tarFormat'
import { downloadArchive, parseTarProbe, TAR_PROBE, TarProbe, TarTransferError, uploadArchive, uploadCommand } from '../../src/sftp/tarTransfer'
import { makeSmallFiles, sftpDownloadFolder, sftpUploadFolder } from '../integration/sftpFolderCopy'

const SERVERS = [
    { name: 'tarxfer-debian', port: 2350, user: 'ops', title: 'Debian 12, GNU tar', image: 'sshtool-systemd', systemd: true },
    { name: 'tarxfer-alpine', port: 2351, user: 'subroot', title: 'Alpine, BusyBox tar', image: 'dari-openssh:test', systemd: false },
]
const PASSWORD = 'testpass'
const FILES = 2000
const LONG_DIR = 'long-' + 'd'.repeat(70) + '/' + 'e'.repeat(70)
const LONG_FILE = 'f'.repeat(110) + '.txt'

const env = { ...process.env, MSYS_NO_PATHCONV: '1' }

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

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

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

function openExec (c: Client): (command: string) => Promise<ClientChannel> {
    return command => new Promise((resolve, reject) => c.exec(command, (err, ch) => (err ? reject(err) : resolve(ch))))
}

async function run (c: Client, command: string, stdin?: Buffer): Promise<{ out: string, err: string, code: number | null }> {
    const ch = await openExec(c)(command)
    return new Promise(resolve => {
        let out = ''
        let err = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString('utf8')
        })
        ch.stderr.on('data', (d: Buffer) => {
            err += d.toString('utf8')
        })
        ch.on('close', (code: number | null) => resolve({ out, err, code }))
        ch.end(stdin)
    })
}

function sftpOf (c: Client): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => c.sftp((err, s) => (err ? reject(err) : resolve(s))))
}

/** path → md5 of every file below `dir` on this computer */
function localHashes (dir: string): Map<string, string> {
    const out = new Map<string, string>()
    const walk = (abs: string, rel: string): void => {
        for (const name of fs.readdirSync(abs)) {
            const p = path.join(abs, name)
            const r = rel ? `${rel}/${name}` : name
            const st = fs.lstatSync(p)
            if (st.isDirectory()) {
                walk(p, r)
            } else if (st.isFile()) {
                out.set(r, crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex'))
            }
        }
    }
    walk(dir, '')
    return out
}

/** path → md5 of every file below `dir` on the server */
async function remoteHashes (c: Client, dir: string): Promise<Map<string, string>> {
    const r = await run(c, `cd '${dir}' && find . -type f -exec md5sum {} +`)
    const out = new Map<string, string>()
    for (const line of r.out.split('\n').filter(Boolean)) {
        const m = /^([0-9a-f]{32})\s+\.\/(.*)$/.exec(line)
        if (m) {
            out.set(m[2], m[1])
        }
    }
    return out
}

function sameMaps (a: Map<string, string>, b: Map<string, string>): string | undefined {
    if (a.size !== b.size) {
        return `${a.size} ≠ ${b.size} files`
    }
    for (const [k, v] of a) {
        if (b.get(k) !== v) {
            return `differs: ${k}`
        }
    }
    return undefined
}

/** mode, type, link target and size of everything below `dir` (sorted), for comparing two trees */
async function remoteListing (c: Client, dir: string): Promise<string> {
    const r = await run(c, `cd '${dir}' && find . -exec stat -c '%N|%F|%a|%s' {} + | LC_ALL=C sort`)
    return r.out
}

let failed = 0
function report (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

async function readArchive (file: string): Promise<TarHeader[]> {
    const headers: TarHeader[] = []
    const reader = new TarReader({ entry: h => { headers.push(h) }, data: () => undefined, endEntry: () => undefined })
    await reader.push(zlib.gunzipSync(fs.readFileSync(file)))
    await reader.end()
    return headers
}

const timings: string[] = []

/** One-way delay of the local proxy: 2 × this is the round trip time */
const DELAY_MS = 10

/** A TCP proxy on this PC that holds every chunk DELAY_MS in each direction (a server farther away) */
function delayProxy (port: number): Promise<net.Server> {
    const server = net.createServer(inbound => {
        const outbound = net.connect(port, '127.0.0.1')
        const forward = (from: net.Socket, to: net.Socket): void => {
            from.on('data', d => setTimeout(() => to.write(d), DELAY_MS))
            from.on('end', () => setTimeout(() => to.end(), DELAY_MS))
            from.on('error', () => to.destroy())
        }
        forward(inbound, outbound)
        forward(outbound, inbound)
    })
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}

/** The same transfers through the delaying proxy (timings only; contents are checked without it) */
async function withLatency (srv: typeof SERVERS[number], home: string, src: string, work: string, tar: TarProbe): Promise<void> {
    const proxy = await delayProxy(srv.port)
    const c = await connect((proxy.address() as net.AddressInfo).port, srv.user)
    try {
        const open = openExec(c)
        const sftp = await sftpOf(c)
        let t0 = Date.now()
        const up = await uploadArchive(open, src, `${home}/lat-tar`, { gzip: tar.gzip })
        const tarUp = Date.now() - t0
        t0 = Date.now()
        const sftpUpFiles = await sftpUploadFolder(sftp, src, `${home}/lat-sftp`)
        const sftpUp = Date.now() - t0
        const down = path.join(work, `${srv.name}-lat-down`)
        fs.mkdirSync(down)
        t0 = Date.now()
        const d = await downloadArchive(open, `${home}/lat-tar/proj`, { gzip: tar.gzip }, { kind: 'extract', dest: down })
        const tarDown = Date.now() - t0
        t0 = Date.now()
        const sftpDownFiles = await sftpDownloadFolder(sftp, `${home}/lat-sftp`, path.join(work, `${srv.name}-lat-sftp-down`))
        const sftpDown = Date.now() - t0
        report(`31. ${srv.title}: 왕복 ${DELAY_MS * 2} ms 지연 (이 PC 의 지연 프록시)`, [
            up.stats.files !== FILES + 1 && `tar 올리기 ${up.stats.files}`, sftpUpFiles !== FILES + 1 && `SFTP 올리기 ${sftpUpFiles}`,
            d.extracted?.files !== FILES + 1 && `tar 받기 ${d.extracted?.files}`, sftpDownFiles !== FILES + 1 && `SFTP 받기 ${sftpDownFiles}`,
        ], `올리기 tar ${tarUp} ms / SFTP ${sftpUp} ms (${(sftpUp / tarUp).toFixed(1)}배), 내려받기 tar ${tarDown} ms / SFTP ${sftpDown} ms (${(sftpDown / tarDown).toFixed(1)}배)`)
        timings.push(`| ${srv.title}, 왕복 ${DELAY_MS * 2} ms | 올리기 | ${tarUp} ms | ${sftpUp} ms | ${(sftpUp / tarUp).toFixed(1)}배 |`)
        timings.push(`| ${srv.title}, 왕복 ${DELAY_MS * 2} ms | 내려받기 | ${tarDown} ms | ${sftpDown} ms | ${(sftpDown / tarDown).toFixed(1)}배 |`)
    } finally {
        c.end()
        proxy.close()
    }
}

async function scenario (srv: typeof SERVERS[number], work: string, src: string): Promise<void> {
    const c = await connect(srv.port, srv.user)
    const open = openExec(c)
    try {
        const home = (await run(c, 'echo $HOME')).out.trim()
        const tar: TarProbe = parseTarProbe((await run(c, TAR_PROBE)).out)
        const noTar = parseTarProbe((await run(c, `PATH=/nonexistent; ${TAR_PROBE}`)).out)
        report(`31. ${srv.title}: tar 찾기`, [
            !tar.tar && 'tar 없음', !tar.gzip && 'gzip 없음', tar.flavor !== (srv.systemd ? 'gnu' : 'busybox') && `종류 ${tar.flavor}`,
            noTar.tar && 'PATH 를 비워도 tar 가 있다고 함',
        ], `tar ${tar.flavor}, gzip ${tar.gzip}; PATH 를 비우면 tar 없음`)

        // upload: tar vs SFTP
        let t0 = Date.now()
        const up = await uploadArchive(open, src, `${home}/up`, { gzip: tar.gzip })
        const tarUp = Date.now() - t0
        const upDiff = sameMaps(localHashes(src), await remoteHashes(c, `${home}/up/proj`))
        const sftp = await sftpOf(c)
        t0 = Date.now()
        const sftpUpFiles = await sftpUploadFolder(sftp, src, `${home}/sftp-proj`)
        const sftpUp = Date.now() - t0
        report(`31. ${srv.title}: 올리기 (tar ${tar.gzip ? '+ gzip' : ''})`, [
            upDiff, up.stats.files !== FILES + 1 && `파일 ${up.stats.files}`, sftpUpFiles !== FILES + 1 && `SFTP 파일 ${sftpUpFiles}`,
        ], `파일 ${up.stats.files}개 (${(up.stats.bytes / 1024).toFixed(0)} KB, SSH 로 ${(up.transferred / 1024).toFixed(0)} KB, 긴 이름 포함) → 서버 md5 모두 같음; tar ${tarUp} ms, SFTP 파일 하나씩 ${sftpUp} ms (${(sftpUp / tarUp).toFixed(1)}배)`)
        timings.push(`| ${srv.title} | 올리기 | ${tarUp} ms | ${sftpUp} ms | ${(sftpUp / tarUp).toFixed(1)}배 |`)

        // what only a server has: modes, symlinks, node_modules
        const p = `${home}/up/proj`
        const prep = await run(c, [
            `cd '${p}'`, 'printf "#!/bin/sh\\necho hi\\n" > run.sh', 'chmod 755 run.sh', 'echo key > secret', 'chmod 600 secret',
            'mkdir -p private && chmod 750 private', 'ln -s run.sh link', 'ln -s /etc/hostname abs-link',
            'mkdir -p node_modules/dep && echo "module.exports = 1" > node_modules/dep/index.js',
        ].join(' && '))
        if (prep.code !== 0) {
            throw new Error(`prepare: ${prep.err}`)
        }

        // download: tar vs SFTP
        const down = path.join(work, `${srv.name}-down`)
        fs.mkdirSync(down)
        t0 = Date.now()
        const d = await downloadArchive(open, p, { gzip: tar.gzip, exclude: ['node_modules'] }, { kind: 'extract', dest: down, exclude: ['node_modules'] })
        const tarDown = Date.now() - t0
        const serverFiles = await remoteHashes(c, p)
        for (const k of [...serverFiles.keys()].filter(k => k.startsWith('node_modules/'))) {
            serverFiles.delete(k)
        }
        const downDiff = sameMaps(serverFiles, localHashes(path.join(down, 'proj')))
        t0 = Date.now()
        const sftpDownFiles = await sftpDownloadFolder(sftp, `${home}/sftp-proj`, path.join(work, `${srv.name}-sftp-down`))
        const sftpDown = Date.now() - t0
        const links = d.extracted!
        report(`31. ${srv.title}: 내려받기 (node_modules 제외)`, [
            downDiff, fs.existsSync(path.join(down, 'proj', 'node_modules')) && 'node_modules 가 받아짐',
            links.symlinks + links.linksNotCreated.length !== 1 && `심볼릭 링크 ${links.symlinks}+${links.linksNotCreated.length}`,
            // SEC-37: /etc/hostname points outside the downloaded folder, so that link is not created
            !links.linksOutside.some(l => l.startsWith('proj/abs-link')) && `폴더 밖 링크 ${links.linksOutside.join(', ')}`,
            d.warnings && `경고 ${d.warnings}`,
        ], `파일 ${links.files}개, SSH 로 ${(d.transferred / 1024).toFixed(0)} KB, md5 모두 같음, 심볼릭 링크 1개 (${links.symlinks ? '만듦' : `이 PC 에서 만들 권한 없음 → 알림: ${links.linksNotCreated.join(', ')}`}), 폴더 밖을 가리키는 abs-link 는 만들지 않음; tar ${tarDown} ms, SFTP 파일 하나씩 ${sftpDown} ms (${sftpDownFiles}개, ${(sftpDown / tarDown).toFixed(1)}배)`)
        timings.push(`| ${srv.title} | 내려받기 | ${tarDown} ms | ${sftpDown} ms | ${(sftpDown / tarDown).toFixed(1)}배 |`)

        await withLatency(srv, home, src, work, tar)

        // the archive the real tar wrote: modes, links, long names
        const file = path.join(work, `${srv.name}.tar.gz`)
        const saved = await downloadArchive(open, p, { gzip: true }, { kind: 'save', file })
        const headers = await readArchive(file)
        const h = (name: string): TarHeader | undefined => headers.find(x => x.path.replace(/\/$/, '') === `proj/${name}`)
        report(`31. ${srv.title}: .tar.gz 로 저장 → 실제 tar 가 쓴 헤더`, [
            h('run.sh')?.mode !== 0o755 && `run.sh ${h('run.sh')?.mode.toString(8)}`,
            h('secret')?.mode !== 0o600 && `secret ${h('secret')?.mode.toString(8)}`,
            h('private')?.mode !== 0o750 && `private ${h('private')?.mode.toString(8)}`,
            (h('link')?.type !== 'symlink' || h('link')?.linkname !== 'run.sh') && 'link',
            h('abs-link')?.linkname !== '/etc/hostname' && 'abs-link',
            !h(`${LONG_DIR}/${LONG_FILE}`) && '긴 이름 없음',
            saved.entries !== headers.length && '항목 수',
        ], `${(fs.statSync(file).size / 1024).toFixed(0)} KB, 항목 ${headers.length}개: run.sh 755, secret 600, private 750, link → run.sh, abs-link → /etc/hostname, ${LONG_DIR.length + LONG_FILE.length + 1}자 경로`)

        // round trip: that archive goes back to the server as it is
        const rt = await open(uploadCommand(`${home}/rt`, { gzip: true }))
        const rtDone = new Promise<number | null>(resolve => rt.on('close', (code: number | null) => resolve(code)))
        rt.resume()
        rt.end(fs.readFileSync(file))
        const rtCode = await rtDone
        const [a, b] = [await remoteListing(c, p), await remoteListing(c, `${home}/rt/proj`)]
        const al = a.split('\n')
        const bl = b.split('\n')
        // a folder made by mkdir below a setgid folder inherits the bit (Alpine homes are 2755): not a mode we lose
        const setgidOnly = (x: string, y: string): boolean => {
            const [px, tx, mx, sx] = x.split('|')
            const [py, ty, my, sy] = y.split('|')
            return px === py && tx === ty && tx === 'directory' && sx === sy && mx.slice(-3) === my.slice(-3)
        }
        const diffs = al.map((l, i) => [l, bl[i] ?? ''] as const).filter(([x, y]) => x !== y)
        const real = diffs.filter(([x, y]) => !setgidOnly(x, y))
        const homeMode = (await run(c, 'stat -c %a "$HOME"')).out.trim()
        report(`31. ${srv.title}: 저장한 압축을 다시 서버로 (왕복)`, [rtCode !== 0 && `exit ${rtCode}`, al.length !== bl.length && `줄 수 ${al.length} ≠ ${bl.length}`, real.length > 0 && `목록이 다름: ${real[0][0]} ≠ ${real[0][1]}`],
            `stat 목록 ${al.length - 1}줄 (경로, 종류, 링크 대상, 권한, 크기) 이 원본과 같음${diffs.length ? ` (폴더 ${diffs.length}개는 setgid 비트만 다름: 홈 폴더 ${homeMode} 아래 mkdir 이 물려받은 것, 예: ${diffs[0][0]} / ${diffs[0][1]})` : ''}`)

        // errors: full disk, permission
        const big = path.join(work, 'big')
        if (!fs.existsSync(big)) {
            fs.mkdirSync(big)
            fs.writeFileSync(path.join(big, 'random.bin'), crypto.randomBytes(3 * 1024 * 1024))
        }
        let full: unknown
        await uploadArchive(open, big, '/mnt/small', { gzip: tar.gzip }).catch(e => { full = e })
        let denied: unknown
        await uploadArchive(open, src, srv.systemd ? '/root/x' : '/etc/x', { gzip: tar.gzip }).catch(e => { denied = e })
        const kind = (e: unknown): string => (e instanceof TarTransferError ? e.kind : String(e))
        report(`31. ${srv.title}: 오류 — 디스크 가득 참, 권한 없음`, [
            kind(full) !== 'remoteDiskFull' && `디스크: ${kind(full)}`, kind(denied) !== 'permission' && `권한: ${kind(denied)}`,
        ], `1 MB tmpfs 에 3 MB → remoteDiskFull "${(full as Error)?.message?.split('\n')[0]}"; ${srv.systemd ? '/root' : '/etc'} 아래 → permission "${(denied as Error)?.message?.split('\n')[0]}"`)
        // the connection still works after the errors
        const after = await run(c, 'echo ok')
        if (after.out.trim() !== 'ok') {
            report(`31. ${srv.title}: 오류 뒤 연결`, ['연결 끊김'], '')
        }
    } finally {
        c.end()
    }
}

async function main (): Promise<void> {
    for (const s of SERVERS) {
        spawnSync('docker', ['rm', '-f', s.name], { env })
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tarxfer-'))
    const src = path.join(work, 'src', 'proj')
    makeSmallFiles(src, FILES)
    fs.mkdirSync(path.join(src, ...LONG_DIR.split('/')), { recursive: true })
    fs.writeFileSync(path.join(src, ...LONG_DIR.split('/'), LONG_FILE), 'long path')
    try {
        for (const s of SERVERS) {
            const common = ['run', '-d', '--name', s.name, '-p', `127.0.0.1:${s.port}:22`, '--tmpfs', '/mnt/small:size=1m,mode=1777']
            docker(...common, ...(s.systemd ? ['--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw'] : []), s.image)
        }
        for (const s of SERVERS) {
            await waitForSsh(s.port, s.user)
        }
        for (const s of SERVERS) {
            await scenario(s, work, src)
        }
        console.log(`\n### 시간 비교 (파일 ${FILES + 1}개, 이 PC ↔ Docker)\n| 서버 | 방향 | tar 한 흐름 | SFTP 파일 하나씩 | 차이 |\n|---|---|---|---|---|\n${timings.join('\n')}`)
    } finally {
        for (const s of SERVERS) {
            spawnSync('docker', ['rm', '-f', s.name], { env })
        }
        fs.rmSync(work, { recursive: true, force: true })
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
