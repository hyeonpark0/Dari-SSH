/**
 * sudo for files on real servers (scenario 38): starts its own containers (sudofiles-*, host ports
 * 2397-2398) and runs the extension's sudo file backend over SSH against the real sudo:
 *   - Debian 12 (sshtool-systemd): alice (NOPASSWD: ALL) → passwordless; reads root's 600 file and
 *     lists /root; overwrites a root:www-data 640 file in place (owner, group, mode, inode and a
 *     hard link kept), creates a new file (root, 644), no temp files left. subroot (sudo with its
 *     password) → "a password is required", a wrong password is refused, the right one works for
 *     1 MB of random bytes; with sudo's credentials cached globally (timestamp_type=global) sudo
 *     still reads the password (-k), and the password is in no file; requiretty → tty. ops (sudo only
 *     for systemctl / journalctl) → password, then denied.
 *   - Alpine (dari-openssh:test, BusyBox sh): subroot with its password, binary content exact.
 *   - SEC-28: a symbolic link (absolute or relative) to a root file is refused with its target, on
 *     GNU dd (Debian) and BusyBox (Alpine); the target stays, no temp files are left.
 *   - nothing installed: package lists before and after are the same.
 * Needs Docker and the two images (see README.md):
 *   npm run test:sudofiles
 */
import { spawnSync } from 'child_process'
import { createHash, randomBytes } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { errorMessage } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { probeSudo, SudoAuth, SudoError, SudoRemoteFs, SudoSymlinkError } from '../../src/sftp/sudoFs'

const DEBIAN = { name: 'sudofiles-debian', port: 2397 }
const ALPINE = { name: 'sudofiles-alpine', port: 2398 }
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-sudofiles-'))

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
    "useradd -m -s /bin/bash alice && echo alice:testpass | chpasswd && echo 'alice ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/alice && chmod 440 /etc/sudoers.d/alice",
    "printf 'listen 80;\\n' > /etc/dari-test.conf && chown root:www-data /etc/dari-test.conf && chmod 640 /etc/dari-test.conf && ln /etc/dari-test.conf /root/dari-test.hardlink",
    "printf 'top secret\\n' > /root/secret.txt && chmod 600 /root/secret.txt",
].join('\n')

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

async function connect (port: number, user: string): Promise<SshConnection> {
    const profile: HostProfile = {
        ...PROFILE_DEFAULTS, id: `${user}-${port}`, name: `${user}@${port}`, host: '127.0.0.1', port, user, auth: 'password',
        privateKeys: [], readyTimeout: 15000, source: 'settings', unsupported: [],
    }
    const c = new SshConnection(profile, {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'known_hosts')), logger: nullLogger,
        verifyHostKeys: () => false, homedir: tmp, env: {}, platform: 'linux', agentPath: () => undefined,
    })
    await c.connect()
    return c
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function waitForSsh (port: number, user: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            (await connect(port, user)).dispose()
            return
        } catch {
            await sleep(500)
        }
    }
    throw new Error(`no SSH on port ${port}`)
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

let failed = 0
function report (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

async function check (title: string, fn: () => Promise<{ problems: (string | false | undefined)[], line: string }>): Promise<void> {
    try {
        const r = await fn()
        report(title, r.problems, r.line)
    } catch (e) {
        report(title, [errorMessage(e)], '예외')
    }
}

/**
 * SEC-28: a file in a folder another account may change (/srv/drop, 1777 like /tmp) is a link to a
 * root file; saving it through sudo is refused with the target, and nothing is written there
 */
async function symlinkCheck (c: { name: string }, rfs: SudoRemoteFs): Promise<{ problems: (string | false | undefined)[], line: string }> {
    root(c, "mkdir -p /srv/drop && chmod 1777 /srv/drop && printf 'root only\\n' > /etc/dari-guarded && chmod 600 /etc/dari-guarded && ln -sf /etc/dari-guarded /srv/drop/app.conf && ln -sf ../../etc/dari-guarded /srv/drop/rel.conf")
    let abs = ''
    let rel = ''
    for (const [p, set] of [['/srv/drop/app.conf', (v: string) => { abs = v }], ['/srv/drop/rel.conf', (v: string) => { rel = v }]] as const) {
        try {
            await rfs.writeFile(p, Buffer.from('evil\n'))
            set('saved')
        } catch (e) {
            set(e instanceof SudoSymlinkError ? `refused → ${e.target}` : errorMessage(e))
        }
    }
    const guarded = root(c, 'cat /etc/dari-guarded')
    const links = root(c, 'readlink /srv/drop/app.conf; readlink /srv/drop/rel.conf').trim().split('\n')
    const leftovers = root(c, 'ls -a /srv/drop /tmp | grep -c dari- || true').trim()
    // a regular file in the same folder is still saved in place
    root(c, "printf 'old\\n' > /srv/drop/plain.conf && chmod 640 /srv/drop/plain.conf")
    const how = await rfs.writeFile('/srv/drop/plain.conf', Buffer.from('new\n'))
    const plain = root(c, 'cat /srv/drop/plain.conf; stat -c %a /srv/drop/plain.conf')
    root(c, 'rm -rf /srv/drop /etc/dari-guarded')
    return {
        problems: [
            abs !== 'refused → /etc/dari-guarded' && `절대 링크 ${abs}`,
            rel !== 'refused → /etc/dari-guarded' && `상대 링크 ${rel}`,
            guarded !== 'root only\n' && `링크 대상 바뀜 ${JSON.stringify(guarded)}`,
            !same(links, ['/etc/dari-guarded', '../../etc/dari-guarded']) && `링크 ${links.join(',')}`,
            leftovers !== '0' && `임시 파일 ${leftovers}`,
            (how !== 'in-place' || plain !== 'new\n640\n') && `일반 파일 ${how} ${JSON.stringify(plain)}`,
        ],
        line: `절대 링크 ${abs}, 상대 링크 ${rel}, /etc/dari-guarded 그대로, 링크 그대로, /srv/drop·/tmp 에 임시 파일 없음, 같은 폴더의 일반 파일은 ${how} (모드 640 유지)`,
    }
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
        const debPackages = root(DEBIAN, 'dpkg-query -W')
        const apkPackages = root(ALPINE, 'apk info -v | sort')

        const alice = await connect(DEBIAN.port, 'alice')
        await check('38. 파일에 sudo 사용, Debian 12, alice (NOPASSWD) — root 파일 읽기·목록, 제자리 덮어쓰기 (소유자·그룹·모드·inode·하드 링크 유지), 새 파일', async () => {
            const probe = await probeSudo(alice)
            const rfs = new SudoRemoteFs(alice, { kind: 'nopasswd' })
            const secret = (await rfs.readFile('/root/secret.txt')).toString()
            const names = (await rfs.list('/root')).map(e => e.name)
            const st = await rfs.stat('/root/secret.txt')
            const before = root(DEBIAN, 'stat -c "%U %G %a %i %h" /etc/dari-test.conf').trim()
            const how = await rfs.writeFile('/etc/dari-test.conf', Buffer.from('listen 8080;\n'))
            const after = root(DEBIAN, 'stat -c "%U %G %a %i %h" /etc/dari-test.conf').trim()
            const viaLink = root(DEBIAN, 'cat /root/dari-test.hardlink')
            const created = await rfs.writeFile('/etc/dari-new.conf', Buffer.from('new\n'))
            const newAttrs = root(DEBIAN, 'stat -c "%U %G %a" /etc/dari-new.conf').trim()
            const leftovers = root(DEBIAN, 'ls -a /etc /root | grep -c dari- || true').trim()
            return {
                problems: [
                    !same(probe, { ok: true, auth: { kind: 'nopasswd' } }) && `확인 ${JSON.stringify(probe)}`,
                    secret !== 'top secret\n' && `읽기 ${JSON.stringify(secret)}`,
                    !names.includes('secret.txt') && `목록 ${names.join(',')}`,
                    (st.uid !== 0 || st.permissions !== 0o600) && `stat ${st.uid} ${st.permissions.toString(8)}`,
                    how !== 'in-place' && `쓰기 방식 ${how}`,
                    before !== after && `속성 ${before} → ${after}`,
                    viaLink !== 'listen 8080;\n' && `하드 링크 ${JSON.stringify(viaLink)}`,
                    created !== 'atomic' && `새 파일 ${created}`,
                    newAttrs !== 'root root 644' && `새 파일 속성 ${newAttrs}`,
                    leftovers !== '3' && `남은 파일 ${leftovers}`,
                ],
                line: `sudo -n → nopasswd, /root/secret.txt (600, uid 0) 읽기·/root 목록, /etc/dari-test.conf ${before} → ${how} → ${after}, 하드 링크로도 새 내용, 새 파일 ${created} ${newAttrs}, dari- 로 시작하는 파일은 원래 파일·하드 링크·새 파일 3개뿐 (임시 파일 없음)`,
            }
        })
        await check('SEC-28. 파일에 sudo 사용, Debian 12 (GNU dd) — 심볼릭 링크는 저장하지 않고 대상을 알림, 링크 대상은 그대로, 임시 파일 없음', async () => {
            return symlinkCheck(DEBIAN, new SudoRemoteFs(alice, { kind: 'nopasswd' }))
        })
        alice.dispose()

        const subroot = await connect(DEBIAN.port, 'subroot')
        await check('38. 파일에 sudo 사용, Debian 12, subroot (sudo 비밀번호) — 비밀번호 필요, 틀린 비밀번호 거부, 1 MB 무작위 바이트, 캐시된 자격 증명에도 비밀번호를 읽음, 파일에 비밀번호 없음', async () => {
            const none = await probeSudo(subroot)
            const wrong = await probeSudo(subroot, 'nope')
            const right = await probeSudo(subroot, 'testpass')
            const auth: SudoAuth = { kind: 'password', password: 'testpass' }
            const rfs = new SudoRemoteFs(subroot, auth)
            const data = randomBytes(1024 * 1024)
            const t0 = Date.now()
            await rfs.writeFile('/etc/dari-test.conf', data)
            const ms = Date.now() - t0
            const back = await rfs.readFile('/etc/dari-test.conf')
            const serverSha = root(DEBIAN, 'sha256sum /etc/dari-test.conf').split(' ')[0]
            // sudo with a credential cache that every session shares: -k still makes it read the password
            root(DEBIAN, "echo 'Defaults:subroot timestamp_type=global' > /etc/sudoers.d/zz-global && chmod 440 /etc/sudoers.d/zz-global")
            await subroot.exec("echo testpass | sudo -S -p '' -v")
            await rfs.writeFile('/etc/dari-test.conf', Buffer.from('cached\n'))
            const cached = root(DEBIAN, 'cat /etc/dari-test.conf')
            root(DEBIAN, 'rm -f /etc/sudoers.d/zz-global')
            const leaked = root(DEBIAN, 'grep -rlx testpass /etc /root /home /tmp 2>/dev/null || true').trim()
            const t1 = Date.now()
            for (let i = 0; i < 10; i++) {
                await rfs.stat('/root/secret.txt')
            }
            const statMs = (Date.now() - t1) / 10
            return {
                problems: [
                    !same(none, { ok: false, problem: 'password' }) && `비밀번호 없이 ${JSON.stringify(none)}`,
                    !same(wrong, { ok: false, problem: 'wrong-password' }) && `틀린 비밀번호 ${JSON.stringify(wrong)}`,
                    !right.ok && `맞는 비밀번호 ${JSON.stringify(right)}`,
                    sha(back) !== sha(data) && '읽은 내용 다름',
                    serverSha !== sha(data) && '서버 파일 다름',
                    cached !== 'cached\n' && `캐시 ${JSON.stringify(cached.slice(0, 40))}`,
                    leaked && `비밀번호가 든 파일 ${leaked}`,
                ],
                line: `sudo -n → password, 틀린 비밀번호 → wrong-password, testpass → 됨; 1 MB 쓰기 ${ms} ms·읽기 sha256 같음 (서버 sha256sum 도 같음); timestamp_type=global 로 캐시된 뒤에도 -k 로 비밀번호를 읽어 정상 저장; 비밀번호만 든 줄이 있는 파일 없음; sudo stat 1회 ${statMs.toFixed(0)} ms`,
            }
        })

        await check('38. 파일에 sudo 사용, Debian 12 — requiretty 면 tty, ops (sudo 는 systemctl·journalctl 만) 는 password 다음 denied', async () => {
            root(DEBIAN, "echo 'Defaults:subroot requiretty' > /etc/sudoers.d/zz-tty && chmod 440 /etc/sudoers.d/zz-tty")
            const tty = await probeSudo(subroot, 'testpass')
            let readErr = ''
            try {
                await new SudoRemoteFs(subroot, { kind: 'password', password: 'testpass' }).readFile('/root/secret.txt')
            } catch (e) {
                readErr = e instanceof SudoError ? e.problem : errorMessage(e)
            }
            root(DEBIAN, 'rm -f /etc/sudoers.d/zz-tty')
            const ops = await connect(DEBIAN.port, 'ops')
            const opsNone = await probeSudo(ops)
            const opsPw = await probeSudo(ops, 'testpass')
            ops.dispose()
            return {
                problems: [
                    !same(tty, { ok: false, problem: 'tty' }) && `requiretty ${JSON.stringify(tty)}`,
                    readErr !== 'tty' && `requiretty 읽기 ${readErr}`,
                    !same(opsNone, { ok: false, problem: 'password' }) && `ops ${JSON.stringify(opsNone)}`,
                    !same(opsPw, { ok: false, problem: 'denied' }) && `ops 비밀번호 ${JSON.stringify(opsPw)}`,
                ],
                line: `requiretty → ${tty.ok ? 'ok' : tty.problem} (파일 읽기도 SudoError ${readErr}); ops → ${opsNone.ok ? 'ok' : opsNone.problem}, 비밀번호를 주면 ${opsPw.ok ? 'ok' : opsPw.problem}`,
            }
        })
        subroot.dispose()

        const alpine = await connect(ALPINE.port, 'subroot')
        await check('38. 파일에 sudo 사용, Alpine (BusyBox sh) — subroot 비밀번호, root 파일 쓰기·읽기 (0~255 바이트), 모드 유지', async () => {
            root(ALPINE, "printf 'x\\n' > /etc/dari-test.conf && chmod 600 /etc/dari-test.conf")
            const probe = await probeSudo(alpine, 'testpass')
            const rfs = new SudoRemoteFs(alpine, { kind: 'password', password: 'testpass' })
            const every = Buffer.from(Array.from({ length: 256 * 64 }, (_, i) => i % 256))
            const how = await rfs.writeFile('/etc/dari-test.conf', every)
            const back = await rfs.readFile('/etc/dari-test.conf')
            const attrs = root(ALPINE, 'stat -c "%U %a" /etc/dari-test.conf').trim()
            return {
                problems: [
                    !probe.ok && `확인 ${JSON.stringify(probe)}`,
                    how !== 'in-place' && `쓰기 ${how}`,
                    sha(back) !== sha(every) && '내용 다름',
                    attrs !== 'root 600' && `속성 ${attrs}`,
                ],
                line: `${probe.ok ? probe.auth.kind : '실패'}, 16 KB (0~255) ${how}, sha256 같음, ${attrs}`,
            }
        })
        await check('SEC-28. 파일에 sudo 사용, Alpine (BusyBox dd, nofollow 없음) — 심볼릭 링크는 저장하지 않고 대상을 알림, 링크 대상은 그대로, 임시 파일 없음', async () => {
            return symlinkCheck(ALPINE, new SudoRemoteFs(alpine, { kind: 'password', password: 'testpass' }))
        })
        alpine.dispose()

        await check('38. 파일에 sudo 사용 — 서버에 설치한 것 없음', async () => {
            const deb = root(DEBIAN, 'dpkg-query -W')
            const apk = root(ALPINE, 'apk info -v | sort')
            return {
                problems: [deb !== debPackages && 'dpkg 목록 바뀜', apk !== apkPackages && 'apk 목록 바뀜'],
                line: '전후 `dpkg-query -W`·`apk info -v` 같음',
            }
        })
    } finally {
        for (const c of [DEBIAN, ALPINE]) {
            spawnSync('docker', ['rm', '-f', c.name], { env })
        }
        fs.rmSync(tmp, { recursive: true, force: true })
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
