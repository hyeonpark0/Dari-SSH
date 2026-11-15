/**
 * TLS certificates on a real server (scenario 26): starts its own container (certs-nginx, host port
 * 2280; image built from Dockerfile.certs when missing), makes certificates with the container's
 * openssl when it starts (a CA, one expiring in 10 days, one self-signed for a year, one expired,
 * a Let's Encrypt-style folder that only root can read) and serves them with nginx (443 with SNI,
 * 8443, 127.0.0.1:9443). Then reads them over SSH like the extension does:
 *   - ops (passwordless sudo for cat and ls only): ports through direct-tcpip, Let's Encrypt via sudo
 *   - subroot (sudo wants a password, AllowTcpForwarding no): the server's openssl for the ports,
 *     Let's Encrypt "not readable"
 *   - subroot again with openssl removed: ports not checked, files still read
 * Needs Docker:
 *   npm run test:certs
 * DARI_CERTS_DUMP=1 prints the scripts' raw output (used to capture the unit test data).
 */
import { spawnSync } from 'child_process'
import { Duplex } from 'stream'
import { Client } from 'ssh2'
import { buildReadScript, CertTransport, DISCOVERY_SCRIPT, readTlsCertificates, TlsReport } from '../../src/ssh/tlsCertificates'

const NAME = 'certs-nginx'
const IMAGE = 'certs-nginx:test'
const PORT = 2280
const PASSWORD = 'testpass'
const DUMP = !!process.env.DARI_CERTS_DUMP

/** Runs in the container (as root) before nginx and sshd start */
const SETUP = String.raw`set -e
mkdir -p /etc/nginx/certs /tmp/ca && cd /tmp/ca
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 3650 -subj '/O=Dari Test/CN=Dari Test CA' 2>/dev/null
leaf () {
    openssl req -newkey rsa:2048 -nodes -keyout "$3.key" -out "$3.csr" -subj "/CN=$1" 2>/dev/null
    printf 'subjectAltName=DNS:%s,DNS:www.%s\n' "$1" "$1" > "$3.ext"
    openssl x509 -req -in "$3.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days "$2" -extfile "$3.ext" -out "$3.crt" 2>/dev/null
}
leaf soon.example.test 10 /etc/nginx/certs/soon
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout /etc/nginx/certs/year.key -out /etc/nginx/certs/year.crt -days 365 -subj '/O=Dari/CN=year.example.test' -addext 'subjectAltName=DNS:year.example.test,IP:127.0.0.1' 2>/dev/null
mkdir -p db && : > db/index.txt && echo 1000 > db/serial
printf '[ca]\ndefault_ca = d\n[d]\ndatabase = /tmp/ca/db/index.txt\nserial = /tmp/ca/db/serial\nnew_certs_dir = /tmp/ca/db\ndefault_md = sha256\npolicy = p\ncopy_extensions = copy\n[p]\ncommonName = supplied\n' > ca.cnf
openssl req -newkey rsa:2048 -nodes -keyout /etc/nginx/certs/old.key -out old.csr -subj '/CN=old.example.test' -addext 'subjectAltName=DNS:old.example.test' 2>/dev/null
openssl ca -batch -config ca.cnf -cert ca.crt -keyfile ca.key -startdate 20250101000000Z -enddate 20250201000000Z -in old.csr -out /etc/nginx/certs/old.crt -notext 2>/dev/null
A=/etc/letsencrypt/archive/le.example.test
mkdir -p $A /etc/letsencrypt/live/le.example.test
leaf le.example.test 60 $A/cert1
mv $A/cert1.key $A/privkey1.pem && mv $A/cert1.crt $A/cert1.pem && cat $A/cert1.pem ca.crt > $A/fullchain1.pem
for f in cert fullchain privkey; do ln -sf ../../archive/le.example.test/\${f}1.pem /etc/letsencrypt/live/le.example.test/$f.pem; done
printf 'This directory contains your keys and certificates.\n' > /etc/letsencrypt/live/README
chmod 700 /etc/letsencrypt/live /etc/letsencrypt/archive && chmod 644 /etc/nginx/certs/*.crt
cat > /etc/nginx/conf.d/tls.conf <<'EOF'
server {
    listen 443 ssl default_server;
    server_name soon.example.test www.soon.example.test;
    ssl_certificate     /etc/nginx/certs/soon.crt;
    ssl_certificate_key /etc/nginx/certs/soon.key;
}
server {
    listen 443 ssl;
    server_name old.example.test;
    ssl_certificate     certs/old.crt;
    ssl_certificate_key certs/old.key;
}
server {
    listen 8443 ssl;
    server_name year.example.test;
    ssl_certificate "/etc/nginx/certs/year.crt";
    ssl_certificate_key /etc/nginx/certs/year.key;
}
server {
    listen 127.0.0.1:9443 ssl;
    server_name le.example.test;
    ssl_certificate /etc/letsencrypt/live/le.example.test/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/le.example.test/privkey.pem;
}
EOF
nginx
`.replace(/\\\$/g, '$')

function docker (...args: string[]): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

function connect (username: string): Promise<Client> {
    return new Promise((resolve, reject) => {
        const c = new Client()
        c.on('ready', () => resolve(c))
        c.on('error', reject)
        c.connect({ host: '127.0.0.1', port: PORT, username, password: PASSWORD, tryKeyboard: false, readyTimeout: 20000 })
    })
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function waitForSsh (): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            (await connect('ops')).end()
            return
        } catch {
            await sleep(500)
        }
    }
    throw new Error(`no SSH on port ${PORT}`)
}

function transport (c: Client, user: string): CertTransport {
    return {
        exec: script => new Promise((resolve, reject) => c.exec('sh -s', (err, stream) => {
            if (err) {
                return reject(err)
            }
            let out = ''
            let errOut = ''
            let code: number | null = null
            stream.on('data', (d: Buffer) => {
                out += d.toString('utf8')
            })
            stream.stderr.on('data', (d: Buffer) => {
                errOut += d.toString('utf8')
            })
            stream.on('exit', (n: number | null) => {
                code = n
            })
            stream.on('close', () => {
                if (DUMP) {
                    console.log(`\n----- ${user}: ${script.split('\n')[1]} -----\n${out}----- stderr -----\n${errOut}`)
                }
                resolve({ stdout: out, stderr: errOut, code })
            })
            stream.end(script)
        })),
        openTunnel: (host, port) => new Promise<Duplex>((resolve, reject) => c.forwardOut('127.0.0.1', 0, host, port, (err, ch) => (err ? reject(err) : resolve(ch)))),
    }
}

async function read (user: string): Promise<TlsReport> {
    const c = await connect(user)
    try {
        return await readTlsCertificates(transport(c, user), { serverName: '127.0.0.1' })
    } finally {
        c.end()
    }
}

function summary (r: TlsReport): string {
    return r.certificates.map(c => `${c.name} ${c.status} ${c.daysLeft}일${c.selfSigned ? ' 자체서명' : ''} [${c.locations.map(l => l.kind === 'port' ? `:${l.port}${l.serverName ? `(${l.serverName})` : ''}` : `${l.path}${l.viaSudo ? '(sudo)' : ''}`).join(' ')}]`).join('; ')
        + ` / 포트 ${r.ports.method} 확인 ${r.ports.checked.join(',')} TLS ${r.ports.tls.join(',')}`
        + (r.files.denied.length || r.files.letsencryptDenied ? ` / 읽을 수 없음 ${[...r.files.letsencryptDenied ? ['/etc/letsencrypt/live'] : [], ...r.files.denied].join(', ')} (${r.files.sudoError})` : '')
}

const find = (r: TlsReport, name: string) => r.certificates.find(c => c.name === name)
const where = (r: TlsReport, name: string) => (find(r, name)?.locations ?? []).map(l => l.kind === 'port' ? `:${l.port}${l.serverName ? `/${l.serverName}` : ''}` : `${l.path}${l.viaSudo ? '+sudo' : ''}`).sort().join(' ')

let failed = 0
function report (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

async function main (): Promise<void> {
    if (spawnSync('docker', ['image', 'inspect', IMAGE]).status !== 0) {
        docker('build', '-t', IMAGE, '-f', 'test/docker/Dockerfile.certs', 'test/docker')
    }
    spawnSync('docker', ['rm', '-f', NAME])
    docker('run', '-d', '--name', NAME, '-p', `127.0.0.1:${PORT}:22`, '--entrypoint', 'sh', IMAGE, '-c', 'sleep infinity')
    try {
        docker('exec', NAME, 'sh', '-c', SETUP)
        docker('exec', '-d', NAME, '/usr/sbin/sshd', '-D', '-e')
        await waitForSsh()

        const ops = await read('ops')
        report('26. TLS 인증서, nginx (Alpine 3.21, OpenSSL 3.3), ops — sudo -n 은 cat·ls 만, 포트는 SSH direct-tcpip', [
            ops.ports.method !== 'forward' && `방법 ${ops.ports.method}`,
            ops.ports.tls.sort().join(',') !== '443,8443,9443' && `TLS 포트 ${ops.ports.tls.join(',')}`,
            ops.ports.checked.length < 5 && '80·22 도 확인해야 함',
            ops.certificates.map(c => c.name).join(',') !== 'old.example.test,soon.example.test,le.example.test,year.example.test' && `순서 ${ops.certificates.map(c => c.name).join(',')}`,
            find(ops, 'old.example.test')?.status !== 'expired' && '만료 표시 없음',
            !(find(ops, 'soon.example.test')?.status === 'warning' && [9, 10].includes(find(ops, 'soon.example.test')!.daysLeft)) && '10일 남은 경고 없음',
            find(ops, 'year.example.test')?.selfSigned !== true && '자체 서명 표시 없음',
            find(ops, 'soon.example.test')?.selfSigned !== false && 'CA 서명이 자체 서명으로',
            find(ops, 'soon.example.test')?.issuerName !== 'Dari Test CA' && '발급자',
            find(ops, 'year.example.test')?.altNames.join(',') !== 'year.example.test,127.0.0.1' && 'SAN',
            where(ops, 'old.example.test') !== '/etc/nginx/certs/old.crt :443/old.example.test' && `old 위치 ${where(ops, 'old.example.test')}`,
            where(ops, 'soon.example.test') !== '/etc/nginx/certs/soon.crt :443' && `soon 위치 ${where(ops, 'soon.example.test')}`,
            where(ops, 'le.example.test') !== '/etc/letsencrypt/live/le.example.test/cert.pem+sudo :9443' && `le 위치 ${where(ops, 'le.example.test')}`,
            ops.files.denied.length > 0 && '읽지 못한 파일',
        ], summary(ops))

        const sub = await read('subroot')
        report('26. TLS 인증서, subroot — sudo 에 비밀번호 필요, AllowTcpForwarding no → 서버의 openssl s_client', [
            sub.ports.method !== 'openssl' && `방법 ${sub.ports.method}`,
            sub.ports.tls.sort().join(',') !== '443,8443,9443' && `TLS 포트 ${sub.ports.tls.join(',')}`,
            !sub.files.letsencryptDenied && 'Let\'s Encrypt 거부 표시 없음',
            !/password is required/.test(sub.files.sudoError ?? '') && `sudo 오류 ${sub.files.sudoError}`,
            where(sub, 'old.example.test') !== '/etc/nginx/certs/old.crt :443/old.example.test' && `old 위치 ${where(sub, 'old.example.test')}`,
            where(sub, 'le.example.test') !== ':9443' && `le 위치 ${where(sub, 'le.example.test')}`,
            sub.certificates.length !== 4 && `${sub.certificates.length}개`,
        ], summary(sub))

        docker('exec', NAME, 'sh', '-c', 'rm /usr/bin/openssl')
        const none = await read('subroot')
        report('26. TLS 인증서, subroot, 서버에 openssl 없음 → 포트는 확인 못 함 (설치하지 않음), 파일은 cat 으로', [
            none.ports.method !== 'none' && `방법 ${none.ports.method}`,
            none.ports.reason !== 'no-forwarding-no-openssl' && `이유 ${none.ports.reason}`,
            none.openssl !== undefined && 'openssl 이 있다고 함',
            none.certificates.map(c => c.name).join(',') !== 'old.example.test,soon.example.test,year.example.test' && `파일 ${none.certificates.map(c => c.name).join(',')}`,
        ], summary(none))

        if (DUMP) {
            const c = await connect('ops')
            try {
                await transport(c, 'ops').exec(buildReadScript(['/etc/nginx/certs/soon.crt', '/etc/nginx/certs/year.crt', '/etc/nginx/certs/old.crt']))
                await transport(c, 'ops').exec(DISCOVERY_SCRIPT)
            } finally {
                c.end()
            }
        }
    } finally {
        spawnSync('docker', ['rm', '-f', NAME])
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
