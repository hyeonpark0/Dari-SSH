/**
 * Jump host scenarios against real OpenSSH servers in Docker (TEST-13).
 * Start the containers first (see test/docker/README.md), then:
 *   npm run test:compile && node out/test/docker/jumpDocker.js <private key path>
 */
import * as fs from 'fs'
import * as net from 'net'
import { execFileSync } from 'child_process'
import * as os from 'os'
import * as path from 'path'
import { nullLogger, stripAnsi } from '../../src/core/log'
import { errorMessage, shellQuote } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { ConnectionManager } from '../../src/ssh/connectionManager'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { resolveJumpChain } from '../../src/ssh/transport'
import * as ops from '../../src/sftp/sftpOps'
import {
    buildFileSearchCommand, buildTextSearchCommand, parseFileSearchOutput, parseSearchInput, parseTextSearchOutput,
} from '../../src/sftp/remoteSearch'
import { ID_COMMAND, isWritable, parseIdOutput } from '../../src/sftp/writable'
import { openRemoteFs } from '../../src/sftp/remoteFs'
import { sh } from '../../src/sftp/shellFs'
import { ALREADY_MARKER, generateKey, INSTALL_MARKER, installKeyScript } from '../../src/ssh/keySetup'
import { promptMatchesUser, SudoPromptDetector } from '../../src/terminal/sudoPrompt'
import { parseStatus, STATUS_SCRIPT, summarize } from '../../src/ssh/serverStatus'
import { FollowFilter, followScript, parseFilter } from '../../src/terminal/follow'
import { actionCommand, classifyDockerError, DockerCommand, listCommand, logsCommand, parseContainers } from '../../src/ssh/docker'
import * as systemd from '../../src/ssh/systemd'
import { forwardTarget, parsePorts, PORTS_SCRIPT } from '../../src/ssh/listeningPorts'
import { deleteCommand, diskUsageScript, parseDiskUsage } from '../../src/ssh/diskUsage'
import { killScript, parseProcessList, PROCS_SCRIPT } from '../../src/ssh/processes'
import { nextRuns, parseCronLine, parseOffset, withFinalNewline } from '../../src/terminal/cron'

const keyFile = process.argv[2]
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-docker-run-'))

function profile (id: string, over: Partial<HostProfile>): HostProfile {
    return {
        ...PROFILE_DEFAULTS, id, name: id, host: '127.0.0.1', port: 22, user: 'subroot', auth: 'password',
        privateKeys: [], readyTimeout: 8000, source: 'settings', unsupported: [], ...over,
    }
}

const hosts: HostProfile[] = [
    profile('bastion', { port: 2232 }),
    profile('bastion-key', { port: 2232, auth: 'publicKey', privateKeys: [keyFile] }),
    profile('bastion-nofwd', { port: 2234 }),
    profile('target-ok', { host: 'target', jumpHosts: ['bastion'] }),
    profile('target-key', { host: 'target', auth: 'publicKey', privateKeys: [keyFile], jumpHosts: ['bastion-key'] }),
    profile('target-wrongaddr', { host: '127.0.0.1', port: 2233, jumpHosts: ['bastion'] }),
    profile('target-blackhole', { host: '10.255.255.1', jumpHosts: ['bastion'], readyTimeout: 5000 }),
    profile('target-nofwd', { host: 'target', jumpHosts: ['bastion-nofwd'] }),
    profile('target-x11', { host: 'target', jumpHosts: ['bastion'], x11: true }),
    // sshtool-nosftp container: same image with the sftp Subsystem line removed (see test/docker/README.md)
    profile('nosftp', { port: 2235 }),
    // Scenario 11: direct to the target container, with a short keepalive so a frozen server is noticed fast
    profile('restart', { port: 2233, keepaliveInterval: 1000, keepaliveCountMax: 3 }),
    profile('keysetup', { port: 2233 }),
    // Scenario 15: the host's Docker socket mounted, subroot not in its group, sudo allowed for docker only
    profile('dockerhost', { port: 2236 }),
    // Scenario 16: Debian with systemd as PID 1 (Dockerfile.systemd); ops may sudo systemctl/journalctl without a password
    profile('systemd-ops', { port: 2237, user: 'ops' }),
    profile('systemd-sub', { port: 2237 }),
]

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: 'testpass', remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: () => undefined,
}

/** Scenario 9: a fake local X server on TCP 6000+N and the cookie it expects */
let x11Display = ''
const X11_REAL_COOKIE = Buffer.from('00112233445566778899aabbccddeeff', 'hex')

function newManager (): ConnectionManager {
    return new ConnectionManager({
        ui,
        secrets: new MemorySecretStore(),
        knownHosts: new KnownHostsStore(path.join(tmp, 'known_hosts')),
        verifyHostKeys: () => true,
        homedir: tmp,
        env: {},
        platform: 'linux',
        agentPath: () => undefined,
        x11Display: () => x11Display,
        x11Cookie: async () => X11_REAL_COOKIE,
        resolveJumpChain: p => resolveJumpChain(p, ref => hosts.find(h => h.id === ref || h.name === ref)),
    }, nullLogger)
}

async function shell (conn: SshConnection, command: string): Promise<string> {
    const ch = await conn.openShell({ term: 'xterm-256color', cols: 120, rows: 30 })
    let out = ''
    ch.on('data', (d: Buffer) => {
        out += d.toString('utf8')
    })
    const closed = new Promise<void>(r => ch.on('close', () => r()))
    ch.write(`${command}; exit\n`)
    await closed
    return out
}

async function scenario (name: string, id: string, check: (conn: SshConnection) => Promise<string>): Promise<void> {
    // DARI_DOCKER_ONLY=14,15 runs only those scenarios
    const only = process.env.DARI_DOCKER_ONLY
    if (only && !only.split(',').some(n => name.startsWith(`${n.trim()}.`))) {
        return
    }
    const m = newManager()
    const conn = m.acquire(hosts.find(h => h.id === id)!)
    const lines: string[] = []
    conn.onMessage(l => lines.push(stripAnsi(l)))
    const started = Date.now()
    let result: string
    try {
        await conn.connect()
        result = `성공 — ${await check(conn)}`
    } catch (e) {
        result = `실패 — ${errorMessage(e).replace(/\n/g, ' / ')}`
    }
    const ms = Date.now() - started
    conn.unref()
    m.dispose()
    console.log(`\n### ${name} (${(ms / 1000).toFixed(1)}초)\n${result}`)
    console.log(lines.map(l => `    | ${l}`).join('\n'))
}

async function main (): Promise<void> {
    await scenario('1. 점프 호스트(비밀번호) → target 내부 이름', 'target-ok', async conn => {
        const out = await shell(conn, 'echo HOST=$(hostname); cat ~/hello.txt')
        const sftp = await conn.sftp()
        const list = await ops.listDirectory(sftp, '/home/subroot')
        await ops.safeWriteFile(sftp, '/home/subroot/from-extension.txt', Buffer.from('saved through bastion\n'))
        const back = (await ops.readFile(sftp, '/home/subroot/from-extension.txt')).toString().trim()
        return `셸: ${/HOST=\w+/.exec(out)?.[0]}, ${/hello from target/.test(out) ? 'hello.txt 읽음' : '출력 없음'} / SFTP 목록: ${list.map(e => e.name).join(', ')} / 저장 후 읽기: "${back}"`
    })
    await scenario('2. 점프 호스트(키) → target', 'target-key', async conn => {
        const out = await shell(conn, 'echo HOST=$(hostname)')
        return /HOST=\w+/.exec(out)?.[0] ?? '출력 없음'
    })
    await scenario('3. 대상 주소를 내 PC 기준(127.0.0.1:2233)으로 적은 경우', 'target-wrongaddr', async () => 'OK')
    await scenario('4. 점프 호스트에서 응답이 없는 주소(10.255.255.1)', 'target-blackhole', async () => 'OK')
    await scenario('5. 점프 호스트 sshd AllowTcpForwarding=no', 'target-nofwd', async () => 'OK')
    const socksPort = Number(process.argv[3])
    if (socksPort) {
        hosts.push(profile('target-socks', { host: 'target', proxy: { type: 'socks5', host: '127.0.0.1', port: socksPort } }))
        await scenario(`6. SOCKS5 프록시(OpenSSH ssh -D ${socksPort}) 경유 → target 내부 이름`, 'target-socks', async conn => {
            const out = await shell(conn, 'echo HOST=$(hostname)')
            const sftp = await conn.sftp()
            const text = (await ops.readFile(sftp, '/home/subroot/hello.txt')).toString().trim()
            return `${/HOST=\w+/.exec(out)?.[0]} / SFTP: "${text}"`
        })
    }
    await scenario('7. 서버 검색(grep/find, BusyBox) · 읽기 전용 판단(id)', 'target-ok', async conn => {
        const sftp = await conn.sftp()
        const root = '/home/subroot/search-test'
        await shell(conn, `rm -rf ${root}`)
        const files: Record<string, string> = {
            'a.txt': 'Hello World\n',
            'sub/b.txt': 'line1\nsay hello\n',
            'with space/c.txt': "it's HELLO here\n",
            '.git/x': 'hello\n',
            'node_modules/y': 'hello\n',
            'readonly.txt': 'hello\n',
        }
        for (const dir of ['', '/sub', '/with space', '/.git', '/node_modules']) {
            await ops.mkdir(sftp, root + dir)
        }
        for (const [name, text] of Object.entries(files)) {
            await ops.safeWriteFile(sftp, `${root}/${name}`, Buffer.from(text))
        }
        await ops.chmod(sftp, `${root}/readonly.txt`, 0o444)
        const opts = { root, exclude: ['.git', 'node_modules'], maxResults: 100 }
        const text = async (input: string): Promise<string[]> => {
            const r = await conn.exec(buildTextSearchCommand(parseSearchInput(input)!, opts))
            return parseTextSearchOutput(r.stdout.toString(), root, 100).items.map(m => `${m.path.slice(root.length + 1)}:${m.line}`).sort()
        }
        const expect = (what: string, got: string[], want: string[]): void => {
            if (JSON.stringify(got) !== JSON.stringify(want)) {
                throw new Error(`${what}: ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`)
            }
        }
        expect('hello', await text('hello'), ['a.txt:1', 'readonly.txt:1', 'sub/b.txt:2', 'with space/c.txt:1'])
        expect('HELLO (대소문자 구분)', await text('HELLO'), ['with space/c.txt:1'])
        expect('/hel+o w/ (정규식)', await text('/hel+o w/'), ['a.txt:1'])
        expect("it's (작은따옴표)", await text("it's"), ['with space/c.txt:1'])
        const fr = await conn.exec(buildFileSearchCommand(parseSearchInput('b.txt')!, opts))
        expect('파일 이름 b.txt', parseFileSearchOutput(fr.stdout.toString(), root, 100).items, [`${root}/sub/b.txt`])
        const who = parseIdOutput((await conn.exec(ID_COMMAND)).stdout.toString())
        if (!who) {
            throw new Error('id 출력을 읽지 못함')
        }
        const ro = await ops.statPath(sftp, `${root}/readonly.txt`)
        const rw = await ops.statPath(sftp, `${root}/a.txt`)
        if (isWritable(ro, who) || !isWritable(rw, who)) {
            throw new Error(`읽기 전용 판단 오류: uid=${who.uid} ro=${ro.permissions.toString(8)} rw=${rw.permissions.toString(8)}`)
        }
        await shell(conn, `rm -rf ${root}`)
        return `텍스트 4가지·파일 이름 검색 OK, .git/node_modules 제외 OK / id: uid=${who.uid} → readonly.txt 읽기 전용, a.txt 쓰기 가능`
    })
    await scenario('8. sudo 비밀번호 프롬프트 감지 (실제 sudo)', 'target-ok', async conn => {
        const ch = await conn.openShell({ term: 'xterm-256color', cols: 120, rows: 30 })
        const detector = new SudoPromptDetector()
        let out = ''
        let prompt: ReturnType<SudoPromptDetector['feed']>
        ch.on('data', (d: Buffer) => {
            const text = d.toString('utf8')
            out += text
            prompt = detector.feed(text) ?? prompt
        })
        const waitFor = async (what: string, check: () => boolean): Promise<void> => {
            for (let i = 0; i < 100 && !check(); i++) {
                await new Promise(r => setTimeout(r, 50))
            }
            if (!check()) {
                throw new Error(`${what} 없음. 출력: ${JSON.stringify(stripAnsi(out).slice(-200))}`)
            }
        }
        ch.write('sudo -k; sudo id -u; echo SUDO-DONE\n')
        await waitFor('sudo 프롬프트', () => !!prompt)
        if (!promptMatchesUser(prompt!, conn.username)) {
            throw new Error(`사용자 불일치: ${JSON.stringify(prompt)} / ${conn.username}`)
        }
        detector.reset()
        ch.write('testpass\r')
        await waitFor('sudo 실행 결과', () => /\r?\n0\r?\n[\s\S]*SUDO-DONE\r?\n/.test(out))
        ch.write('exit\n')
        return `프롬프트 ${JSON.stringify(stripAnsi(out).match(/\[sudo\][^\r\n]*/)?.[0])} 감지 (user=${prompt!.user}), 비밀번호 입력 후 id -u = 0`
    })
    await scenario('9. X11 포워딩 (실제 sshd X11Forwarding + xauth, 원격 xdpyinfo → 이 PC의 가짜 X 서버)', 'target-x11', async conn => {
        const received: Buffer[] = []
        const xServer = net.createServer(sock => sock.once('data', d => {
            received.push(d)
            // "Failed" setup reply (little-endian client): reason "TEST"
            sock.end(Buffer.from([0, 4, 11, 0, 0, 0, 1, 0, 0x54, 0x45, 0x53, 0x54]))
        }))
        let port = 0
        for (let n = 60; n < 100 && !port; n++) {
            port = await new Promise<number>(resolve => {
                xServer.once('error', () => resolve(0))
                xServer.listen(6000 + n, '127.0.0.1', () => resolve(6000 + n))
            })
        }
        x11Display = `127.0.0.1:${port - 6000}.0`
        try {
            const out = stripAnsi(await shell(conn, 'echo DISPLAY=$DISPLAY; xdpyinfo >/dev/null 2>&1; echo XDPYINFO-EXIT=$?'))
            const display = /DISPLAY=([\w.-]*:\d+(?:\.\d+)?)/.exec(out)?.[1]
            if (!display || !received.length) {
                throw new Error(`X 서버에 연결이 오지 않음. 출력: ${JSON.stringify(out.slice(-300))}`)
            }
            if (!Buffer.concat(received).includes(X11_REAL_COOKIE)) {
                throw new Error('X 서버가 진짜 쿠키를 받지 못함')
            }
            return `서버 DISPLAY=${display}, xdpyinfo 의 연결이 이 PC ${x11Display} 에 도착, 가짜 쿠키 → 진짜 쿠키로 바뀜`
        } finally {
            xServer.close()
        }
    })
    await scenario('10. SFTP 없는 서버 (sshd Subsystem 없음) → 셸 명령으로 파일 다루기', 'nosftp', async conn => {
        const sftpError = await conn.sftp().then(() => 'SFTP 열림', e => errorMessage(e))
        const rfs = await openRemoteFs(conn)
        if (rfs.kind !== 'shell') {
            throw new Error(`셸 방식이 아님: ${rfs.kind}`)
        }
        const root = '/home/subroot/nosftp-test'
        await rfs.remove(root, true).catch(() => undefined)
        await rfs.mkdir(root)
        const bytes = Buffer.concat([Buffer.from('한글 ✓\n'), Buffer.from([0, 255, 13, 10])])
        const how = await rfs.writeFile(`${root}/data file.bin`, bytes)
        const back = await rfs.readFile(`${root}/data file.bin`)
        if (!back.equals(bytes)) {
            throw new Error('읽은 내용이 다름')
        }
        await rfs.chmod(`${root}/data file.bin`, 0o750)
        await rfs.writeFile(`${root}/data file.bin`, Buffer.from('v2'))
        const st = await rfs.stat(`${root}/data file.bin`)
        if (st.permissions !== 0o750 || st.size !== 2) {
            throw new Error(`권한/크기: ${st.permissions.toString(8)} ${st.size}`)
        }
        await rfs.writeFile(`${root}/.hidden`, Buffer.from('h'))
        await rfs.mkdir(`${root}/sub`)
        const names = (await rfs.list(root)).map(e => `${e.name}${e.stat.kind === 'directory' ? '/' : ''}`).sort()
        await rfs.rename(`${root}/.hidden`, `${root}/sub/moved`, false)
        const home = await rfs.realpath('.')
        await rfs.remove(root, true)
        return `SFTP 시도: "${sftpError}" → 셸 방식, 쓰기 ${how}, 바이트 그대로, 권한 750 유지, 목록 [${names.join(', ')}], 홈 ${home}`
    })
    await scenario('11. 서버 재시작·멈춤 → 끊김 감지와 다시 연결 (docker restart / pause)', 'restart', async conn => {
        const container = process.env.DARI_TARGET_CONTAINER ?? 'dari-target'
        const docker = (...args: string[]) => execFileSync('docker', args, { stdio: 'ignore' })
        const waitState = async (c: SshConnection, state: string, ms: number): Promise<number> => {
            const t0 = Date.now()
            while (c.state !== state && Date.now() - t0 < ms) {
                await new Promise(r => setTimeout(r, 100))
            }
            if (c.state !== state) {
                throw new Error(`${ms / 1000}초 안에 ${state} 가 되지 않음 (지금 ${c.state})`)
            }
            return Date.now() - t0
        }
        const readHello = async (c: SshConnection): Promise<string> => (await ops.readFile(await c.sftp(), '/home/subroot/hello.txt')).toString().trim()
        /** A new connection, retried while sshd comes back up */
        const reconnect = async (): Promise<{ c: SshConnection, ms: number }> => {
            const t0 = Date.now()
            for (;;) {
                const c = newManager().acquire(hosts.find(h => h.id === 'restart')!)
                try {
                    await c.connect()
                    return { c, ms: Date.now() - t0 }
                } catch (e) {
                    c.dispose()
                    if (Date.now() - t0 > 30000) {
                        throw e
                    }
                    await new Promise(r => setTimeout(r, 1000))
                }
            }
        }
        if (await readHello(conn) !== 'hello from target') {
            throw new Error('처음 읽기 실패')
        }
        // 1) restart: sshd dies, the TCP connection is closed
        docker('restart', '-t', '1', container)
        const restartNoticed = await waitState(conn, 'disconnected', 20000)
        const first = await reconnect()
        const afterRestart = await readHello(first.c)
        // 2) pause: the server freezes without closing anything; only keepalive can tell
        docker('pause', container)
        let freezeNoticed: number
        try {
            freezeNoticed = await waitState(first.c, 'disconnected', 20000)
        } finally {
            docker('unpause', container)
        }
        const second = await reconnect()
        const afterFreeze = await readHello(second.c)
        first.c.dispose()
        second.c.dispose()
        return `재시작: ${(restartNoticed / 1000).toFixed(1)}초 만에 끊김 감지, ${(first.ms / 1000).toFixed(1)}초 뒤 다시 연결·읽기 "${afterRestart}" / 멈춤(pause): keepalive 로 ${(freezeNoticed / 1000).toFixed(1)}초 만에 감지, 다시 연결·읽기 "${afterFreeze}"`
    })
    await scenario('12. 키 로그인 설정 (비밀번호로 접속 → authorized_keys 에 등록 → 새 키만으로 로그인)', 'keysetup', async conn => {
        const key = generateKey('dari-docker-test', 'key pass')
        const keyFile = path.join(tmp, 'id_new')
        fs.writeFileSync(keyFile, key.privateKey)
        const first = (await conn.exec(sh(installKeyScript(key.publicKey)))).stdout.toString()
        const again = (await conn.exec(sh(installKeyScript(key.publicKey)))).stdout.toString()
        const perms = (await conn.exec('stat -c %a ~/.ssh ~/.ssh/authorized_keys')).stdout.toString().trim().split(/\s+/).join('/')
        if (!first.includes(INSTALL_MARKER) || !again.includes(ALREADY_MARKER)) {
            throw new Error(`등록 결과: ${first.trim()} / ${again.trim()}`)
        }
        // a fresh connection that may only use the new key (its passphrase comes from the UI stub)
        const probe = new SshConnection(profile('probe', { port: 2233, auth: 'publicKey', privateKeys: [keyFile] }), {
            ui: { ...ui, askPassphrase: async () => ({ value: 'key pass', remember: false }), askPassword: async () => undefined },
            secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'kh-probe')), logger: nullLogger,
            verifyHostKeys: () => true, homedir: tmp, env: {}, platform: 'linux',
        })
        const methods: string[] = []
        probe.onMessage(m => methods.push(stripAnsi(m)))
        await probe.connect()
        probe.dispose()
        const lines = (await conn.exec('grep -c . ~/.ssh/authorized_keys')).stdout.toString().trim()
        return `등록 ${INSTALL_MARKER} → 다시 실행 ${ALREADY_MARKER} (중복 없음, 키 ${lines}줄), 권한 ${perms}, 새 키(암호 있음)만으로 로그인 성공`
    })
    await scenario('13. 서버 상태 (BusyBox 의 /proc·df, sh -s 로 스크립트 전달) — 바쁜 루프가 CPU 1위', 'target-ok', async conn => {
        const sample = async () => parseStatus((await conn.exec('sh -s', { stdin: Buffer.from(STATUS_SCRIPT + '\n') })).stdout.toString('utf8'))
        // A 4-second busy loop in the background (the exec returns at once: its output goes nowhere)
        await conn.exec("sh -c 'timeout 4 sh -c \"while :; do :; done\" >/dev/null 2>&1 &'")
        const first = await sample()
        await new Promise(r => setTimeout(r, 1500))
        const st = summarize(first, await sample())
        const busy = st.top[0]
        if (st.cpuPercent === undefined || !st.memory || !st.disks.some(d => d.mount === '/') || !st.load || !busy || (busy.cpu ?? 0) < 50) {
            throw new Error(JSON.stringify({ cpu: st.cpuPercent, mem: !!st.memory, disks: st.disks.map(d => d.mount), top: st.top.slice(0, 3) }))
        }
        const mem = st.memory
        return `${st.os} / ${st.kernel}, 코어 ${st.cores}, CPU ${st.cpuPercent}%, 메모리 ${Math.round((mem.total - mem.available) / 1048576)}/${Math.round(mem.total / 1048576)} MB, 디스크 ${st.disks.map(d => d.mount).join(' ')}, 부하 ${st.load.join(' ')}, 1위 프로세스 ${busy.name}(pid ${busy.pid}) CPU ${busy.cpu}%`
    })
    await scenario('14. 로그 따라가기 (BusyBox tail -F, exec + PTY) → 새 줄 도착, 멈추면 서버에 tail 이 남지 않음', 'target-ok', async conn => {
        const log = '/tmp/dari follow.log'
        await conn.exec(sh(`printf 'old 1\\nold 2\\n' > ${shellQuote(log)}`))
        const ch = await conn.openExec(sh(followScript(log, 1)), { pty: { cols: 1000, rows: 30 } })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString('utf8')
        })
        const closed = new Promise<void>(r => ch.on('close', () => r()))
        const until = async (what: string, check: () => boolean): Promise<void> => {
            for (let i = 0; i < 100 && !check(); i++) {
                await new Promise(r => setTimeout(r, 50))
            }
            if (!check()) {
                throw new Error(`${what}: ${JSON.stringify(out)}`)
            }
        }
        await until('마지막 1줄', () => out.includes('old 2'))
        await conn.exec(sh(`echo 'ERROR new line' >> ${shellQuote(log)}`))
        await until('새 줄', () => out.includes('ERROR new line'))
        const filtered = new FollowFilter(parseFilter('error')).feed(out)
        const running = async () => (await conn.exec(sh("ps -o pid,args | grep '[t]ail -n 1' || true"))).stdout.toString().trim()
        const before = await running()
        ch.write('\x03')
        ch.close()
        await closed
        await new Promise(r => setTimeout(r, 300))
        const after = await running()
        if (out.includes('old 1') || !before || after) {
            throw new Error(JSON.stringify({ out, before, after }))
        }
        return `-n 1 → "old 2" 만, 추가한 줄 도착, 필터 결과 ${JSON.stringify(filtered.trim())}, 멈추기 전 tail ${before.split('\n').length}개 → 멈춘 뒤 0개`
    })
    await scenario('15. Docker 컨테이너 (실제 docker, 소켓 권한 없음 → sudo -n) → 목록·로그 따라가기·재시작', 'dockerhost', async conn => {
        const run = async (cmd: string) => conn.exec(sh(cmd))
        // docker group missing: plain docker must fail with a permission error, sudo -n must work
        const plain = await run(listCommand('docker'))
        const problem = plain.code === 0 ? 'none' : classifyDockerError(plain.code, plain.stderr)
        const docker: DockerCommand = plain.code === 0 ? 'docker' : 'sudo -n docker'
        await run(`${docker} rm -f dari-demo >/dev/null 2>&1; ${docker} run -d --name dari-demo alpine:3.20 sh -c 'i=0; while true; do i=$((i+1)); echo tick $i; sleep 0.2; done'`)
        const listed = await run(listCommand(docker))
        const demo = parseContainers(listed.stdout.toString('utf8')).find(c => c.name === 'dari-demo')
        if (!demo || demo.state !== 'running') {
            throw new Error(`목록: ${listed.stderr} ${listed.stdout.toString().slice(0, 300)}`)
        }
        // logs: the follow terminal's channel (exec + PTY), stopped with Ctrl+C
        const ch = await conn.openExec(sh(logsCommand(docker, demo.id, 3)), { pty: { cols: 1000, rows: 30 } })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString('utf8')
        })
        const closed = new Promise<void>(r => ch.on('close', () => r()))
        for (let i = 0; i < 60 && (out.match(/tick \d+/g) ?? []).length < 6; i++) {
            await new Promise(r => setTimeout(r, 100))
        }
        const ticks = (out.match(/tick \d+/g) ?? []).length
        ch.write('\x03')
        ch.close()
        await closed
        await new Promise(r => setTimeout(r, 500))
        const leftover = (await run("ps -o pid,args | grep '[d]ocker logs' || true")).stdout.toString().trim()
        // restart: StartedAt changes
        const started = async () => (await run(`${docker} inspect -f '{{.State.StartedAt}}' ${demo.id}`)).stdout.toString().trim()
        const before = await started()
        const restarted = await run(actionCommand(docker, 'restart', demo.id))
        const after = await started()
        await run(`${docker} rm -f dari-demo`)
        if (ticks < 6 || leftover || restarted.code !== 0 || before === after) {
            throw new Error(JSON.stringify({ problem, ticks, leftover, restart: restarted.stderr, before, after }))
        }
        return `docker 그대로: ${problem === 'none' ? '성공' : `실패(${problem})`} → ${docker}, 목록에 dari-demo(running), 로그 ${ticks}줄 이상 도착, Ctrl+C 뒤 서버에 docker logs 0개, 재시작 StartedAt ${before.slice(11, 19)} → ${after.slice(11, 19)}`
    })
    await scenario('16. systemd 서비스 (실제 systemd 252, root 아님) → 목록·상태·저널 따라가기·sudo -n 재시작·사용/사용 안 함', 'systemd-ops', async conn => {
        const run = async (cmd: string) => conn.exec(sh(cmd))
        const listed = await conn.exec('sh -s', { stdin: Buffer.from(systemd.listScript('systemctl')) })
        const list = systemd.parseServiceList(listed.stdout.toString('utf8'))
        const get = (unit: string) => list.services.find(x => x.unit === unit)
        const demo = get('dari-demo.service')
        if (list.problem || list.uid === 0 || demo?.sub !== 'running' || get('dari-broken.service')?.active !== 'failed' || get('dari-off.service')?.enabled !== 'disabled' || list.services[0].active !== 'failed') {
            throw new Error(`목록: ${JSON.stringify(list).slice(0, 400)}`)
        }
        const status = (await run(systemd.statusCommand('dari-demo.service'))).stdout.toString()
        const unitFile = (await run(systemd.catCommand('dari-off.service'))).stdout.toString()
        // journal: not in adm / systemd-journal, so through sudo -n; stopped with Ctrl+C like the follow terminal
        const ch = await conn.openExec(sh(systemd.journalScript('dari-demo.service', 3)), { pty: { cols: 1000, rows: 30 } })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString('utf8')
        })
        const closed = new Promise<void>(r => ch.on('close', () => r()))
        for (let i = 0; i < 60 && (out.match(/tick \d+/g) ?? []).length < 6; i++) {
            await new Promise(r => setTimeout(r, 100))
        }
        const ticks = (out.match(/tick \d+/g) ?? []).length
        ch.write('\x03')
        ch.close()
        await closed
        await new Promise(r => setTimeout(r, 500))
        // no procps in debian-slim: read /proc
        const procs = "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -c '[j]ournalctl -f' || true"
        const leftover = (await run(procs)).stdout.toString().trim()
        const pid = async () => (await run('systemctl show -p MainPID --value dari-demo.service')).stdout.toString().trim()
        const before = await pid()
        const plain = await run(systemd.actionCommand('systemctl', 'restart', 'dari-demo.service'))
        const restarted = await run(systemd.actionCommand('sudo -n systemctl', 'restart', 'dari-demo.service'))
        const after = await pid()
        const enabled = async () => (await run('systemctl is-enabled dari-off.service')).stdout.toString().trim()
        await run(systemd.actionCommand('sudo -n systemctl', 'enable', 'dari-off.service'))
        const on = await enabled()
        await run(systemd.actionCommand('sudo -n systemctl', 'disable', 'dari-off.service'))
        const off = await enabled()
        if (!/Active: active \(running\)/.test(status) || !unitFile.includes('ExecStart=/bin/sleep infinity') || ticks < 6 || leftover !== '0' ||
            !systemd.isAccessDenied(plain.stderr) || restarted.code !== 0 || before === after || on !== 'enabled' || off !== 'disabled') {
            throw new Error(JSON.stringify({ status: status.slice(0, 200), ticks, leftover, plain: plain.stderr, restart: restarted.stderr, before, after, on, off }))
        }
        return `서비스 ${list.services.length}개 (첫 줄 실패 ${list.services[0].unit}), 상태·유닛 파일 읽음, 저널 ${ticks}줄 이상 도착, Ctrl+C 뒤 journalctl 0개, systemctl 그대로 재시작 → "${plain.stderr.trim().split('\n')[0]}", sudo -n 재시작 MainPID ${before} → ${after}, enable → ${on}, disable → ${off}`
    })
    await scenario('17. systemd 서비스, sudo 에 비밀번호가 필요한 계정 → sudo -n 실패를 "password" 로 구분, 저널은 안내 문구', 'systemd-sub', async conn => {
        const restarted = await conn.exec(sh(systemd.actionCommand('sudo -n systemctl', 'restart', 'dari-demo.service')))
        const problem = systemd.classifySudoError(restarted.code, restarted.stderr)
        const ch = await conn.openExec(sh(systemd.journalScript('dari-demo.service', 3)), { pty: { cols: 1000, rows: 30 } })
        let out = ''
        ch.on('data', (d: Buffer) => {
            out += d.toString('utf8')
        })
        const closed = new Promise<void>(r => ch.on('close', () => r()))
        for (let i = 0; i < 30 && !/insufficient permissions|not seeing messages/.test(out); i++) {
            await new Promise(r => setTimeout(r, 100))
        }
        ch.write('\x03')
        ch.close()
        await closed
        if (problem !== 'password' || !/not seeing messages/.test(out)) {
            throw new Error(JSON.stringify({ code: restarted.code, stderr: restarted.stderr, problem, out: out.slice(0, 300) }))
        }
        return `sudo -n 재시작 실패 → "${restarted.stderr.trim()}" → ${problem} (터미널에서 실행 제안), 저널: journalctl 의 권한 안내 표시`
    })
    await scenario('18. 열린 포트 (실제 /proc/net/tcp, root 아님) → 내 프로그램은 이름까지, root 의 sshd 는 소유자만 → 포워딩해서 응답 받기', 'systemd-ops', async conn => {
        const run = async (cmd: string) => conn.exec(sh(cmd))
        // a program of this account on 127.0.0.1:3000 that greets every connection (perl-base is in Debian slim)
        const perl = "use IO::Socket::IP; my $s = IO::Socket::IP->new(LocalHost => '127.0.0.1', LocalPort => 3000, Listen => 5, ReuseAddr => 1) or die; while (my $c = $s->accept) { print $c \"hello from perl\\n\"; close $c }"
        await run(`setsid perl -e ${shellQuote(perl)} </dev/null >/dev/null 2>&1 & echo $! > /tmp/dari-listen.pid`)
        try {
            await new Promise(r => setTimeout(r, 500))
            const r = await conn.exec('sh -s', { stdin: Buffer.from(PORTS_SCRIPT) })
            const { uid, ports } = parsePorts(r.stdout.toString('utf8'))
            const mine = ports.find(p => p.port === 3000)
            const sshd = ports.find(p => p.port === 22)
            if (!mine || mine.program !== 'perl' || !sshd || sshd.program || sshd.user !== 'root') {
                throw new Error(`목록: ${JSON.stringify({ uid, ports })}`)
            }
            const f = await conn.forwards.start({ type: 'local', bindHost: '127.0.0.1', bindPort: 0, targetHost: forwardTarget(mine), targetPort: 3000 })
            const local = f.actualPort!
            const answer = await new Promise<string>((resolve, reject) => {
                let got = ''
                const sock = net.connect(local, '127.0.0.1')
                sock.on('data', d => {
                    got += d.toString('utf8')
                })
                sock.on('end', () => resolve(got))
                sock.on('error', reject)
                setTimeout(() => reject(new Error('no answer')), 5000)
            })
            await conn.forwards.stop(f.id)
            if (answer.trim() !== 'hello from perl') {
                throw new Error(`응답: ${JSON.stringify(answer)}`)
            }
            return `uid ${uid}: 포트 ${ports.map(p => `${p.port}(${p.program ?? `소유자 ${p.user}`}, ${p.addresses.join(' ')})`).join(', ')} → 3000 을 내 PC 127.0.0.1:${local} 로 포워딩, 응답 "${answer.trim()}"`
        } finally {
            await run('kill $(cat /tmp/dari-listen.pid) 2>/dev/null; rm -f /tmp/dari-listen.pid')
        }
    })
    for (const [name, id] of [['BusyBox du (Alpine)', 'keysetup'], ['GNU du (Debian)', 'systemd-ops']]) {
        await scenario(`19. 디스크 사용량, ${name} → 큰 것 먼저·폴더 구분·디스크 정보, 큰 폴더 삭제 후 다시 측정, 권한 없는 폴더 수`, id, async conn => {
            const run = async (cmd: string) => conn.exec(sh(cmd))
            await run("rm -rf /tmp/dari-du; mkdir -p '/tmp/dari-du/big/deep' '/tmp/dari-du/a dir' && head -c 2000000 /dev/urandom > /tmp/dari-du/big/deep/data && head -c 100000 /dev/urandom > /tmp/dari-du/small.log && echo x > '/tmp/dari-du/a dir/x'")
            const measure = async (dir: string) => {
                const r = await run(diskUsageScript(dir))
                return parseDiskUsage(dir, r.stdout.toString('utf8'), r.stderr)
            }
            const before = await measure('/tmp/dari-du/')
            const order = before.entries.map(e => `${e.name}${e.dir ? '/' : ''}`).join(' ')
            const big = before.entries[0]
            const removed = await run(deleteCommand(big.path))
            const after = await measure('/tmp/dari-du')
            const root = await measure('/root')
            await run('rm -rf /tmp/dari-du')
            if (order !== 'big/ small.log a dir/' || big.kb < 1900 || !before.disk || removed.code !== 0 || after.entries.some(e => e.name === 'big') ||
                after.totalKb >= before.totalKb - 1900 || root.unreadable < 1) {
                throw new Error(JSON.stringify({ order, before, after, root, rm: removed.stderr }))
            }
            return `순서 "${order}", big ${big.kb} KB, 전체 ${before.totalKb} → 삭제 후 ${after.totalKb} KB, 디스크 ${before.disk.mount} ${before.disk.usedKb}/${before.disk.sizeKb} KB, /root 읽지 못한 폴더 ${root.unreadable}개`
        })
    }
    for (const [name, id] of [['BusyBox (Alpine, sudo 비밀번호 필요)', 'keysetup'], ['GNU (Debian, sudo 는 systemctl 만)', 'systemd-ops']]) {
        await scenario(`20. 프로세스, ${name} → 목록·SIGTERM·SIGTERM 무시 → SIGKILL·시작 시각이 다르면 안 건드림·root 의 sshd 는 sudo 로도 안 됨`, id, async conn => {
            const run = async (cmd: string) => conn.exec(sh(cmd))
            await run("setsid sleep 301 </dev/null >/dev/null 2>&1 & echo $! > /tmp/dari-p1; setsid sh -c 'trap \"\" TERM; while :; do sleep 1; done' </dev/null >/dev/null 2>&1 & echo $! > /tmp/dari-p2")
            try {
                await new Promise(r => setTimeout(r, 300))
                const list = parseProcessList((await conn.exec('sh -s', { stdin: Buffer.from(PROCS_SCRIPT) })).stdout.toString('utf8'))
                const sleeper = list.processes.find(p => p.command === 'sleep 301')
                const stubborn = list.processes.find(p => p.command.includes('trap'))
                const sshd = list.processes.find(p => p.name === 'sshd' && p.user === 'root')
                if (!sleeper || !stubborn || !sshd || sleeper.uid !== list.uid) {
                    throw new Error(`목록: ${JSON.stringify(list.processes.map(p => [p.pid, p.user, p.command]))}`)
                }
                const stale = await run(killScript(sleeper.pid, sleeper.startTicks + 1, 'TERM', false))
                const term = await run(killScript(sleeper.pid, sleeper.startTicks, 'TERM', false))
                const stubTerm = await run(killScript(stubborn.pid, stubborn.startTicks, 'TERM', false))
                const stubKill = await run(killScript(stubborn.pid, stubborn.startTicks, 'KILL', false))
                const root = await run(killScript(sshd.pid, sshd.startTicks, 'TERM', true))
                const sudoProblem = systemd.classifySudoError(root.code, root.stderr)
                const alive = (await run(`[ -d /proc/${sshd.pid} ] && echo yes`)).stdout.toString().trim()
                if (stale.code !== 3 || term.code !== 0 || stubTerm.code !== 5 || stubKill.code !== 0 || root.code !== 4 || sudoProblem === 'other' || alive !== 'yes') {
                    throw new Error(JSON.stringify({ stale: stale.code, term: term.code, stubTerm: stubTerm.code, stubKill: stubKill.code, root: root.code, err: root.stderr }))
                }
                return `${list.processes.length}개 (1위 ${list.processes[0].name} ${list.processes[0].cpu}%), 시작 시각 다름 → 3(안 건드림), sleep TERM → 0, trap 무시 TERM → 5 → KILL → 0, root 의 sshd sudo -n → "${root.stderr.trim()}" (${sudoProblem}), sshd 그대로`
            } finally {
                await run('kill -9 $(cat /tmp/dari-p1 /tmp/dari-p2) 2>/dev/null; rm -f /tmp/dari-p1 /tmp/dari-p2')
            }
        })
    }
    // what the crontab editor runs to read
    const readCrontab = async (conn: SshConnection) => (await conn.exec(sh('echo "@@tz $(date +%z)"; crontab -l 2>&1; echo "@@rc $?"'))).stdout.toString('utf8')
    await scenario('21. crontab (Debian cron, root 아님) → 없음 → 설치(마지막 줄바꿈 보충) → 다시 읽기 같음 → 실제 cron 이 1분 안에 실행 → 잘못된 줄은 crontab 도 거부', 'systemd-ops', async conn => {
        await conn.exec(sh('crontab -r 2>/dev/null; rm -f /tmp/dari-cron.out'))
        const empty = await readCrontab(conn)
        const offset = parseOffset(/@@tz (\S+)/.exec(empty)?.[1] ?? '')
        const text = withFinalNewline('# dari test\nSHELL=/bin/sh\n* * * * * date >> /tmp/dari-cron.out')
        const installed = await conn.exec(sh('crontab -'), { stdin: Buffer.from(text) })
        const back = await readCrontab(conn)
        const job = parseCronLine('* * * * * date >> /tmp/dari-cron.out')
        const next = job.kind === 'job' ? nextRuns(job.schedule, Date.now(), 1, offset)[0] : 0
        let ran = ''
        for (let i = 0; i < 75 && !ran; i++) {
            await new Promise(r => setTimeout(r, 1000))
            ran = (await conn.exec(sh('cat /tmp/dari-cron.out 2>/dev/null'))).stdout.toString().trim()
        }
        const bad = await conn.exec(sh('crontab -'), { stdin: Buffer.from('0 25 * * * x\n') })
        const ours = parseCronLine('0 25 * * * x')
        const after = await readCrontab(conn)
        await conn.exec(sh('crontab -r; rm -f /tmp/dari-cron.out'))
        if (!/no crontab for ops\n@@rc 1/.test(empty) || installed.code !== 0 || !back.includes(`${text}@@rc 0`) || !ran || bad.code === 0 || ours.kind !== 'invalid' || !after.includes(text)) {
            throw new Error(JSON.stringify({ empty, installed: installed.stderr, back, ran, bad: bad.stderr, after }))
        }
        return `처음 "${empty.split('\n')[1]}", 설치 후 그대로 읽힘, 예상 다음 실행 ${new Date(next).toISOString().slice(11, 16)}Z → 실제 실행 "${ran.split('\n')[0]}", 시간 25 → crontab: "${bad.stderr.trim().split('\n')[0]}" (확장도 미리 거부), 기존 crontab 그대로`
    })
    await scenario('22. crontab, Alpine BusyBox 일반 계정 → "must be suid" (확장이 root 로 하라고 안내)', 'keysetup', async conn => {
        const out = await readCrontab(conn)
        if (!/must be suid/.test(out) || !/@@rc [1-9]/.test(out)) {
            throw new Error(out)
        }
        return `"${out.split('\n')[1]}"`
    })
    fs.rmSync(tmp, { recursive: true, force: true })
}

main().catch(e => {
    console.error(e)
    process.exit(1)
})
