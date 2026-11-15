/**
 * Recent errors on real servers (scenario 25): starts its own containers (errlog-*, host ports
 * 2270-2271), writes error messages with `logger` over SSH and starts a unit that fails with
 * `<3>` lines on stderr (systemd-run, as root through docker exec), then runs the recent errors
 * script over SSH and checks what it parsed:
 *   - Debian 12 with systemd (sshtool-systemd): as ops (sudo -n allowed for journalctl only) → the
 *     journal through sudo, grouped by unit / identifier; as subroot (sudo wants a password) → the
 *     system log "not readable", kernel messages from dmesg
 *   - Alpine with BusyBox syslogd (dari-openssh:test) → /var/log/messages by severity (no warnings),
 *     dmesg not permitted
 * Needs Docker and the two images (see README.md):
 *   npm run test:errors
 * ERRLOG_DUMP=dir writes the raw script output of each run there.
 */
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { Client } from 'ssh2'
import { errorsScript, parseRecentErrors, RecentErrors } from '../../src/ssh/recentErrors'

const DEBIAN = { name: 'errlog-debian', port: 2270 }
const ALPINE = { name: 'errlog-alpine', port: 2271 }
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

async function run (port: number, user: string, command: string, stdin?: string): Promise<string> {
    const c = await connect(port, user, PASSWORD)
    try {
        return await new Promise<string>((resolve, reject) => c.exec(command, (err, stream) => {
            if (err) {
                return reject(err)
            }
            let out = ''
            stream.on('data', (d: Buffer) => {
                out += d.toString('utf8')
            })
            stream.stderr.on('data', () => undefined)
            stream.on('close', () => resolve(out))
            stream.end(stdin)
        }))
    } finally {
        c.end()
    }
}

/** Error, critical and warning messages from a login session (the warning must not be listed) */
const LOGGER = [
    'logger -p user.err -t errlog-app "disk check failed: /dev/sdz missing"',
    'logger -p user.err -t errlog-app "disk check failed again"',
    'logger -p daemon.crit -t backupd "backup aborted: no space left on device"',
    'logger -p user.warning -t errlog-app "only a warning"',
].join('; ')

async function errors (port: number, user: string, label: string, hours?: number): Promise<RecentErrors> {
    const out = await run(port, user, 'sh -s', errorsScript(hours))
    const dump = process.env.ERRLOG_DUMP
    if (dump) {
        fs.mkdirSync(dump, { recursive: true })
        fs.writeFileSync(path.join(dump, `${label}.txt`), out)
    }
    return parseRecentErrors(out)
}

function groups (r: RecentErrors): string {
    return r.groups.map(g => `${g.source}${g.unit ? ' (unit)' : ''} ${g.count}번`).join(', ')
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
    docker('run', '-d', '--name', ALPINE.name, '-p', `127.0.0.1:${ALPINE.port}:22`, '--entrypoint', 'sh', 'dari-openssh:test', '-c', 'syslogd; exec /usr/sbin/sshd -D')
    try {
        await waitForSsh(DEBIAN.port, 'ops')
        await waitForSsh(ALPINE.port, 'subroot')
        await run(DEBIAN.port, 'ops', LOGGER)
        await run(ALPINE.port, 'subroot', `${LOGGER}; logger -p local0.err "no tag here"`)
        docker('exec', DEBIAN.name, 'systemd-run', '--unit=errlog-demo', '--quiet', 'sh', '-c',
            'echo "<3>cannot open /etc/demo.conf: No such file or directory" >&2; echo "<3>cannot open /etc/demo.conf: No such file or directory" >&2; echo "<2>giving up" >&2; exit 1')
        await sleep(1500)

        const d = await errors(DEBIAN.port, 'ops', 'debian-ops')
        const demo = d.groups.find(g => g.source === 'errlog-demo.service')
        const app = d.groups.find(g => g.source === 'errlog-app')
        const backup = d.groups.find(g => g.source === 'backupd')
        report('25. 최근 오류, Debian 12 (systemd 252), ops — sudo -n 은 journalctl 만 허용', [
            d.source !== 'journal' && `출처 ${d.source}`,
            !d.viaSudo && 'sudo 로 읽지 않음',
            d.kernel.source !== 'journal' && `커널 출처 ${d.kernel.source}`,
            !demo && 'errlog-demo.service 없음',
            demo && (demo.count !== 3 || demo.unit !== 'errlog-demo.service' || demo.priority !== 2 || demo.message !== 'giving up') && `유닛 그룹 ${JSON.stringify({ ...demo, lines: undefined })}`,
            !app && 'errlog-app 없음 (ssh.service 가 아닌 식별자로 묶여야)',
            app && (app.count !== 2 || app.message !== 'disk check failed again') && `errlog-app ${app.count}번 / ${app.message}`,
            !backup && 'backupd 없음',
            d.groups.some(g => g.lines.some(l => l.includes('only a warning'))) && '경고가 포함됨',
            d.hours !== 24 && `범위 ${d.hours}`,
        ], `${d.total}개, ${d.groups.length}곳 (${d.source}, sudo ${d.viaSudo}, 커널 ${d.kernel.source}): ${groups(d)}`)

        const h1 = await errors(DEBIAN.port, 'ops', 'debian-ops-1h', 1)
        report('25. 최근 오류, Debian 12, ops, 지난 1시간', [
            h1.hours !== 1 && `범위 ${h1.hours}`,
            h1.now - h1.since !== 3600000 && `since ${h1.now - h1.since}`,
            !h1.groups.some(g => g.source === 'errlog-demo.service') && 'errlog-demo.service 없음',
        ], `${h1.total}개, ${h1.groups.length}곳`)

        const sub = await errors(DEBIAN.port, 'subroot', 'debian-subroot')
        report('25. 최근 오류, Debian 12, subroot — sudo 에 비밀번호 필요', [
            sub.source !== undefined && `출처 ${sub.source}`,
            !sub.denied.includes('journal') && '저널 거부 표시 없음',
            !/password is required/.test(sub.sudoError ?? '') && `sudo 오류 ${sub.sudoError}`,
            sub.groups.some(g => !g.kernel) && '시스템 로그가 보임',
            sub.kernel.source !== 'dmesg' && sub.kernel.error === undefined && '커널: dmesg 도 오류도 없음',
        ], `시스템 로그: 읽을 수 없음 (${sub.denied.join(', ')} — ${sub.sudoError}); 커널 ${sub.kernel.source ?? `읽을 수 없음 (${sub.kernel.error})`}: ${groups(sub)}`)

        const a = await errors(ALPINE.port, 'subroot', 'alpine-subroot')
        const aApp = a.groups.find(g => g.source === 'errlog-app')
        report('25. 최근 오류, Alpine (BusyBox syslogd), subroot', [
            a.source !== '/var/log/messages' && `출처 ${a.source}`,
            a.format !== 'severity' && `형식 ${a.format}`,
            aApp?.count !== 2 && `errlog-app ${aApp?.count}번`,
            a.groups.find(g => g.source === 'backupd')?.priority !== 2 && 'backupd crit 아님',
            !a.groups.some(g => g.source === 'subroot') && 'local0.err (태그 없음) 없음',
            a.groups.some(g => g.lines.some(l => l.includes('only a warning'))) && '경고가 포함됨',
            a.kernel.source !== undefined && `커널 ${a.kernel.source}`,
            !/not permitted/i.test(a.kernel.error ?? '') && `dmesg 오류 ${a.kernel.error}`,
            !/password is required/.test(a.kernel.sudoError ?? '') && `dmesg sudo 오류 ${a.kernel.sudoError}`,
        ], `${a.total}개 (${a.source}, ${a.format}): ${groups(a)}; 커널 ${a.kernel.source ?? `읽을 수 없음 (${a.kernel.error} — ${a.kernel.sudoError})`}`)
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
