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
    fs.rmSync(tmp, { recursive: true, force: true })
}

main().catch(e => {
    console.error(e)
    process.exit(1)
})
