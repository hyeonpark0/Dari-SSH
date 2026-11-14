/**
 * Jump host scenarios against real OpenSSH servers in Docker (TEST-13).
 * Start the containers first (see test/docker/README.md), then:
 *   npm run test:compile && node out/test/docker/jumpDocker.js <private key path>
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { nullLogger, stripAnsi } from '../../src/core/log'
import { errorMessage } from '../../src/core/util'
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
import { promptMatchesUser, SudoPromptDetector } from '../../src/terminal/sudoPrompt'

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
    fs.rmSync(tmp, { recursive: true, force: true })
}

main().catch(e => {
    console.error(e)
    process.exit(1)
})
