/**
 * authorized_keys manager on real servers (scenario 33): starts its own containers (authkeys-*, host
 * ports 2370-2371), then reads and writes authorized_keys over SSH with the extension's scripts and
 * checks the result against the real sshd and ssh-keygen:
 *   - Debian 12 (sshtool-systemd): ops (password, sudo -n only for systemctl / journalctl) adds a key
 *     to a missing file (700 / 600), logs in with it (the key in use is known), adds a second key with
 *     from="…" options (mode 640 and group kept, backup), fingerprints = `ssh-keygen -lf`, a file
 *     changed by root since it was read is not overwritten, removing a key stops its logins, a
 *     symlink / root-owned / not writable file is refused; alice (NOPASSWD: ALL) reads keyed's files
 *     through sudo -n (options with quoted commas, broken lines, authorized_keys2), ops and subroot
 *     get the sudo problem; sshd_config.d with PasswordAuthentication no → password login off (same
 *     as `sshd -T`), and the last key in use is refused
 *   - Alpine (dari-openssh:test, BusyBox): subroot adds a key; without sha256sum the write check
 *     falls back to cksum
 *   - optional: the key from Git's ssh-agent is recognised as the key in use
 * Needs Docker and the two images (see README.md):
 *   npm run test:authkeys
 */
import { spawnSync } from 'child_process'
import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { utils } from 'ssh2'
import { nullLogger } from '../../src/core/log'
import { errorMessage } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import {
    allKeys, appendKeys, AuthorizedKeys, blobId, checkRemoval, hashOf, isKey, keygenLine, KeyFile, KeyFileName, parseNewKeys, parseReadOutput,
    parseWriteOutput, posixCksum, readScript, removeLines, WriteResult, writeScript,
} from '../../src/ssh/authorizedKeys'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { classifySudoError } from '../../src/ssh/systemd'
import { generateKey } from '../../src/ssh/keySetup'

const DEBIAN = { name: 'authkeys-debian', port: 2370 }
const ALPINE = { name: 'authkeys-alpine', port: 2371 }
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-authkeys-'))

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
    'groupadd devs && usermod -aG devs ops',
    'useradd -m -s /bin/bash keyed && mkdir -p /home/keyed/.ssh',
    "ssh-keygen -q -t ed25519 -N '' -C keyed@laptop -f /tmp/k1 && ssh-keygen -q -t rsa -b 3072 -N '' -C 'ci deploy' -f /tmp/k2 && ssh-keygen -q -t ecdsa -b 521 -N '' -C old -f /tmp/k3",
    // comment, key, blank line, options with quoted commas and an escaped quote, a cut-off key, a key with CRLF
    "{ echo '# laptop'; cat /tmp/k1.pub; echo; printf '%s %s\\n' 'from=\"10.0.0.0/8,192.168.0.0/16\",command=\"echo \\\"hi, there\\\"\",no-pty' \"$(cat /tmp/k2.pub)\";",
    "  echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA== cut-off'; printf '%s\\r\\n' \"$(cat /tmp/k1.pub | cut -d' ' -f1,2) crlf\"; } > /home/keyed/.ssh/authorized_keys",
    'cat /tmp/k3.pub > /home/keyed/.ssh/authorized_keys2',
    'chown -R keyed:keyed /home/keyed/.ssh && chmod 700 /home/keyed/.ssh && chmod 600 /home/keyed/.ssh/authorized_keys*',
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

function connection (port: number, user: string, over: Partial<HostProfile> = {}, agent?: string): SshConnection {
    const profile: HostProfile = {
        ...PROFILE_DEFAULTS, id: `${user}-${port}`, name: `${user}@${port}`, host: '127.0.0.1', port, user, auth: 'password',
        privateKeys: [], readyTimeout: 15000, source: 'settings', unsupported: [], ...over,
    }
    return new SshConnection(profile, {
        ui: over.auth && over.auth !== 'password' ? { ...ui, askPassword: async () => undefined } : ui,
        secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, 'known_hosts')), logger: nullLogger,
        verifyHostKeys: () => false, homedir: tmp, env: {}, platform: 'linux', agentPath: () => agent,
    })
}

async function connect (port: number, user: string, over: Partial<HostProfile> = {}, agent?: string): Promise<SshConnection> {
    const c = connection(port, user, over, agent)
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

async function read (conn: SshConnection, user?: string): Promise<AuthorizedKeys> {
    const nonce = randomBytes(8).toString('hex')
    const r = await conn.exec('sh -s', { stdin: Buffer.from(readScript(user, nonce)) })
    return parseReadOutput(r.stdout, nonce)
}

async function write (conn: SshConnection, f: KeyFile, content: string): Promise<WriteResult> {
    const r = await conn.exec('sh -s', { stdin: Buffer.from(writeScript(f.path, f.state === 'ok' && f.hash ? f.hash : 'missing', content)) })
    return parseWriteOutput(r.stdout.toString('utf8') + r.stderr)
}

const file = (k: AuthorizedKeys, name: KeyFileName = 'authorized_keys'): KeyFile => k.files.find(f => f.name === name)!

/** A key pair written to tmp (for SshConnection), with its public line */
function newKey (name: string, type: 'ed25519' | 'rsa'): { path: string, pub: string } {
    const pair = type === 'ed25519' ? generateKey(name) : (() => {
        const p = utils.generateKeyPairSync('rsa', { bits: 2048, comment: name })
        return { privateKey: p.private, publicKey: p.public.trim() }
    })()
    const p = path.join(tmp, name)
    fs.writeFileSync(p, pair.privateKey, { mode: 0o600 })
    return { path: p, pub: pair.publicKey }
}

async function canLogin (port: number, user: string, keyPath: string): Promise<boolean> {
    try {
        (await connect(port, user, { auth: 'publicKey', privateKeys: [keyPath] })).dispose()
        return true
    } catch {
        return false
    }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const fpOf = (pub: string): string => parseNewKeys(pub).keys[0].fingerprint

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

/** ssh-keygen -lf on the server, as root (it keeps the \r of a CRLF line in the comment; the list shows the comment without it) */
const keygen = (c: { name: string }, f: string): string[] => root(c, `ssh-keygen -lf ${f}`).replace(/\r/g, '').trim().split('\n')
const ours = (f: KeyFile): string[] => f.lines.filter(isKey).map(keygenLine)

async function main (): Promise<void> {
    for (const c of [DEBIAN, ALPINE]) {
        spawnSync('docker', ['rm', '-f', c.name], { env })
    }
    docker(['run', '-d', '--name', DEBIAN.name, '--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '-p', `127.0.0.1:${DEBIAN.port}:22`, 'sshtool-systemd'])
    docker(['run', '-d', '--name', ALPINE.name, '-p', `127.0.0.1:${ALPINE.port}:22`, 'dari-openssh:test'])
    let agentPid: string | undefined
    try {
        await waitForSsh(DEBIAN.port, 'ops')
        await waitForSsh(ALPINE.port, 'subroot')
        root(DEBIAN, DEBIAN_SETUP)
        const keyA = newKey('id_a', 'ed25519')
        const keyB = newKey('id_b', 'rsa')
        const keyC = newKey('id_c', 'ed25519')

        const ops = await connect(DEBIAN.port, 'ops')
        await check('33. authorized_keys, Debian 12, ops — 파일이 없을 때 키 추가 (비밀번호 로그인)', async () => {
            const k = await read(ops)
            const f = file(k)
            const r = await write(ops, f, appendKeys('', [keyA.pub]))
            const perms = root(DEBIAN, 'stat -c "%a %U %G" /home/ops/.ssh /home/ops/.ssh/authorized_keys; ls -A /home/ops/.ssh').trim().split('\n')
            const login = await canLogin(DEBIAN.port, 'ops', keyA.path)
            return {
                problems: [
                    !same([f.state, k.files[1].state], ['missing', 'missing']) && `상태 ${f.state}/${k.files[1].state}`,
                    ops.authInfo?.method !== 'password' && `로그인 방법 ${ops.authInfo?.method}`,
                    k.sshd.passwordLogin !== 'yes' && `비밀번호 로그인 ${k.sshd.passwordLogin}`,
                    !r.ok && `쓰기 ${JSON.stringify(r)}`,
                    !same(perms, ['700 ops ops', '600 ops ops', 'authorized_keys']) && `권한·파일 ${perms.join(' | ')}`,
                    !login && '새 키로 로그인 실패',
                ],
                line: `읽기: 두 파일 없음, sshd 비밀번호 로그인 ${k.sshd.passwordLogin}, 이 연결 ${ops.authInfo?.method} → 쓰기 ${r.ok ? r.hash.split(' ')[0] : '실패'}, ${perms.slice(0, 2).join(' / ')}, ~/.ssh 에 남은 임시 파일 없음 (${perms[2]}), 그 키로 로그인 성공`,
            }
        })

        const byKeyA = await connect(DEBIAN.port, 'ops', { auth: 'publicKey', privateKeys: [keyA.path] })
        await check('33. authorized_keys, Debian 12, ops — 키 로그인 (쓰는 키 표시), 옵션 있는 두 번째 키, 권한·그룹·백업 유지, 지문 = ssh-keygen -lf', async () => {
            root(DEBIAN, 'chmod 640 /home/ops/.ssh/authorized_keys && chgrp devs /home/ops/.ssh/authorized_keys')
            const k = await read(byKeyA)
            const inUse = byKeyA.authInfo?.publicKey ? blobId(byKeyA.authInfo.publicKey) : undefined
            const marked = allKeys(k).filter(x => blobId(x.key.blob) === inUse).map(x => x.key.fingerprint)
            const f = file(k)
            const line = `from="10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",no-pty ${keyB.pub}`
            const r = await write(byKeyA, f, appendKeys(f.text, [line]))
            const attrs = root(DEBIAN, 'stat -c "%a %U %G" /home/ops/.ssh/authorized_keys /home/ops/.ssh/authorized_keys.dari-bak').trim().split('\n')
            const backup = root(DEBIAN, 'cat /home/ops/.ssh/authorized_keys.dari-bak')
            const after = await read(byKeyA)
            const loginB = await canLogin(DEBIAN.port, 'ops', keyB.path)
            const server = keygen(DEBIAN, '/home/ops/.ssh/authorized_keys')
            return {
                problems: [
                    byKeyA.authInfo?.method !== 'publickey' && `로그인 방법 ${byKeyA.authInfo?.method}`,
                    !same(marked, [fpOf(keyA.pub)]) && `쓰는 키 ${marked}`,
                    !same([f.mode, f.gid !== undefined], ['640', true]) && `모드 ${f.mode}`,
                    !r.ok && `쓰기 ${JSON.stringify(r)}`,
                    !same(attrs, ['640 ops devs', '640 ops devs']) && `속성 ${attrs.join(' | ')}`,
                    backup !== f.text && '백업 내용',
                    !same(file(after).lines.filter(isKey).map(x => x.options.map(o => o.name).join(',')), ['', 'from,no-pty']) && '옵션',
                    !loginB && 'from= 옵션 키로 로그인 실패',
                    !same(ours(file(after)), server) && `지문 ${ours(file(after))} ≠ ${server}`,
                ],
                line: `이 연결의 키 ${marked[0]} 표시, from="…,172.16.0.0/12,…",no-pty 키 추가 → ${attrs[0]} (백업 ${attrs[1]}), 그 키로 로그인 성공, ssh-keygen -lf 와 같음: ${server.map(s => s.split(' ').slice(0, 2).join(' ')).join(' / ')}`,
            }
        })

        await check('33. authorized_keys, Debian 12, ops — 읽은 뒤 바뀐 파일은 덮어쓰지 않음, 지운 키는 로그인 안 됨', async () => {
            const k = await read(byKeyA)
            const f = file(k)
            const keyBLine = f.lines.find(x => isKey(x) && x.fingerprint === fpOf(keyB.pub))!.line
            root(DEBIAN, "echo '# added by root' >> /home/ops/.ssh/authorized_keys")
            const stale = await write(byKeyA, f, removeLines(f.text, [keyBLine]))
            const kept = root(DEBIAN, 'cat /home/ops/.ssh/authorized_keys')
            const fresh = file(await read(byKeyA))
            const ok = await write(byKeyA, fresh, removeLines(fresh.text, [keyBLine]))
            const loginB = await canLogin(DEBIAN.port, 'ops', keyB.path)
            const loginA = await canLogin(DEBIAN.port, 'ops', keyA.path)
            const leftovers = root(DEBIAN, 'ls -A /home/ops/.ssh').trim().split('\n')
            return {
                problems: [
                    (stale.ok || stale.reason !== 'changed') && `바뀐 파일 ${JSON.stringify(stale)}`,
                    !(kept.includes('# added by root') && kept.includes(keyB.pub.split(' ')[1])) && 'root 가 쓴 내용이 사라짐',
                    !ok.ok && `다시 쓰기 ${JSON.stringify(ok)}`,
                    loginB && '지운 키로 로그인됨',
                    !loginA && '남은 키로 로그인 실패',
                    !same(leftovers, ['authorized_keys', 'authorized_keys.dari-bak']) && `남은 파일 ${leftovers}`,
                ],
                line: `root 가 한 줄 추가한 뒤 쓰기 → ${stale.ok ? 'ok' : stale.reason} (root 의 줄 그대로), 다시 읽고 지우기 → ok, 지운 키 로그인 거부, 남은 키 로그인 성공, ~/.ssh: ${leftovers.join(' ')}`,
            }
        })

        await check('33. authorized_keys, Debian 12, ops — 심볼릭 링크·root 소유·쓸 수 없는 파일은 그대로', async () => {
            root(DEBIAN, 'ln -s authorized_keys /home/ops/.ssh/authorized_keys2')
            const k1 = await read(byKeyA)
            const link = await write(byKeyA, file(k1, 'authorized_keys2'), '')
            root(DEBIAN, 'rm /home/ops/.ssh/authorized_keys2 && echo "# root" > /home/ops/.ssh/authorized_keys2 && chmod 666 /home/ops/.ssh/authorized_keys2')
            const owner = await write(byKeyA, file(await read(byKeyA), 'authorized_keys2'), '')
            root(DEBIAN, 'chmod 644 /home/ops/.ssh/authorized_keys2')
            const ro = await write(byKeyA, file(await read(byKeyA), 'authorized_keys2'), '')
            const content = root(DEBIAN, 'cat /home/ops/.ssh/authorized_keys2')
            root(DEBIAN, 'rm /home/ops/.ssh/authorized_keys2')
            const f2 = file(k1, 'authorized_keys2')
            return {
                problems: [
                    !(f2.state === 'ok' && f2.symlink) && `링크 표시 ${f2.state} ${f2.symlink}`,
                    (link.ok || link.reason !== 'symlink') && `링크 ${JSON.stringify(link)}`,
                    (owner.ok || owner.reason !== 'owner' || owner.detail !== '0') && `소유자 ${JSON.stringify(owner)}`,
                    (ro.ok || ro.reason !== 'readonly') && `읽기 전용 ${JSON.stringify(ro)}`,
                    content !== '# root\n' && '내용이 바뀜',
                ],
                line: `링크 → ${link.ok ? 'ok' : link.reason}, root 소유 666 → ${owner.ok ? 'ok' : `${owner.reason} ${owner.detail}`}, 644 → ${ro.ok ? 'ok' : ro.reason}, 내용 그대로`,
            }
        })

        await check('33. authorized_keys, Debian 12 — 다른 계정 keyed: alice (NOPASSWD: ALL) 는 sudo -n 으로, ops·subroot 는 sudo 문제', async () => {
            const alice = await connect(DEBIAN.port, 'alice')
            const k = await read(alice, 'keyed')
            const sub = await connect(DEBIAN.port, 'subroot')
            const s = await read(sub, 'keyed')
            const o = await read(ops, 'keyed')
            let none = ''
            try {
                await read(alice, 'nosuchuser')
            } catch (e) {
                none = errorMessage(e)
            }
            alice.dispose()
            sub.dispose()
            const f = file(k)
            const kinds = f.lines.map(x => x.kind).join(',')
            const opt = f.lines.filter(isKey).find(x => x.options.length)
            const server = [...keygen(DEBIAN, '/home/keyed/.ssh/authorized_keys'), ...keygen(DEBIAN, '/home/keyed/.ssh/authorized_keys2')]
            const mine = [...ours(f), ...ours(file(k, 'authorized_keys2'))]
            const cls = (x: AuthorizedKeys) => x.sudoError ? classifySudoError(x.sudoError.code, x.sudoError.message) : '-'
            return {
                problems: [
                    !same([k.target, k.readOnly, k.via], ['keyed', true, 'sudo']) && `alice ${k.target} ${k.readOnly} ${k.via}`,
                    kinds !== 'comment,key,blank,key,invalid,key' && `줄 ${kinds}`,
                    !same(opt?.options, [{ name: 'from', value: '10.0.0.0/8,192.168.0.0/16' }, { name: 'command', value: 'echo "hi, there"' }, { name: 'no-pty' }]) && `옵션 ${JSON.stringify(opt?.options)}`,
                    !same(mine, server) && `지문 ${mine} ≠ ${server}`,
                    !same([cls(o), o.files[0].state], ['password', 'denied']) && `ops ${cls(o)} ${o.files[0].state}`,
                    !same([cls(s), s.files[0].state], ['password', 'denied']) && `subroot ${cls(s)} ${s.files[0].state}`,
                    !/no account nosuchuser/.test(none) && `없는 계정 ${none}`,
                ],
                line: `alice → sudo, 보기 전용, 줄 ${kinds} (잘린 키: ${f.lines.find(x => x.kind === 'invalid')?.kind === 'invalid' ? (f.lines.find(x => x.kind === 'invalid') as { error: string }).error : ''}), 옵션 command="echo \\"hi, there\\"", authorized_keys2 의 ECDSA 521 포함 지문 ${server.length}개 ssh-keygen 과 같음; ops (${o.sudoError?.message}) · subroot → password, 파일 denied; 없는 계정 → "${none}"`,
            }
        })

        await check('33. authorized_keys, Debian 12 — sshd_config.d 의 PasswordAuthentication no (sshd -T 와 같음), 마지막 키 지우기 거부', async () => {
            root(DEBIAN, "printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' > /etc/ssh/sshd_config.d/10-dari.conf")
            const k = await read(byKeyA)
            const t = root(DEBIAN, 'sshd -T 2>/dev/null | grep -E "^(passwordauthentication|kbdinteractiveauthentication) "').trim().split('\n').sort()
            root(DEBIAN, 'rm /etc/ssh/sshd_config.d/10-dari.conf')
            const f = file(k)
            const keyALine = f.lines.find(x => isKey(x) && x.fingerprint === fpOf(keyA.pub))!.line
            const c = checkRemoval(k, [{ file: 'authorized_keys', line: keyALine }], blobId(byKeyA.authInfo!.publicKey!), false)
            const c2 = checkRemoval(k, [{ file: 'authorized_keys', line: keyALine }], blobId(byKeyA.authInfo!.publicKey!), true)
            return {
                problems: [
                    k.sshd.passwordLogin !== 'no' && `비밀번호 로그인 ${k.sshd.passwordLogin}`,
                    !same(t, ['kbdinteractiveauthentication no', 'passwordauthentication no']) && `sshd -T ${t}`,
                    !(c.refuse && c.inUse && c.lastKey) && `거부 ${JSON.stringify(c)}`,
                    c2.refuse && '비밀번호로 접속했는데도 거부',
                ],
                line: `읽은 설정 PasswordAuthentication ${k.sshd.passwordAuthentication}, KbdInteractive ${k.sshd.kbdInteractiveAuthentication} → 비밀번호 로그인 ${k.sshd.passwordLogin} (sshd -T: ${t.join(', ')}); 쓰는 마지막 키 지우기 → 거부, 비밀번호로 접속한 연결이면 허용`,
            }
        })

        await check('33. authorized_keys, Alpine (BusyBox), subroot — 키 추가, sha256sum 없으면 cksum 으로 확인', async () => {
            const sub = await connect(ALPINE.port, 'subroot')
            const k = await read(sub)
            const f = file(k)
            const first = await write(sub, f, appendKeys(f.text, [keyA.pub]))
            const login = await canLogin(ALPINE.port, 'subroot', keyA.path)
            root(ALPINE, 'mv /usr/bin/sha256sum /usr/bin/sha256sum.off')
            const k2 = await read(sub)
            const content = appendKeys(file(k2).text, [keyC.pub])
            const second = await write(sub, file(k2), content)
            root(ALPINE, 'echo "# root" >> /home/subroot/.ssh/authorized_keys')
            const stale = await write(sub, file(k2), content)
            root(ALPINE, 'mv /usr/bin/sha256sum.off /usr/bin/sha256sum')
            const loginC = await canLogin(ALPINE.port, 'subroot', keyC.path)
            const after = file(await read(sub))
            sub.dispose()
            const server = keygen(ALPINE, '/home/subroot/.ssh/authorized_keys')
            const perms = root(ALPINE, 'stat -c "%a %U" /home/subroot/.ssh/authorized_keys').trim()
            return {
                problems: [
                    !first.ok && `첫 쓰기 ${JSON.stringify(first)}`,
                    !login && '로그인 실패',
                    !(second.ok && second.hash === `cksum ${posixCksum(Buffer.from(content))}`) && `cksum 쓰기 ${JSON.stringify(second)}`,
                    (stale.ok || stale.reason !== 'changed') && `cksum 으로 바뀐 것 감지 ${JSON.stringify(stale)}`,
                    !loginC && '세 번째 키로 로그인 실패',
                    !same(ours(after), server) && `지문 ${ours(after)} ≠ ${server}`,
                    hashOf(Buffer.from(after.text)).sha256 !== after.hash?.sha256 && '해시',
                    perms !== '600 subroot' && `권한 ${perms}`,
                ],
                line: `sha256 로 추가 → 로그인 성공; sha256sum 을 치우면 → ${second.ok ? second.hash : '실패'} (이 PC 에서 계산한 값과 같음), root 가 한 줄 더한 뒤 → ${stale.ok ? 'ok' : stale.reason}; 키 ${server.length}개 지문 ssh-keygen 과 같음, ${perms}`,
            }
        })

        // Git for Windows' ssh-agent (a Cygwin socket, read by ssh2's CygwinAgent); skipped when missing
        const agentOut = spawnSync('ssh-agent', ['-s'], { encoding: 'utf8' })
        const sock = /SSH_AUTH_SOCK=([^;]+);/.exec(agentOut.stdout ?? '')?.[1]
        agentPid = /SSH_AGENT_PID=(\d+);/.exec(agentOut.stdout ?? '')?.[1]
        if (sock && agentPid) {
            await check('33. authorized_keys, Debian 12 — SSH 에이전트의 키로 로그인하면 그 키를 쓰는 키로 표시', async () => {
                const winSock = process.platform === 'win32' ? spawnSync('cygpath', ['-w', sock], { encoding: 'utf8' }).stdout.trim() : sock
                const add = spawnSync('ssh-add', [keyC.path, keyA.path], { encoding: 'utf8', env: { ...process.env, SSH_AUTH_SOCK: sock } })
                const conn = await connect(DEBIAN.port, 'ops', { auth: 'agent' }, winSock)
                const k = await read(conn)
                conn.dispose()
                const used = conn.authInfo?.publicKey ? blobId(conn.authInfo.publicKey) : undefined
                const marked = allKeys(k).filter(x => blobId(x.key.blob) === used).map(x => x.key.fingerprint)
                return {
                    problems: [
                        add.status !== 0 && `ssh-add ${add.stderr}`,
                        conn.authInfo?.method !== 'agent' && `방법 ${conn.authInfo?.method}`,
                        !same(marked, [fpOf(keyA.pub)]) && `표시 ${marked}`,
                    ],
                    line: `에이전트에 키 2개 (첫 번째는 서버에 없는 키) → 로그인 ${conn.authInfo?.method}, 서버가 받아들인 키 ${marked[0]} 표시`,
                }
            })
        } else {
            console.log('\n(ssh-agent 없음: 에이전트 확인은 건너뜀)')
        }
        byKeyA.dispose()
        ops.dispose()
    } finally {
        if (agentPid) {
            spawnSync('ssh-agent', ['-k'], { env: { ...process.env, SSH_AGENT_PID: agentPid } })
        }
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
