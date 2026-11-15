/**
 * Firewall on real servers (scenario 27): builds two test images (firewall-debian: Debian 12 with
 * ufw, nftables, iptables; firewall-rocky: Rocky 9 with firewalld on D-Bus), starts containers
 * with NET_ADMIN (firewall-*, host ports 2290-2294), sets up a firewall in each as root, with a
 * second sshd on 8080 that the firewall blocks, then runs the firewall script over SSH and checks
 * what it parsed:
 *   - as ops (passwordless sudo for the firewall commands only) → read through sudo -n
 *   - as subroot (sudo wants a password) → "needs root", sudo problem "password"
 *   - as root (docker exec) → read as is
 * The containers are removed at the end. Needs Docker; pulls debian:12 / rockylinux:9 and packages
 * on the first build:
 *   npm run test:firewall
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import { crossCheck, FIREWALL_SCRIPT, FirewallReport, parseFirewall } from '../../src/ssh/firewall'

const PASSWORD = 'testpass'

const DEBIAN = [
    'FROM debian:12',
    'RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server sudo ufw nftables iptables && rm -rf /var/lib/apt/lists/*',
    `RUN for u in ops subroot; do useradd -m -s /bin/bash $u && echo "$u:${PASSWORD}" | chpasswd; done \\`,
    ' && echo "ops ALL=(ALL) NOPASSWD: /usr/sbin/ufw, /usr/sbin/nft, /usr/sbin/iptables, /usr/sbin/ip6tables" > /etc/sudoers.d/ops \\',
    ' && echo "subroot ALL=(ALL) ALL" > /etc/sudoers.d/subroot && mkdir -p /run/sshd',
    'CMD ["/usr/sbin/sshd", "-D", "-e"]',
    '',
].join('\n')

const ROCKY = [
    'FROM rockylinux:9',
    'RUN dnf -y -q install openssh-server sudo firewalld dbus-daemon && dnf clean all',
    `RUN ssh-keygen -A && for u in ops subroot; do useradd -m $u && echo "$u:${PASSWORD}" | chpasswd; done \\`,
    ' && echo "ops ALL=(ALL) NOPASSWD: /usr/bin/firewall-cmd, /usr/sbin/nft" > /etc/sudoers.d/ops \\',
    ' && echo "subroot ALL=(ALL) ALL" > /etc/sudoers.d/subroot',
    // no systemd in the container: D-Bus and firewalld by hand
    'CMD ["sh", "-c", "mkdir -p /run/dbus && dbus-daemon --system --fork && (firewalld --nofork --nopid &) && exec /usr/sbin/sshd -D -e"]',
    '',
].join('\n')

const NFT_RULESET = `flush ruleset
table inet filter {
    chain input {
        type filter hook input priority filter; policy drop;
        ct state established,related accept
        iif "lo" accept
        ip protocol icmp accept
        tcp dport 22 accept
        tcp dport { 80, 443 } accept
        ip saddr 10.0.0.0/8 tcp dport 5432 accept
        tcp dport 23 drop
    }
    chain forward {
        type filter hook forward priority filter; policy drop;
    }
}
`

interface Case {
    name: string
    image: 'firewall-debian' | 'firewall-rocky'
    port: number
    /** As root, after the container started (a second sshd on 8080 is started for every case) */
    prep: string
    stdin?: string
    kind?: string
    variant?: string
    /** crossCheck(): "blocked 8080", "unused 443"… */
    findings: string[]
}

const CASES: Case[] = [
    {
        name: 'firewall-ufw', image: 'firewall-debian', port: 2290, kind: 'ufw', findings: ['blocked 8080', 'unused 443'],
        prep: 'ufw default deny incoming && ufw allow 22/tcp && ufw allow 443 && ufw allow from 10.0.0.0/8 to any port 5432 proto tcp && ufw deny 23 && ufw --force enable',
    },
    {
        name: 'firewall-rocky', image: 'firewall-rocky', port: 2291, kind: 'firewalld', findings: ['blocked 8080', 'unused 80', 'unused 443', 'unused 9090'],
        prep: 'for i in $(seq 60); do firewall-cmd --state >/dev/null 2>&1 && break; sleep 0.5; done; F="firewall-cmd -q --permanent"; ' +
            '$F --add-port=443/tcp && $F --add-service=http && ' +
            '$F --add-rich-rule="rule family=ipv4 source address=10.0.0.0/8 port port=5432 protocol=tcp accept" && firewall-cmd -q --reload',
    },
    { name: 'firewall-nft', image: 'firewall-debian', port: 2292, kind: 'nftables', findings: ['blocked 8080', 'unused 80', 'unused 443'], prep: 'nft -f -', stdin: NFT_RULESET },
    {
        name: 'firewall-ipt', image: 'firewall-debian', port: 2293, kind: 'iptables', variant: 'nf_tables', findings: ['blocked 8080', 'unused 80', 'unused 443'],
        prep: 'iptables -A INPUT -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT && iptables -A INPUT -i lo -j ACCEPT && ' +
            'iptables -A INPUT -p tcp --dport 22 -j ACCEPT && iptables -A INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT && ' +
            'iptables -A INPUT -s 10.0.0.0/8 -p tcp --dport 5432 -j ACCEPT && iptables -P INPUT DROP',
    },
    { name: 'firewall-none', image: 'firewall-debian', port: 2294, findings: [], prep: 'true' },
]

function docker (args: string[], input?: string): string {
    const r = spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    if (r.status !== 0) {
        throw new Error(`docker ${args.slice(0, 4).join(' ')}…: ${r.stderr.slice(-500)}`)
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

async function overSsh (port: number, user: string): Promise<string> {
    let c: Client | undefined
    for (let i = 0; !c; i++) {
        try {
            c = await connect(port, user)
        } catch (e) {
            if (i > 60) {
                throw e
            }
            await sleep(500)
        }
    }
    const client = c
    try {
        return await new Promise<string>((resolve, reject) => client.exec('sh -s', (err, stream) => {
            if (err) {
                return reject(err)
            }
            let out = ''
            stream.on('data', (d: Buffer) => {
                out += d.toString('utf8')
            })
            stream.stderr.on('data', () => undefined)
            stream.on('close', () => resolve(out))
            stream.end(FIREWALL_SCRIPT)
        }))
    } finally {
        client.end()
    }
}

function describe (r: FirewallReport): string {
    const findings = crossCheck(r).map(f => `${f.kind} ${f.port}`)
    return `${r.kind ?? '없음'}${r.variant ? ` (${r.variant})` : ''}, 켜짐 ${r.active ?? '?'}, 읽기 ${r.via ?? '-'}` +
        `${r.needsRoot ? `, root 필요 (sudo: ${r.sudoProblem})` : ''}, 기본 들어옴 ${r.defaults.incoming ?? '-'}, 규칙 ${r.rules.length}개, SSH 포트 ${r.sshPort ?? '-'}` +
        `, 대기 포트 ${r.ports.map(p => p.port).join('/') || '-'}, 교차 확인 [${findings.join(', ')}]`
}

async function main (): Promise<number> {
    let failed = 0
    const check = (title: string, r: FirewallReport, problems: (string | false | undefined)[]): void => {
        const list = problems.filter(Boolean)
        if (list.length) {
            failed++
        }
        console.log(`\n### 27. 방화벽, ${title}\n${list.length ? '실패' : '성공'} — ${describe(r)}${list.length ? ` / 문제: ${list.join(', ')}` : ''}`)
    }
    for (const [tag, dockerfile] of [['firewall-debian', DEBIAN], ['firewall-rocky', ROCKY]]) {
        console.log(`building ${tag}:test…`)
        docker(['build', '-q', '-t', `${tag}:test`, '-'], dockerfile)
    }
    try {
        // left over from an interrupted run
        spawnSync('docker', ['rm', '-f', ...CASES.map(c => c.name)], { encoding: 'utf8' })
        for (const c of CASES) {
            docker(['run', '-d', '--name', c.name, '--cap-add', 'NET_ADMIN', '-p', `127.0.0.1:${c.port}:22`, `${c.image}:test`])
        }
        for (const c of CASES) {
            docker(['exec', c.name, '/usr/sbin/sshd', '-p', '8080'])
            docker(['exec', '-i', c.name, 'sh', '-c', c.prep], c.stdin)
        }
        for (const c of CASES) {
            const ops = parseFirewall(await overSsh(c.port, 'ops'))
            const found = crossCheck(ops).map(f => `${f.kind} ${f.port}`)
            check(`${c.name} (ops, 비밀번호 없는 sudo)`, ops, [
                ops.kind !== c.kind && `kind ${ops.kind}`,
                c.variant && ops.variant !== c.variant && `variant ${ops.variant}`,
                ops.active !== Boolean(c.kind) && `active ${ops.active}`,
                c.kind && ops.via !== 'sudo' && `via ${ops.via}`,
                ops.needsRoot && 'needs root',
                ops.sshPort !== 22 && `ssh port ${ops.sshPort}`,
                !ops.ports.some(p => p.port === 8080) && 'no listener on 8080',
                found.join() !== c.findings.join() && `findings ${found.join(', ')}`,
            ])
            const sub = parseFirewall(await overSsh(c.port, 'subroot'))
            check(`${c.name} (subroot, sudo 비밀번호 필요)`, sub, [
                !sub.needsRoot && 'not needs root',
                sub.sudoProblem !== 'password' && `sudo ${sub.sudoProblem}`,
                c.kind && c.kind !== 'iptables' && sub.kind !== c.kind && `kind ${sub.kind}`,
                c.kind === 'ufw' && sub.active !== true && 'ufw.conf not read',
            ])
            const root = parseFirewall(docker(['exec', '-i', c.name, 'sh', '-s'], FIREWALL_SCRIPT))
            check(`${c.name} (root, docker exec)`, root, [
                root.kind !== c.kind && `kind ${root.kind}`,
                c.kind && root.via !== 'root' && `via ${root.via}`,
                root.rules.length !== ops.rules.length && `rules ${root.rules.length} ≠ ${ops.rules.length}`,
            ])
        }
    } finally {
        spawnSync('docker', ['rm', '-f', ...CASES.map(c => c.name)], { encoding: 'utf8' })
    }
    return failed
}

main().then(failed => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
