/**
 * Network on real servers (scenario 28): starts its own containers (netinfo-*, host ports
 * 2310-2312) on the default bridge plus a user-defined network with IPv6 (a second interface with
 * a global IPv6 address), reads the network report over SSH and tests reachability from each server:
 *   - Debian 12 slim with systemd (sshtool-systemd): no ip, no ifconfig → /sys/class/net,
 *     /proc/net/fib_trie, /proc/net/route; connections with bash's /dev/tcp
 *   - Alpine (dari-openssh:test): BusyBox `ip -o`, `nc -z`, `getent`
 *   - Debian 12 with iproute2, systemd-resolved, curl, OpenBSD nc (netinfo-full, built from
 *     Dockerfile.netinfo): `ip -j`, curl for URLs, resolv.conf on the 127.0.0.53 stub
 * Reachable (sshd of the other container, by name and by IPv6 address) and unreachable targets
 * (closed port, a blackholed address, a name that does not exist). Needs Docker and the images:
 *   docker build -t sshtool-systemd -f test/docker/Dockerfile.systemd test/docker
 *   docker build -t dari-openssh:test test/docker
 *   npm run test:network          (builds netinfo-full when it is missing)
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import { NET_SCRIPT, NetworkReport, parseNetworkReport, parseReach, parseReachTarget, reachScript, ReachResult } from '../../src/ssh/network'

const DEBIAN = { name: 'netinfo-debian', port: 2310, user: 'ops', image: 'sshtool-systemd', systemd: true }
const ALPINE = { name: 'netinfo-alpine', port: 2311, user: 'subroot', image: 'dari-openssh:test', systemd: false }
const FULL = { name: 'netinfo-full', port: 2312, user: 'ops', image: 'netinfo-full', systemd: true }
const NET = 'netinfo-net'
const PASSWORD = 'testpass'
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }

function docker (...args: string[]): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env })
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

/** Runs a script on stdin of `sh -s`; resolves with stdout and how long the channel stayed open */
async function run (port: number, user: string, script: string): Promise<{ stdout: string, ms: number }> {
    const c = await connect(port, user)
    const t0 = Date.now()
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
            stream.end(script)
        }))
        return { stdout, ms: Date.now() - t0 }
    } finally {
        c.end()
    }
}

async function report (port: number, user: string): Promise<NetworkReport> {
    return parseNetworkReport((await run(port, user, NET_SCRIPT)).stdout)
}

async function reach (port: number, user: string, input: string, prefix = ''): Promise<ReachResult & { channelMs: number }> {
    const target = parseReachTarget(input)
    if (!target) {
        throw new Error(`bad target ${input}`)
    }
    const r = await run(port, user, prefix + reachScript(target))
    return { ...parseReach(r.stdout, target), channelMs: r.ms }
}

let failed = 0
function check (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

function summary (r: NetworkReport): string {
    const ifs = r.interfaces.map(i => `${i.name}${i.mine ? '*' : ''} ${i.state ?? '?'} ${i.mac ?? '-'} [${i.addresses.map(a => `${a.address}/${a.prefix ?? '?'}`).join(' ')}] rx ${i.rxBytes ?? '?'} tx ${i.txBytes ?? '?'}`).join('; ')
    const dns = `${r.dns.nameservers.join(',')}${r.dns.stub ? ` (stub → ${r.dns.upstream.join(',') || '?'} via ${r.dns.upstreamSource ?? '-'})` : ''}`
    return `${r.hostname} (${r.interfaceSource}, routes ${r.routeSource}): ${ifs}; gw ${r.gateways.map(g => `${g.gateway} ${g.dev}`).join(', ')}; routes ${r.routes.length}; DNS ${dns}; hosts ${r.hosts.length}`
}

function reachLine (r: ReachResult & { channelMs: number }): string {
    return `${r.target} → ${r.status}${r.ms !== undefined ? ` ${r.ms}ms` : ''} (${r.method ?? '-'}; ${r.resolver ?? '-'}: ${r.addresses.join(' ') || '-'})${r.message ? ` "${r.message}"` : ''}${r.httpStatus !== undefined ? ` HTTP ${r.httpStatus}` : ''}, 채널 ${r.channelMs}ms`
}

/** The common report checks: two interfaces besides lo, IPv6 on the second, the SSH interface marked */
function reportProblems (r: NetworkReport, source: string, routes: string): (string | false)[] {
    const eth1 = r.interfaces.find(i => i.addresses.some(a => a.address.startsWith('172.29.10.')))
    const eth0 = r.interfaces.find(i => i.mine)
    return [
        r.interfaceSource !== source && `출처 ${r.interfaceSource}`,
        r.routeSource !== routes && `경로 출처 ${r.routeSource}`,
        !eth0 && 'SSH 인터페이스 표시 없음',
        !!eth0 && !eth0.addresses.some(a => a.address.startsWith('172.17.')) && 'SSH 인터페이스 주소',
        !eth1 && '두 번째 인터페이스 없음',
        !!eth1 && !eth1.addresses.some(a => a.family === 'inet6' && a.address.startsWith('fd00:dada::') && a.prefix === 64) && 'IPv6 없음',
        !!eth1 && !eth1.mac && 'MAC 없음',
        !!eth1 && !(eth1.rxBytes! > 0) && 'RX 없음',
        !!eth1 && eth1.state !== 'UP' && `상태 ${eth1.state}`,
        !r.interfaces.some(i => i.loopback && i.addresses.some(a => a.address === '127.0.0.1')) && 'lo 없음',
        !r.gateways.some(g => g.family === 4 && /^172\.(17|29)\./.test(g.gateway ?? '')) && 'IPv4 기본 게이트웨이 없음',
        !r.routes.some(x => x.family === 6) && 'IPv6 경로 없음',
        !r.hostname && '호스트 이름 없음',
        !r.hosts.some(h => h.names.includes('localhost')) && '/etc/hosts',
    ]
}

function v6 (r: NetworkReport): string {
    return r.interfaces.flatMap(i => i.addresses).find(a => a.family === 'inet6' && a.scope === 'global')?.address ?? 'fd00:dada::99'
}

async function main (): Promise<void> {
    const cleanup = (): void => {
        for (const c of [DEBIAN, ALPINE, FULL]) {
            spawnSync('docker', ['rm', '-f', c.name], { env })
        }
        spawnSync('docker', ['network', 'rm', NET], { env })
    }
    cleanup()
    if (spawnSync('docker', ['image', 'inspect', FULL.image], { env }).status !== 0) {
        console.log('netinfo-full 이미지 빌드…')
        docker('build', '-t', FULL.image, '-f', 'test/docker/Dockerfile.netinfo', 'test/docker')
    }
    docker('network', 'create', '--ipv6', '--subnet', 'fd00:dada::/64', '--subnet', '172.29.10.0/24', NET)
    try {
        for (const c of [DEBIAN, ALPINE, FULL]) {
            const systemd = c.systemd ? ['--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw'] : []
            docker('run', '-d', '--name', c.name, ...systemd, '-p', `127.0.0.1:${c.port}:22`, c.image)
            docker('network', 'connect', NET, c.name)
        }
        for (const c of [DEBIAN, ALPINE, FULL]) {
            await waitForSsh(c.port, c.user)
        }

        const deb = await report(DEBIAN.port, DEBIAN.user)
        check('28. 네트워크, Debian 12 slim (ip·ifconfig 없음), ops', [
            ...reportProblems(deb, 'sysfs', 'proc'),
            deb.dns.nameservers[0] !== '127.0.0.11' && `DNS ${deb.dns.nameservers.join(',')}`,
            deb.dns.stub && 'stub 이라고 함',
        ], summary(deb))

        const alp = await report(ALPINE.port, ALPINE.user)
        check('28. 네트워크, Alpine (BusyBox ip), subroot', [
            ...reportProblems(alp, 'ip -o', 'ip'),
            !alp.dns.options.includes('ndots:0') && 'resolv.conf options',
        ], summary(alp))

        // reachability from Debian: bash /dev/tcp (timeout 3)
        const results: string[] = []
        const problems: (string | false)[] = []
        const expect = async (c: typeof DEBIAN, input: string, status: string, method: string, extra: (r: ReachResult & { channelMs: number }) => string | false = () => false, prefix = ''): Promise<void> => {
            const r = await reach(c.port, c.user, input, prefix)
            results.push(`${c.name}: ${reachLine(r)}`)
            problems.push(r.status !== status && `${c.name} ${input} ${r.status} (${status}이어야)`, r.method !== method && `${c.name} ${input} 방법 ${r.method}`, extra(r))
        }
        await expect(DEBIAN, 'netinfo-alpine:22', 'open', 'bash', r => !r.addresses.some(a => a.startsWith('172.29.10.')) && '주소 풀이 (getent)')
        await expect(DEBIAN, `[${v6(alp)}]:22`, 'open', 'bash')
        await expect(DEBIAN, 'netinfo-alpine:2399', 'refused', 'bash', r => r.message !== 'Connection refused' && `메시지 ${r.message}`)
        await expect(DEBIAN, '10.255.255.1:80', 'timeout', 'bash', r => !(r.ms! >= 2500 && r.ms! < 5000) && `시간 ${r.ms}`)
        await expect(DEBIAN, 'nosuch.invalid:80', 'unresolved', undefined as unknown as string, r => r.resolver !== 'getent' && 'getent 아님')
        // without `timeout`: the sleep-and-kill watchdog must stop bash and must not hold the channel open
        await expect(DEBIAN, '10.255.255.1:80', 'timeout', 'bash', r => (r.channelMs > 8000 || !(r.ms! >= 2500)) && `감시 ${r.ms}ms, 채널 ${r.channelMs}ms`, 'timeout() { return 127; }\n')
        // from Alpine: BusyBox nc -z (refused says nothing), times from /proc/uptime
        await expect(ALPINE, 'netinfo-debian:22', 'open', 'nc', r => r.ms === undefined && '시간 없음')
        await expect(ALPINE, `[${v6(deb)}]:22`, 'open', 'nc')
        await expect(ALPINE, 'netinfo-debian:2399', 'refused', 'nc')
        await expect(ALPINE, '10.255.255.1:80', 'timeout', 'nc')
        await expect(ALPINE, 'nosuch.invalid:80', 'unresolved', undefined as unknown as string)
        // from the full Debian: curl for URLs, OpenBSD nc (bash comes first) for host:port
        await expect(FULL, 'http://netinfo-debian:22/', 'open', 'curl', r => r.httpStatus !== 0 && `HTTP ${r.httpStatus}`)
        await expect(FULL, 'http://netinfo-debian:2399/', 'refused', 'curl')
        await expect(FULL, 'http://10.255.255.1/', 'timeout', 'curl')
        await expect(FULL, 'netinfo-alpine:22', 'open', 'bash')
        check('28. 서버에서 연결 시험 (bash /dev/tcp, BusyBox nc, curl; 설치 없음)', problems, results.join('\n  '))

        // systemd-resolved's stub as /etc/resolv.conf (Docker bind-mounts the file, so its content is replaced)
        docker('exec', FULL.name, 'sh', '-c', 'cat /run/systemd/resolve/stub-resolv.conf > /etc/resolv.conf')
        const full = await report(FULL.port, FULL.user)
        check('28. 네트워크, Debian 12 + iproute2·systemd-resolved, ops', [
            ...reportProblems(full, 'ip -j', 'ip'),
            !full.dns.stub && 'stub 아님',
            full.dns.upstreamSource !== 'resolv.conf' && `상위 출처 ${full.dns.upstreamSource}`,
            !full.dns.upstream.length && '상위 DNS 없음',
        ], summary(full))
    } finally {
        cleanup()
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
