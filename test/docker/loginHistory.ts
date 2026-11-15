/**
 * Login history on real servers (scenario 24): starts its own containers (loginhist-*, host ports
 * 2260-2261), makes failed SSH logins with wrong passwords and unknown users, keeps a terminal
 * session open, then runs the login history script over SSH and checks what it parsed:
 *   - Debian 12 with systemd (sshtool-systemd): as ops (sudo -n allowed for journalctl only) → the
 *     journal through sudo; as subroot (sudo wants a password) → failed logins "not readable"
 *   - Alpine with BusyBox syslogd (dari-openssh:test) → /var/log/messages, no wtmp
 * Needs Docker and the two images (see README.md):
 *   npm run test:logins
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import { LoginHistory, LOGINS_SCRIPT, parseLoginHistory } from '../../src/ssh/loginHistory'

const DEBIAN = { name: 'loginhist-debian', port: 2260 }
const ALPINE = { name: 'loginhist-alpine', port: 2261 }
const PASSWORD = 'testpass'

function docker (...args: string[]): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

function connect (port: number, username: string, password: string): Promise<Client> {
    return new Promise((resolve, reject) => {
        const c = new Client()
        c.on('ready', () => resolve(c))
        c.on('error', reject)
        c.connect({ host: '127.0.0.1', port, username, password, tryKeyboard: false, readyTimeout: 20000 })
    })
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function waitForSsh (port: number, user: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            (await connect(port, user, PASSWORD)).end()
            return
        } catch {
            await sleep(500)
        }
    }
    throw new Error(`no SSH on port ${port}`)
}

/** Wrong passwords for a real account and root, unknown users: 6 attempts in 6 connections */
async function failLogins (port: number): Promise<void> {
    for (const [user, password] of [['ops', 'wrong1'], ['ops', 'wrong2'], ['admin', 'admin'], ['admin', '123456'], ['root', 'toor'], ['oracle', 'oracle']]) {
        await connect(port, user, password).then(c => c.end(), () => undefined)
    }
}

/** A terminal session (utmp / wtmp entry) until `end()` */
async function holdTerminal (port: number, user: string): Promise<Client> {
    const c = await connect(port, user, PASSWORD)
    await new Promise<void>((resolve, reject) => c.shell({ term: 'xterm' }, (err, stream) => {
        if (err) {
            return reject(err)
        }
        stream.on('data', () => undefined)
        resolve()
    }))
    return c
}

async function history (port: number, user: string): Promise<LoginHistory> {
    const c = await connect(port, user, PASSWORD)
    try {
        const stdout = await new Promise<string>((resolve, reject) => c.exec('sh -s', (err, stream) => {
            if (err) {
                return reject(err)
            }
            let out = ''
            stream.on('data', (d: Buffer) => {
                out += d.toString('utf8')
            })
            stream.stderr.on('data', () => undefined)
            stream.on('close', () => resolve(out))
            stream.end(LOGINS_SCRIPT)
        }))
        return parseLoginHistory(stdout)
    } finally {
        c.end()
    }
}

function users (h: LoginHistory): string {
    return h.failed.sources.map(s => `${s.ip} ${s.attempts}번 (${s.users.map(u => `${u.name}×${u.count}`).join(', ')})`).join('; ')
}

let failed = 0
function report (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

async function main (): Promise<void> {
    for (const c of [DEBIAN, ALPINE]) {
        spawnSync('docker', ['rm', '-f', c.name], { env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    }
    docker('run', '-d', '--name', DEBIAN.name, '--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '-p', `127.0.0.1:${DEBIAN.port}:22`, 'sshtool-systemd')
    // sshd without -e logs to BusyBox syslogd → /var/log/messages
    docker('run', '-d', '--name', ALPINE.name, '-p', `127.0.0.1:${ALPINE.port}:22`, '--entrypoint', 'sh', 'dari-openssh:test', '-c', 'syslogd; exec /usr/sbin/sshd -D')
    try {
        await waitForSsh(DEBIAN.port, 'ops')
        await waitForSsh(ALPINE.port, 'subroot')
        await failLogins(DEBIAN.port)
        await failLogins(ALPINE.port)
        const held = await holdTerminal(DEBIAN.port, 'ops')
        await sleep(1500)
        try {
            const h = await history(DEBIAN.port, 'ops')
            const s = h.sessions.find(x => x.user === 'ops')
            const top = h.failed.sources[0]
            report('24. 로그인 기록, Debian 12 (systemd 252), ops — sudo -n 은 journalctl 만 허용', [
                !s && 'who 에 ops 없음',
                s && !s.mine && '내 주소 표시 없음',
                !h.recent.some(r => r.user === 'ops' && r.status === 'still logged in') && 'last 에 접속 중인 ops 없음',
                !h.recent.some(r => r.system) && 'last 에 reboot 없음',
                h.failed.source !== 'journal' && `출처 ${h.failed.source}`,
                !h.failed.viaSudo && 'sudo 로 읽지 않음',
                h.failed.attempts !== 6 && `실패 ${h.failed.attempts}번 (6번이어야)`,
                top?.ip !== h.client && `주소 ${top?.ip} ≠ ${h.client}`,
                top && top.users.map(u => u.name).sort().join(',') !== 'admin,ops,oracle,root' && '사용자 목록',
            ], `접속 중 ${h.sessions.map(x => `${x.user} ${x.tty} ${x.from}${x.mine ? ' (내 주소)' : ''}`).join(', ')}; 최근 ${h.recent.length}줄; 실패 ${h.failed.attempts}번 (${h.failed.source}, sudo ${h.failed.viaSudo}): ${users(h)}`)

            const sub = await history(DEBIAN.port, 'subroot')
            report('24. 로그인 기록, Debian 12, subroot — sudo 에 비밀번호 필요', [
                sub.failed.source !== undefined && `출처 ${sub.failed.source}`,
                !sub.failed.denied.includes('journal') && '저널 거부 표시 없음',
                !/password is required/.test(sub.failed.sudoError ?? '') && `sudo 오류 ${sub.failed.sudoError}`,
                !sub.sessions.some(x => x.user === 'ops') && 'who 에 ops 없음',
            ], `접속 중 ${sub.sessions.length}명, 최근 ${sub.recent.length}줄, 실패 기록: 읽을 수 없음 (${sub.failed.denied.join(', ')} — ${sub.failed.sudoError})`)
        } finally {
            held.end()
        }

        const a = await history(ALPINE.port, 'subroot')
        report('24. 로그인 기록, Alpine (BusyBox syslogd, wtmp 없음), subroot', [
            a.failed.source !== '/var/log/messages' && `출처 ${a.failed.source}`,
            a.failed.attempts !== 6 && `실패 ${a.failed.attempts}번 (6번이어야)`,
            !a.noRecords && '최근 로그인이 있다고 함',
        ], `접속 중 ${a.sessions.length}명, 최근 로그인 기록 ${a.noRecords ? '없음' : a.recent.length}, 실패 ${a.failed.attempts}번 (${a.failed.source}): ${users(a)}`)
    } finally {
        for (const c of [DEBIAN, ALPINE]) {
            spawnSync('docker', ['rm', '-f', c.name], { env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
        }
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
