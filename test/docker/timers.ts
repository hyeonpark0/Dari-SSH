/**
 * systemd timers on a real server (scenario 29): starts its own container (timers-debian, host port
 * 2321) from sshtool-systemd (Debian 12, systemd 252 as PID 1), writes test timers as root
 * (dari-backup every minute, dari-broken whose service exits 3, dari-spare disabled), then over SSH:
 *   - as ops (not root; passwordless sudo only for systemctl / journalctl): the list with plain
 *     systemctl, Debian's own timers and the test ones; run now and stop / start / disable / enable
 *     through `sudo -n` (plain systemctl is "Access denied"), each change seen in the next list;
 *     status and unit files; the journal followed on a PTY until Ctrl+C, then no journalctl left
 *   - as subroot (sudo wants a password): the list still works, a change is "password"
 * Needs Docker and the sshtool-systemd image (see README.md):
 *   npm run test:timers
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import { actionCommand, classifySudoError, isAccessDenied, journalScript, statusCommand, SystemctlCommand } from '../../src/ssh/systemd'
import { parseTimerList, serviceFailed, Timer, TimerList, timerActionCommand, timerCatCommand, timersScript } from '../../src/ssh/timers'

const DEBIAN = { name: 'timers-debian', port: 2321 }
const PASSWORD = 'testpass'

const SETUP = `set -e
cat > /etc/systemd/system/dari-backup.service <<'EOF'
[Unit]
Description=Dari test backup

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo backup ran'
EOF
cat > /etc/systemd/system/dari-backup.timer <<'EOF'
[Unit]
Description=Dari test backup every minute

[Timer]
OnCalendar=*-*-* *:*:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/dari-broken.service <<'EOF'
[Unit]
Description=Dari test job that fails

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo going to fail >&2; exit 3'
EOF
cat > /etc/systemd/system/dari-broken.timer <<'EOF'
[Unit]
Description=Dari failing job timer

[Timer]
OnBootSec=1min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/dari-spare.service <<'EOF'
[Service]
Type=oneshot
ExecStart=/bin/true
EOF
cat > /etc/systemd/system/dari-spare.timer <<'EOF'
[Unit]
Description=Dari spare timer (disabled)

[Timer]
OnCalendar=weekly

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now dari-backup.timer dari-broken.timer
systemctl start dari-broken.service || true
`

function docker (args: string[], input?: string): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', input, env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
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

async function waitForSsh (port: number, user: string): Promise<Client> {
    for (let i = 0; i < 60; i++) {
        try {
            return await connect(port, user)
        } catch {
            await sleep(500)
        }
    }
    throw new Error(`no SSH on port ${port}`)
}

interface Run { code: number | null, stdout: string, stderr: string }

/** Like the extension: `sh -c` with LC_ALL=C, or a script on stdin of `sh -s` */
function exec (c: Client, command: string, stdin?: string): Promise<Run> {
    return new Promise((resolve, reject) => c.exec(stdin === undefined ? `sh -c 'LC_ALL=C; export LC_ALL; ${command.replace(/'/g, `'\\''`)}'` : 'sh -s', (err, stream) => {
        if (err) {
            return reject(err)
        }
        let stdout = ''
        let stderr = ''
        stream.on('data', (d: Buffer) => {
            stdout += d.toString('utf8')
        })
        stream.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8')
        })
        stream.on('close', (code: number | null) => resolve({ code, stdout, stderr }))
        stream.end(stdin ?? '')
    }))
}

async function list (c: Client, systemctl: SystemctlCommand = 'systemctl'): Promise<TimerList> {
    return parseTimerList((await exec(c, '', timersScript(systemctl))).stdout)
}

const find = (l: TimerList, unit: string): Timer | undefined => l.timers.find(t => t.unit === unit)

function line (t: Timer | undefined): string {
    if (!t) {
        return '(없음)'
    }
    const s = t.service
    return `${t.unit} [${t.active}/${t.enabled}] ${t.schedules.join(', ')} 다음 ${t.left ?? '-'} 마지막 ${t.passed ?? '-'} → ${t.activates}` +
        (s ? ` (${s.active}, ${s.result}${s.status ? ` ${s.status}` : ''})` : '')
}

/** The journal on a PTY (like FollowPty) until `marker` arrives, then Ctrl+C */
function followUntil (c: Client, script: string, marker: string): Promise<string> {
    return new Promise((resolve, reject) => c.exec(script, { pty: { term: 'xterm', rows: 24, cols: 120 } }, (err, stream) => {
        if (err) {
            return reject(err)
        }
        let out = ''
        const timer = setTimeout(() => {
            stream.close()
            reject(new Error(`no "${marker}" in the journal: ${out}`))
        }, 20000)
        stream.on('data', (d: Buffer) => {
            out += d.toString('utf8')
            if (out.includes(marker)) {
                clearTimeout(timer)
                stream.write('\x03')
                setTimeout(() => stream.close(), 300)
            }
        })
        stream.on('close', () => resolve(out))
    }))
}

let failed = 0
function report (title: string, problems: (string | false | undefined)[], text: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${text}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

async function main (): Promise<void> {
    spawnSync('docker', ['rm', '-f', DEBIAN.name], { env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    docker(['run', '-d', '--name', DEBIAN.name, '--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '-p', `127.0.0.1:${DEBIAN.port}:22`, 'sshtool-systemd'])
    try {
        const ops = await waitForSsh(DEBIAN.port, 'ops')
        docker(['exec', '-i', DEBIAN.name, 'sh'], SETUP)
        const sub = await connect(DEBIAN.port, 'subroot')
        try {
            const l = await list(ops)
            const backup = find(l, 'dari-backup.timer')
            const broken = find(l, 'dari-broken.timer')
            const spare = find(l, 'dari-spare.timer')
            const apt = find(l, 'apt-daily.timer')
            const tmp = find(l, 'systemd-tmpfiles-clean.timer')
            report('29. 타이머 목록, Debian 12 (systemd 252), ops — 그냥 systemctl', [
                l.problem && `문제 ${l.problem} ${l.error}`,
                l.uid === 0 && 'root 로 읽음',
                !backup && 'dari-backup 없음',
                backup && (backup.enabled !== 'enabled' || !backup.next || !backup.left || backup.schedules.join() !== 'OnCalendar=*-*-* *:*:00' || !backup.persistent) && 'dari-backup 값',
                !broken || !serviceFailed(broken.service) || broken.service?.status !== 3 ? 'dari-broken 실패(종료 3) 아님' : undefined,
                broken && broken.schedules.join() !== 'OnBootSec=1min,OnUnitActiveSec=10min' && `dari-broken 일정 ${broken.schedules.join()}`,
                l.timers[0]?.unit !== 'dari-broken.timer' && '실패한 것이 맨 앞이 아님',
                !spare || spare.enabled !== 'disabled' || spare.next !== undefined ? 'dari-spare (disabled, 다음 없음) 아님' : undefined,
                !apt?.schedules.some(s => s.startsWith('OnCalendar=')) && 'apt-daily 일정',
                tmp?.schedules.join() !== 'OnBootSec=15min,OnUnitActiveSec=1d' && `tmpfiles 일정 ${tmp?.schedules.join()}`,
            ], `${l.timers.length}개: ${l.timers.map(line).join(' | ')}`)

            // run now: plain systemctl is refused by polkit, sudo -n works
            const plain = await exec(ops, actionCommand('systemctl', 'start', 'dari-backup.service'))
            const before = find(l, 'dari-backup.timer')?.service?.lastStart
            await sleep(1100)
            const run = await exec(ops, actionCommand('sudo -n systemctl', 'start', 'dari-backup.service'))
            const afterRun = find(await list(ops), 'dari-backup.timer')
            report('29. 지금 실행 (systemctl start dari-backup.service), ops', [
                !isAccessDenied(plain.stderr) && `그냥 systemctl: ${plain.code} ${plain.stderr.trim()}`,
                run.code !== 0 && `sudo -n: ${run.code} ${run.stderr.trim()}`,
                (!afterRun?.service?.lastStart || afterRun.service.lastStart === before) && '마지막 실행 시각이 그대로',
                afterRun?.service?.result !== 'success' && `결과 ${afterRun?.service?.result}`,
            ], `그냥: ${plain.stderr.trim().split('\n')[0]}; sudo -n: 종료 ${run.code}; 마지막 실행 ${before ?? '-'} → ${afterRun?.service?.lastStart}`)

            // stop / start / disable / enable the timer through sudo -n, each seen in the next list
            const steps: string[] = []
            const problems: (string | false)[] = []
            for (const [action, check] of [
                ['stop', (t?: Timer) => t?.active === 'inactive' && !t.next],
                ['start', (t?: Timer) => t?.active === 'active' && !!t.next],
                ['disable', (t?: Timer) => t?.enabled === 'disabled' && t.active === 'active'],
                ['enable', (t?: Timer) => t?.enabled === 'enabled'],
            ] as const) {
                const r = await exec(ops, timerActionCommand('sudo -n systemctl', action, 'dari-backup.timer'))
                const t = find(await list(ops), 'dari-backup.timer')
                steps.push(`${action}: 종료 ${r.code} → ${t?.active}/${t?.enabled}, 다음 ${t?.left ?? '-'}`)
                problems.push(r.code !== 0 && `${action} 종료 ${r.code} ${r.stderr.trim()}`, !check(t) && `${action} 뒤 상태 ${t?.active}/${t?.enabled}/${t?.next}`)
            }
            report('29. 타이머 중지·시작·비활성화·활성화 (sudo -n), ops', problems, steps.join('; '))

            const status = await exec(ops, statusCommand('dari-broken.service'))
            const cat = await exec(ops, timerCatCommand(broken!))
            report('29. 서비스 상태와 유닛 파일 (타이머 + 서비스), ops', [
                !/status=3/.test(status.stdout) && '상태에 status=3 없음',
                !/# \/etc\/systemd\/system\/dari-broken\.timer/.test(cat.stdout) && '타이머 파일 없음',
                !/OnUnitActiveSec=10min/.test(cat.stdout) && 'OnUnitActiveSec 없음',
                !/# \/etc\/systemd\/system\/dari-broken\.service/.test(cat.stdout) && '서비스 파일 없음',
            ], `상태 ${status.stdout.split('\n').find(x => x.includes('Main PID') || x.includes('Process:'))?.trim()}; 유닛 파일 ${cat.stdout.split('\n').filter(x => x.startsWith('# ')).join(', ')}`)

            await exec(ops, actionCommand('sudo -n systemctl', 'start', 'dari-backup.service'))
            const journal = await followUntil(ops, journalScript('dari-backup.service', 20), 'backup ran')
            await sleep(1000)
            const left = docker(['exec', DEBIAN.name, 'sh', '-c', 'pgrep -x journalctl | wc -l']).trim()
            report('29. 서비스 저널 따라가기 (PTY, sudo -n journalctl), ops', [
                !journal.includes('backup ran') && '저널에 실행 기록 없음',
                left !== '0' && `Ctrl+C 뒤 journalctl ${left}개`,
            ], `"backup ran" ${journal.split('backup ran').length - 1}번, Ctrl+C 뒤 journalctl ${left}개`)

            const sl = await list(sub)
            const sudoList = await list(sub, 'sudo -n systemctl')
            const change = await exec(sub, timerActionCommand('sudo -n systemctl', 'stop', 'dari-backup.timer'))
            report('29. subroot — sudo 에 비밀번호 필요', [
                sl.problem && `그냥 목록 ${sl.problem}`,
                !find(sl, 'dari-backup.timer') && '목록에 dari-backup 없음',
                sudoList.problem !== 'failed' && `sudo 목록 ${sudoList.problem}`,
                classifySudoError(change.code, change.stderr) !== 'password' && `변경 ${change.code} ${change.stderr.trim()}`,
            ], `그냥 목록 ${sl.timers.length}개; sudo -n 목록: ${sudoList.error}; 중지: ${change.stderr.trim()} → ${classifySudoError(change.code, change.stderr)}`)
        } finally {
            ops.end()
            sub.end()
        }
    } finally {
        spawnSync('docker', ['rm', '-f', DEBIAN.name], { env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
