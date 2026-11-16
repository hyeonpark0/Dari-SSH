/**
 * User accounts on real servers (scenario 30): starts its own containers (accounts-*, host ports
 * 2330-2331), adds accounts as root (sudo group, locked, SSH keys in a User_Alias rule, password
 * change required, expired account, system account with bash, NOPASSWD: ALL; on Alpine wheel and
 * passwd -l), logs alice in with a terminal (lastlog), then runs the accounts script over SSH and
 * checks what it parsed — and that nothing on the server changed:
 *   - Debian 12 (sshtool-systemd): ops (sudo -n only for systemctl / journalctl), subroot (sudo
 *     wants a password), admin2 (NOPASSWD: ALL → /etc/shadow, sudoers, every authorized_keys)
 *   - Alpine (dari-openssh:test, BusyBox): bob (wheel), and root through `docker exec`
 * Needs Docker and the two images (see README.md):
 *   npm run test:accounts
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import { Account, AccountList, ACCOUNTS_SCRIPT, isAdmin, parseAccounts, summarize } from '../../src/ssh/userAccounts'

const DEBIAN = { name: 'accounts-debian', port: 2330 }
const ALPINE = { name: 'accounts-alpine', port: 2331 }
const PASSWORD = 'testpass'
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }

function docker (args: string[], input?: string): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env, input })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

const root = (c: { name: string }, script: string): string => docker(['exec', c.name, 'sh', '-c', script])

const DEBIAN_SETUP = [
    'set -e',
    "useradd -m -s /bin/bash alice && echo alice:testpass | chpasswd && usermod -aG sudo alice",
    "useradd -m -s /bin/bash locked && echo locked:testpass | chpasswd && usermod -L locked",
    "useradd -m -s /bin/bash keyed && mkdir -p /home/keyed/.ssh",
    "ssh-keygen -q -t ed25519 -N '' -C keyed@laptop -f /tmp/k1 && ssh-keygen -q -t rsa -b 2048 -N '' -C ci-deploy -f /tmp/k2",
    "{ cat /tmp/k1.pub; echo '# old key below'; echo; echo \"from=\\\"10.0.0.0/8\\\",no-pty $(cat /tmp/k2.pub)\"; } > /home/keyed/.ssh/authorized_keys",
    'chown -R keyed:keyed /home/keyed/.ssh && chmod 700 /home/keyed/.ssh && chmod 600 /home/keyed/.ssh/authorized_keys',
    'mkdir -p /home/ops/.ssh && cat /tmp/k1.pub > /home/ops/.ssh/authorized_keys && chown -R ops:ops /home/ops/.ssh && chmod 700 /home/ops/.ssh',
    'useradd -m -s /bin/bash expired && echo expired:testpass | chpasswd && chage -d 0 expired',
    'useradd -m -s /bin/bash gone && usermod -e 1 gone',
    'useradd -r -s /bin/bash postgres',
    'groupadd devs && usermod -aG devs ops && usermod -aG devs alice',
    "useradd -m -s /bin/bash admin2 && echo admin2:testpass | chpasswd && echo 'admin2 ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/admin2",
    "printf '%s\\n' 'User_Alias TEAM = keyed, \\' '   locked' 'TEAM ALL=(root) /usr/bin/apt  # updates only' > /etc/sudoers.d/team",
    // sudo skips files with a dot: this rule must not count
    "echo 'keyed ALL=(ALL) ALL' > /etc/sudoers.d/old.bak",
    'chmod 440 /etc/sudoers.d/* && visudo -c >/dev/null',
].join('\n')

const ALPINE_SETUP = [
    'set -e',
    'adduser -D -s /bin/sh bob && echo bob:testpass | chpasswd && addgroup bob wheel',
    'adduser -D -s /bin/sh carol && echo carol:testpass | chpasswd && passwd -l carol',
    "echo '%wheel ALL=(ALL:ALL) ALL' > /etc/sudoers.d/wheel && chmod 440 /etc/sudoers.d/wheel",
    "ssh-keygen -q -t ed25519 -N '' -C subroot@pc -f /tmp/k1 && cat /tmp/k1.pub > /home/subroot/.ssh/authorized_keys && chown subroot:subroot /home/subroot/.ssh/authorized_keys",
].join('\n')

/** What must stay the same: account files, sudoers, keys */
const CHECKSUM = 'cat /etc/passwd /etc/shadow /etc/group /etc/sudoers /etc/sudoers.d/* /home/*/.ssh/authorized_keys 2>/dev/null | md5sum'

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

/** A terminal login: sshd writes lastlog and wtmp */
async function terminalLogin (port: number, user: string): Promise<void> {
    const c = await connect(port, user)
    await new Promise<void>((resolve, reject) => c.shell({ term: 'xterm' }, (err, stream) => {
        if (err) {
            return reject(err)
        }
        stream.on('data', () => undefined)
        setTimeout(resolve, 1000)
    }))
    c.end()
}

async function accounts (port: number, user: string): Promise<AccountList> {
    const c = await connect(port, user)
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
            stream.end(ACCOUNTS_SCRIPT)
        }))
        return parseAccounts(stdout)
    } finally {
        c.end()
    }
}

function get (list: AccountList, name: string): Account {
    const a = list.accounts.find(x => x.name === name)
    if (!a) {
        throw new Error(`no account ${name}`)
    }
    return a
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const people = (l: AccountList): string => l.accounts.filter(a => a.person).map(a => a.name).join(',')
const keys = (a: Account): string => a.keys === 'denied' ? '읽을 수 없음' : a.keys ? `${a.keys.count}개` : '-'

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
        spawnSync('docker', ['rm', '-f', c.name], { env })
    }
    docker(['run', '-d', '--name', DEBIAN.name, '--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '-p', `127.0.0.1:${DEBIAN.port}:22`, 'sshtool-systemd'])
    docker(['run', '-d', '--name', ALPINE.name, '-p', `127.0.0.1:${ALPINE.port}:22`, 'dari-openssh:test'])
    try {
        await waitForSsh(DEBIAN.port, 'ops')
        await waitForSsh(ALPINE.port, 'subroot')
        root(DEBIAN, DEBIAN_SETUP)
        root(ALPINE, ALPINE_SETUP)
        await terminalLogin(DEBIAN.port, 'alice')
        const before = [root(DEBIAN, CHECKSUM), root(ALPINE, CHECKSUM)]

        const ops = await accounts(DEBIAN.port, 'ops')
        const o = get(ops, 'ops')
        report('30. 사용자 계정, Debian 12, ops — sudo -n 은 systemctl·journalctl 만', [
            ops.access !== 'self' && `접근 ${ops.access}`,
            (ops.shadowRead || ops.sudoersRead) && 'shadow/sudoers 를 읽었다고 함',
            people(ops) !== 'root,subroot,ops,alice,locked,keyed,expired,gone,admin2' && `사람 ${people(ops)}`,
            !same(ops.accounts.filter(a => !a.person && a.loginShell).map(a => a.name), ['postgres']) && '로그인 셸 있는 시스템 계정',
            !o.current && '현재 계정 표시 없음',
            !(o.sudo?.known && o.sudo.nopasswd && !o.sudo.all) && `ops sudo (sudo -l) ${JSON.stringify(o.sudo)}`,
            !same(get(ops, 'alice').sudo?.groups, ['sudo']) && 'alice sudo 그룹',
            get(ops, 'alice').sudo?.known !== false && 'alice 는 추정이어야',
            get(ops, 'alice').lastLogin?.source !== 'lastlog' && `alice 마지막 로그인 ${JSON.stringify(get(ops, 'alice').lastLogin)}`,
            get(ops, 'keyed').keys !== 'denied' && 'keyed 키는 읽을 수 없어야',
            keys(o) !== '1개' && `ops 키 ${keys(o)}`,
            !same(o.groups, ['ops', 'devs']) && `ops 그룹 ${o.groups.join(',')}`,
            !ops.tools.includes('usermod') && `도구 ${ops.tools.join(' ')}`,
        ], `사람 ${people(ops)}; 요약 ${JSON.stringify(summarize(ops))}; ops sudo -l: ${o.sudo?.rules.map(r => r.line).join(' | ')}; alice ${get(ops, 'alice').lastLogin?.from} (lastlog); ops 키 ${keys(o)}, keyed 키 ${keys(get(ops, 'keyed'))}`)

        const sub = await accounts(DEBIAN.port, 'subroot')
        report('30. 사용자 계정, Debian 12, subroot — sudo 에 비밀번호 필요', [
            sub.access !== 'self' && `접근 ${sub.access}`,
            !/password is required/.test(sub.sudoError ?? '') && `sudo 오류 ${sub.sudoError}`,
            get(sub, 'subroot').sudo !== undefined && 'subroot sudo 를 안다고 함',
        ], `접근 ${sub.access} (${sub.sudoError}), 비밀번호 상태·sudo 규칙 모름`)

        const adm = await accounts(DEBIAN.port, 'admin2')
        const pw = (n: string): string => {
            const p = get(adm, n).password
            return p ? `${p.state}${p.mustChange ? '+변경필요' : ''}${p.accountExpired ? '+계정만료' : ''}` : '?'
        }
        const keyed = get(adm, 'keyed')
        report('30. 사용자 계정, Debian 12, admin2 — NOPASSWD: ALL', [
            (adm.access !== 'sudo' || !adm.shadowRead || !adm.sudoersRead || !adm.keysAsRoot) && `접근 ${adm.access} shadow ${adm.shadowRead} sudoers ${adm.sudoersRead}`,
            pw('locked') !== 'locked' && `locked ${pw('locked')}`,
            pw('keyed') !== 'nopassword' && `keyed ${pw('keyed')}`,
            pw('expired') !== 'set+변경필요' && `expired ${pw('expired')}`,
            pw('gone') !== 'nopassword+계정만료' && `gone ${pw('gone')}`,
            !same(keyed.sudo?.rules.map(r => [r.file, r.all]), [['/etc/sudoers.d/team', false]]) && `keyed 규칙 ${JSON.stringify(keyed.sudo?.rules)}`,
            !same(adm.accounts.filter(isAdmin).map(a => a.name), ['root', 'subroot', 'ops', 'alice', 'locked', 'keyed', 'admin2']) && `관리자 ${adm.accounts.filter(isAdmin).map(a => a.name)}`,
            !(get(adm, 'admin2').sudo?.nopasswd && get(adm, 'admin2').sudo?.all) && 'admin2 NOPASSWD ALL',
            (keyed.keys === 'denied' || keyed.keys?.count !== 2 || keyed.keys.fingerprints.length !== 2) && `keyed 키 ${JSON.stringify(keyed.keys)}`,
            !same(adm.adminGroups, ['sudo']) && `관리 그룹 ${adm.adminGroups}`,
        ], `비밀번호: locked=${pw('locked')}, keyed=${pw('keyed')}, expired=${pw('expired')}, gone=${pw('gone')}; sudo 가능 ${adm.accounts.filter(isAdmin).map(a => a.name).join(',')}; keyed 규칙 "${keyed.sudo?.rules[0]?.line}" (old.bak 무시); keyed 키 ${keys(keyed)}: ${keyed.keys !== 'denied' ? keyed.keys?.fingerprints.map(f => f.split(' ').pop()).join(' ') : ''}`)

        const bob = await accounts(ALPINE.port, 'bob')
        report('30. 사용자 계정, Alpine (BusyBox), bob — wheel, login.defs·lastlog·wtmp 없음', [
            people(bob) !== 'root,subroot,bob,carol' && `사람 ${people(bob)}`,
            bob.uidMin !== 1000 && `UID_MIN ${bob.uidMin}`,
            bob.lastLogSource !== undefined && `lastlog ${bob.lastLogSource}`,
            !same(get(bob, 'bob').sudo?.groups, ['wheel']) && 'bob wheel',
            !same(bob.tools, ['passwd', 'adduser', 'addgroup', 'delgroup']) && `도구 ${bob.tools.join(' ')}`,
            get(bob, 'subroot').keys !== 'denied' && 'subroot 키는 읽을 수 없어야',
        ], `사람 ${people(bob)}; bob sudo 추정 (wheel); 도구 ${bob.tools.join(' ')}; subroot 키 ${keys(get(bob, 'subroot'))}`)

        const alpineRoot = parseAccounts(docker(['exec', '-i', ALPINE.name, 'sh', '-s'], ACCOUNTS_SCRIPT))
        report('30. 사용자 계정, Alpine (BusyBox), root (docker exec)', [
            alpineRoot.access !== 'root' && `접근 ${alpineRoot.access}`,
            get(alpineRoot, 'carol').password?.state !== 'locked' && `carol ${get(alpineRoot, 'carol').password?.state}`,
            !same(get(alpineRoot, 'bob').sudo?.rules.map(r => r.file), ['/etc/sudoers.d/wheel']) && 'bob %wheel 규칙',
            keys(get(alpineRoot, 'subroot')) !== '1개' && `subroot 키 ${keys(get(alpineRoot, 'subroot'))}`,
        ], `carol ${get(alpineRoot, 'carol').password?.state}, bob 규칙 ${get(alpineRoot, 'bob').sudo?.rules[0]?.line}, subroot 키 ${keys(get(alpineRoot, 'subroot'))}`)

        const after = [root(DEBIAN, CHECKSUM), root(ALPINE, CHECKSUM)]
        report('30. 사용자 계정 — 서버는 그대로 (읽기만)', [!same(before, after) && '계정·sudoers·키 파일이 바뀜'], `passwd·shadow·group·sudoers·authorized_keys 체크섬 같음`)
    } finally {
        for (const c of [DEBIAN, ALPINE]) {
            spawnSync('docker', ['rm', '-f', c.name], { env })
        }
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
