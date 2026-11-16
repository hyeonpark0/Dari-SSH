/**
 * Fleet Overview on real servers (scenario 33): starts its own containers (fleet-*, host ports
 * 2370-2372) and reads them all at once with the extension's code (`readHost` over a real
 * ConnectionManager, 5 at a time), plus three hosts that fail in different ways:
 *   - Debian 12 with systemd (sshtool-systemd) as ops: GNU date with nanoseconds, the failed
 *     dari-broken.service, /var/run/reboot-required with a package
 *   - Alpine (dari-openssh:test) as subroot: BusyBox (date prints %N as nothing: whole seconds), no
 *     systemd (PID 1 is not systemd), no reboot flag
 *   - Rocky 9 (firewall-rocky:test, from `npm run test:firewall`; skipped when the image is missing)
 *     as ops: rpm without a kernel package (no false "reboot pending"), no systemd
 *   - a wrong password (auth), a closed port (unreachable), a TCP server that never answers (timeout)
 * Checks the values per host, the error kinds, worst-first order, the table, and that the script
 * leaves nothing behind (/tmp and the home folder unchanged). Needs Docker and the images:
 *   docker build -t sshtool-systemd -f test/docker/Dockerfile.systemd test/docker
 *   docker build -t dari-openssh:test test/docker
 *   npm run test:fleet
 */
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { nullLogger } from '../../src/core/log'
import { mapLimit } from '../../src/core/util'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionUi } from '../../src/ssh/connection'
import { ConnectionManager } from '../../src/ssh/connectionManager'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { FLEET_SCRIPT, FleetRow, formatFleetTable, parseFleet, rankRows, readHost } from '../../src/ssh/fleet'

interface Box { name: string, port: number, user: string, image: string, systemd?: boolean }
const DEBIAN: Box = { name: 'fleet-debian', port: 2370, user: 'ops', image: 'sshtool-systemd', systemd: true }
const ALPINE: Box = { name: 'fleet-alpine', port: 2371, user: 'subroot', image: 'dari-openssh:test' }
const ROCKY: Box = { name: 'fleet-rocky', port: 2372, user: 'ops', image: 'firewall-rocky:test' }
const CLOSED_PORT = 2373
const PASSWORD = 'testpass'
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-fleet-'))

function docker (args: string[], input?: string): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env, input })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

const hasImage = (image: string): boolean => spawnSync('docker', ['image', 'inspect', image], { env }).status === 0
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

function profile (id: string, port: number, user: string, over: Partial<HostProfile> = {}): HostProfile {
    return {
        ...PROFILE_DEFAULTS, id, name: id, host: '127.0.0.1', port, user, auth: 'password',
        privateKeys: [], readyTimeout: 8000, source: 'settings', unsupported: [], ...over,
    }
}

/** Passwords by profile: "fleet-wrongpw" gets a wrong one, and gives up when asked again */
const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async (p, _user, retry) => (p.id === 'fleet-wrongpw' ? (retry ? undefined : { value: 'not-the-password', remember: false }) : { value: PASSWORD, remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: () => undefined,
}

const manager = new ConnectionManager({
    ui,
    secrets: new MemorySecretStore(),
    knownHosts: new KnownHostsStore(path.join(tmp, 'known_hosts')),
    verifyHostKeys: () => true,
    homedir: tmp,
    env: {},
    platform: 'linux',
    agentPath: () => undefined,
    x11Display: () => '',
    x11Cookie: async () => undefined,
    resolveJumpChain: () => [],
}, nullLogger)

async function waitForSsh (box: Box): Promise<void> {
    const p = profile(`wait-${box.name}`, box.port, box.user)
    for (let i = 0; i < 60; i++) {
        const conn = manager.acquire(p, { shared: false })
        try {
            await conn.connect()
            return
        } catch {
            await sleep(500)
        } finally {
            conn.unref()
        }
    }
    throw new Error(`no SSH on port ${box.port}`)
}

/** The raw script output (to show what the server printed, e.g. BusyBox date) */
async function rawOutput (p: HostProfile): Promise<string> {
    const conn = manager.acquire(p, { shared: true })
    try {
        if (conn.state !== 'connected') {
            await conn.connect()
        }
        return (await conn.exec('sh -s', { stdin: Buffer.from(FLEET_SCRIPT) })).stdout.toString('utf8')
    } finally {
        conn.unref()
    }
}

let failed = 0
function check (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

function describe (r: FleetRow): string {
    if (r.error !== undefined) {
        return `${r.state}: ${r.error}`
    }
    return `${r.state}, ${r.os}, 부하 ${r.load}/${r.cpus}, 메모리 ${r.memoryPercent}%, 스왑 ${r.swapPercent ?? '없음'}, 디스크 ${r.disk?.mount} ${r.disk?.percent}%, `
        + `systemd ${r.systemd}, 실패 유닛 ${r.failedUnits ? `[${r.failedUnits.join(', ')}]` : '-'}, 재부팅 ${r.rebootRequired} [${r.rebootReasons.join(', ')}], 시계 ${r.clockSkewSeconds}s, ${r.ms} ms`
}

/** Files in /tmp and the account's home, to see the script left nothing behind */
const leftovers = (box: Box): string => docker(['exec', box.name, 'sh', '-c', `ls -A /tmp /home/${box.user} 2>&1`])

async function main (): Promise<void> {
    const boxes = [DEBIAN, ALPINE, ...(hasImage(ROCKY.image) ? [ROCKY] : [])]
    if (!boxes.includes(ROCKY)) {
        console.log(`(${ROCKY.image} 없음 — Rocky 는 건너뜀; npm run test:firewall 이 만듦)`)
    }
    const cleanup = (): void => {
        for (const b of [DEBIAN, ALPINE, ROCKY]) {
            spawnSync('docker', ['rm', '-f', b.name], { env })
        }
    }
    cleanup()
    // Accepts TCP but never sends the SSH banner: the connection times out
    const sockets: net.Socket[] = []
    const silent = net.createServer(s => sockets.push(s))
    await new Promise<void>(r => silent.listen(0, '127.0.0.1', r))
    try {
        for (const b of boxes) {
            const systemd = b.systemd ? ['--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw'] : []
            docker(['run', '-d', '--name', b.name, ...systemd, '-p', `127.0.0.1:${b.port}:22`, b.image])
        }
        for (const b of boxes) {
            await waitForSsh(b)
        }
        docker(['exec', '-i', DEBIAN.name, 'sh', '-s'], 'touch /var/run/reboot-required && printf "linux-image-6.1.0-99-amd64\\nlibc6\\n" > /var/run/reboot-required.pkgs\n')
        for (let i = 0; i < 40 && !docker(['exec', DEBIAN.name, 'systemctl', 'list-units', '--state=failed', '--no-legend']).includes('dari-broken'); i++) {
            await sleep(500)
        }
        const before = new Map(boxes.map(b => [b.name, leftovers(b)]))

        const profiles = [
            ...boxes.map(b => profile(b.name, b.port, b.user)),
            profile('fleet-wrongpw', ALPINE.port, ALPINE.user),
            profile('fleet-closed', CLOSED_PORT, 'ops'),
            profile('fleet-silent', (silent.address() as net.AddressInfo).port, 'ops', { readyTimeout: 3000 }),
        ]
        const started = Date.now()
        const abort = new AbortController()
        const rows = await mapLimit(profiles, 5, p => readHost(p, () => manager.acquire(p, { shared: true }), abort.signal))
        const took = Date.now() - started
        const row = (id: string): FleetRow => rows.find(r => r.host === id)!

        const deb = row(DEBIAN.name)
        const debRaw = parseFleet(await rawOutput(profiles[0]))
        check('33. Debian 12 (systemd 252, GNU), ops', [
            deb.error !== undefined && `오류 ${deb.error}`,
            !deb.os?.startsWith('Debian GNU/Linux 12') && `os ${deb.os}`,
            !deb.systemd && 'systemd 아님',
            !deb.failedUnits?.includes('dari-broken.service') && '실패 유닛에 dari-broken 없음',
            !deb.rebootRequired && '재부팅 필요 아님',
            deb.rebootReasons.join(',') !== 'linux-image-6.1.0-99-amd64,libc6' && `재부팅 이유 ${deb.rebootReasons}`,
            Math.abs(deb.clockSkewSeconds ?? 99) > 2 && `시계 ${deb.clockSkewSeconds}`,
            !debRaw.clock?.precise && 'GNU date 에 나노초 없음',
            !(deb.cpus! > 0) || deb.memoryPercent === undefined || !deb.disk || deb.uptimeSeconds === undefined ? '숫자 없음' : false,
            !deb.problems.some(p => p.field === 'failed') || !deb.problems.some(p => p.field === 'reboot') ? '경고 표시 없음' : false,
        ], describe(deb))

        const alp = row(ALPINE.name)
        const alpRaw = parseFleet(await rawOutput(profiles[1]))
        check('33. Alpine (BusyBox, systemd 없음), subroot', [
            alp.error !== undefined && `오류 ${alp.error}`,
            !alp.os?.startsWith('Alpine Linux') && `os ${alp.os}`,
            alp.systemd && 'systemd 로 봄',
            alp.failedUnits !== undefined && '실패 유닛 목록이 있음',
            alp.rebootRequired && '재부팅 필요로 봄',
            Math.abs(alp.clockSkewSeconds ?? 99) > 2 && `시계 ${alp.clockSkewSeconds}`,
            alp.memoryPercent === undefined || !alp.disk ? '숫자 없음' : false,
        ], `${describe(alp)}; PID 1 = ${alpRaw.init}, date 정밀도 ${alpRaw.clock?.precise ? '나노초' : '초'}`)

        if (boxes.includes(ROCKY)) {
            const rk = row(ROCKY.name)
            const rkRaw = parseFleet(await rawOutput(profiles[2]))
            check('33. Rocky 9 (rpm, systemd 없음), ops', [
                rk.error !== undefined && `오류 ${rk.error}`,
                !rk.os?.startsWith('Rocky Linux') && `os ${rk.os}`,
                rk.systemd && 'systemd 로 봄',
                rk.rebootRequired && `재부팅 필요로 봄 (${rk.rebootReasons})`,
                Math.abs(rk.clockSkewSeconds ?? 99) > 2 && `시계 ${rk.clockSkewSeconds}`,
            ], `${describe(rk)}; PID 1 = ${rkRaw.init}`)
        }

        check('33. 실패하는 호스트는 행으로 (잘못된 비밀번호, 닫힌 포트, 응답 없는 서버)', [
            row('fleet-wrongpw').state !== 'auth' && `wrongpw ${row('fleet-wrongpw').state}`,
            row('fleet-closed').state !== 'unreachable' && `closed ${row('fleet-closed').state}`,
            row('fleet-silent').state !== 'timeout' && `silent ${row('fleet-silent').state}`,
            rows.length !== profiles.length && `행 ${rows.length}`,
        ], ['fleet-wrongpw', 'fleet-closed', 'fleet-silent'].map(id => `${id}: ${describe(row(id))}`).join(' / '))

        const ranked = rankRows(rows).map(r => r.host)
        const table = formatFleetTable(rows)
        const after = new Map(boxes.map(b => [b.name, leftovers(b)]))
        check('33. 순서·표·흔적 없음', [
            !['fleet-wrongpw', 'fleet-closed', 'fleet-silent'].every(id => ranked.indexOf(id) < 3) && `순서 ${ranked}`,
            ranked.indexOf(DEBIAN.name) > ranked.indexOf(ALPINE.name) && deb.state !== 'ok' && 'Debian (경고) 이 Alpine 뒤',
            !table.includes('dari-broken.service') && '표에 실패 유닛 없음',
            boxes.some(b => before.get(b.name) !== after.get(b.name)) && '/tmp 나 홈에 파일이 생김',
        ], `${profiles.length}개를 ${took} ms 에 (동시 5개); 순서 ${ranked.join(', ')}`)
        console.log(`\n${table}`)
    } finally {
        for (const s of sockets) {
            s.destroy()
        }
        silent.close()
        manager.disconnectAll()
        cleanup()
        fs.rmSync(tmp, { recursive: true, force: true })
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
