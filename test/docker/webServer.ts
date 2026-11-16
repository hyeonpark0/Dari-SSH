/**
 * Web servers on real servers (scenario 37): starts its own containers (images built from
 * Dockerfile.webserver / Dockerfile.webserver-rocky when missing), sets up test sites as root, then
 * over SSH runs the extension's scripts:
 *   - webserver-debian (2385; Debian 12, systemd as PID 1, nginx on 80 and Apache on 8080, Debian
 *     sites-available / sites-enabled), as ops (passwordless sudo for the web server tools,
 *     systemctl, tail and the site links): the report from `nginx -T` and `apache2ctl -S`, a test,
 *     enabling a site + test + `systemctl reload` (same MainPID, the new port listens), a broken
 *     config (the test fails, nothing reloaded), enabling Debian's default-ssl without mod_ssl (the
 *     test fails, undone), disabling, a root-only log followed through `sudo -n tail -F` on a PTY;
 *     as subroot (sudo wants a password): the sites from the files, the test "needs root", a
 *     reload is "password"
 *   - webserver-rocky (2386; Rocky 9, no systemd, nginx on 8081 and httpd on 80, conf.d): httpd
 *     never started because mod_ssl's localhost.crt is missing, so its test fails and a reload is
 *     refused; with the certificate made, the reload (`httpd -k graceful`) starts it; nginx
 *     reloads with `nginx -s reload` (same master, new workers); the error log in a root-only folder
 *     through sudo
 *   - nothing installed: the package lists are the same before and after
 * Needs Docker:
 *   npm run test:webserver
 * DARI_WEB_DUMP=1 prints the report script's raw output (used to capture the unit test data).
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import { classifySudoError } from '../../src/ssh/systemd'
import {
    ActionStep, actionScript, followLogScript, logAccessScript, parseActionOutput, parseLogAccess, parseWebServers, reloadStep, siteLabel,
    siteStep, StepResult, terminalCommand, testStep, WEB_SCRIPT, WebServer, WebServerReport,
} from '../../src/ssh/webServer'

const DEBIAN = { name: 'webserver-debian', image: 'webserver-debian:test', dockerfile: 'Dockerfile.webserver', port: 2385 }
const ROCKY = { name: 'webserver-rocky', image: 'webserver-rocky:test', dockerfile: 'Dockerfile.webserver-rocky', port: 2386 }
const PASSWORD = 'testpass'
const DUMP = !!process.env.DARI_WEB_DUMP

const DEBIAN_SETUP = `set -e
mkdir -p /var/www/app /srv/static /var/www/blog
cat > /etc/nginx/sites-available/app.example.test <<'EOF'
# app: HTTP and HTTPS in front of local services
server {
    listen 80;
    listen [::]:80;
    server_name app.example.test www.app.example.test;
    access_log /var/log/nginx/app.access.log;
    error_log /var/log/nginx/app.error.log warn;

    location / {
        proxy_pass http://127.0.0.1:3000;
    }
}

server {
    listen 443 ssl;
    server_name app.example.test;
    include snippets/snakeoil.conf;
    root /var/www/app;

    location /api/ {
        proxy_pass http://127.0.0.1:4000/;
    }
}
EOF
cat > /etc/nginx/sites-available/static.example.test <<'EOF'
server {
    listen 8088;
    server_name "static.example.test";
    root /srv/static;
}
EOF
cat > /etc/nginx/conf.d/status.conf <<'EOF'
server {
    listen 127.0.0.1:8089;
    server_name localhost;
    location /status { stub_status; }
}
EOF
ln -s /etc/nginx/sites-available/app.example.test /etc/nginx/sites-enabled/app.example.test
cat > /etc/apache2/sites-available/blog.conf <<'EOF'
<VirtualHost *:8080>
    ServerName blog.example.test
    ServerAlias www.blog.example.test \\
        old.blog.example.test
    DocumentRoot "/var/www/blog"
    ErrorLog \${APACHE_LOG_DIR}/blog-error.log
    CustomLog \${APACHE_LOG_DIR}/blog-access.log combined
    ProxyPass /api http://127.0.0.1:5000/
    <Location /admin>
        ProxyPass http://127.0.0.1:5001/
    </Location>
</VirtualHost>
EOF
a2ensite -q blog
systemctl reload nginx apache2
`

const ROCKY_SETUP = `set -e
sed -i 's/listen       80;/listen       8081;/; s/listen       \\[::\\]:80;/listen       [::]:8081;/' /etc/nginx/nginx.conf
cat > /etc/nginx/conf.d/shop.conf <<'EOF'
server {
    listen 8082;
    server_name shop.example.test;
    location / { proxy_pass http://127.0.0.1:6000; }
}
EOF
nginx
httpd -k start 2>/dev/null || true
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

/** A script on stdin of `sh -s`, like the extension */
function run (c: Client, script: string): Promise<string> {
    return new Promise((resolve, reject) => c.exec('sh -s', (err, stream) => {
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
}

async function readReport (c: Client, who: string): Promise<WebServerReport> {
    const out = await run(c, WEB_SCRIPT)
    if (DUMP) {
        console.log(`\n----- ${who} -----\n${out}----- end -----`)
    }
    return parseWebServers(out)
}

const steps = async (c: Client, list: ActionStep[]): Promise<StepResult[]> => parseActionOutput(await run(c, actionScript(list)))
const names = (r: StepResult[]): string => r.map(s => `${s.name}=${s.code}`).join(' ')
const server = (r: WebServerReport, kind: string): WebServer => r.servers.find(s => s.kind === kind)!

function sites (s: WebServer): string {
    return s.sites.map(x => `${x.loaded ? '' : '(꺼짐) '}${siteLabel(x)} ${x.listen.join('/')} ${x.file.replace(/^\/etc\//, '')}:${x.line}`).join(', ')
}

/** The log on a PTY (like FollowPty) until `marker` arrives, then Ctrl+C */
function followUntil (c: Client, script: string, marker: string, poke?: () => void): Promise<string> {
    return new Promise((resolve, reject) => c.exec(script, { pty: { term: 'xterm', rows: 24, cols: 160 } }, (err, stream) => {
        if (err) {
            return reject(err)
        }
        let out = ''
        const timer = setTimeout(() => {
            stream.close()
            reject(new Error(`no "${marker}" in the log: ${out}`))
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
        if (poke) {
            setTimeout(poke, 1000)
        }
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

function start (c: typeof DEBIAN, systemd: boolean): void {
    if (spawnSync('docker', ['image', 'inspect', c.image]).status !== 0) {
        docker(['build', '-t', c.image, '-f', `test/docker/${c.dockerfile}`, 'test/docker'])
    }
    spawnSync('docker', ['rm', '-f', c.name], { env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    docker(['run', '-d', '--name', c.name, ...(systemd ? ['--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw'] : []), '-p', `127.0.0.1:${c.port}:22`, c.image])
}

const sh = (name: string, script: string): string => docker(['exec', name, 'sh', '-c', script]).trim()

/** Processes named `comm`, from /proc (the Rocky image has no procps) */
const count = (name: string, comm: string): number => Number(sh(name, `grep -lx ${comm} /proc/[0-9]*/comm 2>/dev/null | wc -l`))

/** The children of a process, from /proc */
const children = (name: string, pid: string): string => sh(name, `grep -l '^PPid:[[:space:]]*${pid}$' /proc/[0-9]*/status 2>/dev/null | cut -d/ -f3 | sort -n | tr '\\n' ' '`)

async function debian (): Promise<void> {
    const ops = await waitForSsh(DEBIAN.port, 'ops')
    for (let i = 0; i < 40 && sh(DEBIAN.name, 'systemctl is-active nginx apache2 || true') !== 'active\nactive'; i++) {
        await sleep(500)
    }
    docker(['exec', '-i', DEBIAN.name, 'sh'], DEBIAN_SETUP)
    const packages = sh(DEBIAN.name, 'dpkg-query -W | md5sum')
    const sub = await connect(DEBIAN.port, 'subroot')
    const mainPid = (): string => sh(DEBIAN.name, 'systemctl show -p MainPID --value nginx')
    const listens = (hexPort: string): boolean => sh(DEBIAN.name, `grep -c ':${hexPort} ' /proc/net/tcp || true`) !== '0'
    try {
        const r = await readReport(ops, 'debian ops')
        const n = server(r, 'nginx')
        const a = server(r, 'apache')
        report('37. 웹 서버 목록, Debian 12 (systemd 252), ops — nginx -T·apache2ctl -S 를 sudo -n 으로', [
            r.uid === 0 && 'root 로 읽음',
            !r.systemd && 'systemd 모름',
            [n.version, n.unit, n.state, n.enabled, n.test, n.viaSudo, n.source].join() !== 'nginx/1.22.1,nginx,active,enabled,ok,true,dump' && `nginx ${n.version} ${n.state} ${n.test} ${n.source}`,
            sites(n) !== 'localhost 127.0.0.1:8089 nginx/conf.d/status.conf:1, app.example.test 80/[::]:80 nginx/sites-enabled/app.example.test:2, app.example.test 443 ssl nginx/sites-enabled/app.example.test:14, default 80 default_server/[::]:80 default_server nginx/sites-enabled/default:21, (꺼짐) static.example.test 8088 nginx/sites-available/static.example.test:1' && `nginx 사이트 ${sites(n)}`,
            n.sites[2]?.sslCertificate !== '/etc/ssl/certs/ssl-cert-snakeoil.pem' && `인증서 ${n.sites[2]?.sslCertificate}`,
            n.sites[1]?.proxyPass.join() !== 'http://127.0.0.1:3000' && 'proxy_pass',
            [a.version, a.unit, a.test, a.source, a.siteTools].join() !== 'Apache/2.4.71 (Debian),apache2,ok,dump,true' && `Apache ${a.version} ${a.test} ${a.source}`,
            sites(a) !== '000-default.conf *:8080 apache2/sites-enabled/000-default.conf:1, blog.example.test *:8080 apache2/sites-enabled/blog.conf:1, (꺼짐) default-ssl.conf *:443 apache2/sites-available/default-ssl.conf:1' && `Apache 사이트 ${sites(a)}`,
            a.sites[1]?.accessLogs.join() !== '/var/log/apache2/blog-access.log' && `blog 로그 ${a.sites[1]?.accessLogs}`,
        ], `nginx ${n.version} (${n.state}, ${n.enabled}, 시험 ${n.test}${n.viaSudo ? ' sudo' : ''}): ${sites(n)} / ${a.version} (${a.state}): ${sites(a)}; 로그 ${[...n.logs, ...a.logs].length}개`)

        const test = await steps(ops, [testStep(n)])
        const static_ = n.available.find(x => x.name === 'static.example.test')!
        const pid = mainPid()
        const enable = await steps(ops, [siteStep(n, static_, true), testStep(n)])
        const reload = await steps(ops, [testStep(n), reloadStep(n)])
        await sleep(1000)
        const after = server(await readReport(ops, 'debian ops enabled'), 'nginx')
        report('37. nginx 시험, 사이트 사용 (sites-enabled 링크) → 시험 → systemctl reload, ops', [
            names(test) !== 'test=0' && `시험 ${names(test)} ${test[0]?.output}`,
            names(enable) !== 'enable=0 test=0' && `사용 ${names(enable)}`,
            names(reload) !== 'test=0 reload=0' && `다시 읽기 ${names(reload)} ${reload[1]?.output}`,
            mainPid() !== pid && `MainPID ${pid} → ${mainPid()} (재시작됨)`,
            !listens('1F98') && '8088 이 열리지 않음',
            !after.sites.some(x => x.loaded && siteLabel(x) === 'static.example.test') && '다음 목록에서 static 이 꺼진 채',
            !after.available.find(x => x.name === 'static.example.test')?.enabled && 'sites-enabled 링크 없음',
        ], `${terminalCommand([siteStep(n, static_, true), testStep(n)])}; ${terminalCommand([testStep(n), reloadStep(n)])} → MainPID ${pid} 그대로, 8088 열림`)

        sh(DEBIAN.name, "printf 'server {\\n    listen 8090;\\n    server_name broken.example.test;\\n    proxy_pas http://127.0.0.1:7000;\\n}\\n' > /etc/nginx/conf.d/broken.conf")
        const broken = server(await readReport(ops, 'debian ops broken'), 'nginx')
        const refused = await steps(ops, [testStep(broken), reloadStep(broken)])
        report('37. 깨진 nginx 설정 (proxy_pas) → 시험 실패, 다시 읽지 않음, 사이트는 파일에서', [
            broken.test !== 'failed' && `시험 ${broken.test}`,
            broken.source !== 'files' && `출처 ${broken.source}`,
            !broken.sites.some(x => siteLabel(x) === 'broken.example.test' && x.loaded) && '깨진 사이트가 목록에 없음',
            names(refused) !== 'test=1' && `단계 ${names(refused)}`,
            !/unknown directive "proxy_pas" in \/etc\/nginx\/conf\.d\/broken\.conf:4/.test(refused[0]?.output ?? '') && `출력 ${refused[0]?.output}`,
            mainPid() !== pid && 'MainPID 바뀜',
            sh(DEBIAN.name, 'systemctl is-active nginx') !== 'active' && 'nginx 가 멈춤',
        ], `${refused[0]?.output.split('\n')[0]}; nginx 는 그대로 active`)
        sh(DEBIAN.name, 'rm /etc/nginx/conf.d/broken.conf')

        const ssl = a.available.find(x => x.name === 'default-ssl.conf')!
        const bad = await steps(ops, [siteStep(a, ssl, true), testStep(a)])
        const undo = await steps(ops, [siteStep(a, { ...ssl, enabled: true, link: '/etc/apache2/sites-enabled/default-ssl.conf', linkKind: 'symlink' }, false), testStep(a)])
        const apacheReload = await steps(ops, [testStep(a), reloadStep(a)])
        report('37. Apache: mod_ssl 없이 default-ssl 사용 (a2ensite) → 시험 실패 → 되돌리기 (a2dissite) → 시험 → systemctl reload apache2', [
            names(bad) !== 'enable=0 test=1' && `사용 ${names(bad)}`,
            !/Invalid command 'SSLEngine'/.test(bad[1]?.output ?? '') && `출력 ${bad[1]?.output}`,
            names(undo) !== 'disable=0 test=0' && `되돌리기 ${names(undo)}`,
            names(apacheReload) !== 'test=0 reload=0' && `다시 읽기 ${names(apacheReload)}`,
            sh(DEBIAN.name, 'ls /etc/apache2/sites-enabled | tr "\\n" " "') !== '000-default.conf blog.conf' && 'sites-enabled 가 원래대로가 아님',
            sh(DEBIAN.name, 'systemctl is-active apache2') !== 'active' && 'apache2 멈춤',
        ], `${bad[1]?.output.split('\n')[1]}; 되돌린 뒤 ${names(undo)}, ${terminalCommand([testStep(a), reloadStep(a)])} → ${names(apacheReload)}`)

        const enabledStatic = after.available.find(x => x.name === 'static.example.test')!
        const off = await steps(ops, [siteStep(after, enabledStatic, false), testStep(after), reloadStep(after)])
        await sleep(1000)
        report('37. nginx 사이트 사용 안 함 (링크 삭제) → 시험 → 다시 읽기', [
            names(off) !== 'disable=0 test=0 reload=0' && `단계 ${names(off)}`,
            listens('1F98') && '8088 이 아직 열림',
            sh(DEBIAN.name, 'test -e /etc/nginx/sites-available/static.example.test && echo ok') !== 'ok' && 'sites-available 파일이 지워짐',
        ], `${names(off)}, 8088 닫힘, sites-available 파일은 그대로`)

        const blogLog = '/var/log/apache2/blog-access.log'
        const access = parseLogAccess(await run(ops, logAccessScript(blogLog)))
        const missing = parseLogAccess(await run(ops, logAccessScript('/var/log/nginx/nope.log')))
        const followed = await followUntil(ops, followLogScript(blogLog, access.how === 'sudo', 5), 'GET /dari-probe',
            () => sh(DEBIAN.name, 'bash -c \'exec 3<>/dev/tcp/127.0.0.1/8080; printf "GET /dari-probe HTTP/1.0\\r\\nHost: blog.example.test\\r\\n\\r\\n" >&3; cat <&3 >/dev/null\''))
        await sleep(1000)
        const tails = count(DEBIAN.name, 'tail')
        report('37. 로그 따라가기: root:adm 750 폴더의 Apache 접근 로그를 sudo -n tail -F 로 (PTY), ops', [
            access.how !== 'sudo' && `접근 ${access.how}`,
            missing.how !== 'missing' && `없는 로그 ${missing.how}`,
            !followed.includes('"GET /dari-probe HTTP/1.0"') && '요청이 로그에 안 옴',
            tails !== 0 && `Ctrl+C 뒤 tail ${tails}개`,
        ], `/var/log/apache2 ${sh(DEBIAN.name, "stat -c '%U:%G %a' /var/log/apache2")} → ${access.how}, 요청 줄 도착, Ctrl+C 뒤 tail ${tails}개; 없는 로그 → ${missing.how}`)

        const s = await readReport(sub, 'debian subroot')
        const sn = server(s, 'nginx')
        const sa = server(s, 'apache')
        const subReload = await steps(sub, [testStep(sn), reloadStep(sn)])
        const subLog = parseLogAccess(await run(sub, logAccessScript(blogLog)))
        report('37. subroot (sudo 에 비밀번호 필요) — 사이트는 파일에서, 시험은 root 필요, 다시 읽기는 password', [
            sn.test !== 'unknown' && `nginx 시험 ${sn.test}`,
            sn.source !== 'files' && `출처 ${sn.source}`,
            !/password is required/.test(sn.sudoError ?? '') && `sudo 오류 ${sn.sudoError}`,
            sites(sn) !== sites(server(await readReport(ops, 'debian ops again'), 'nginx')) && `사이트가 다름 ${sites(sn)}`,
            sa.test !== 'ok' && `Apache 시험 ${sa.test} (계정으로도 됨)`,
            names(subReload) !== 'test=1' && `단계 ${names(subReload)}`,
            classifySudoError(subReload[0]?.code ?? 0, subReload[0]?.output ?? '') !== 'password' && `분류 ${subReload[0]?.output}`,
            subLog.how !== 'denied' && `로그 ${subLog.how}`,
        ], `nginx 시험 ${sn.test} (${sn.sudoError}), 사이트 ${sn.sites.length}개 파일에서, Apache 시험 ${sa.test}; 다시 읽기 → ${subReload[0]?.output} → 터미널 "${terminalCommand([testStep(sn), reloadStep(sn)])}"; 로그 → ${subLog.how} (${subLog.message})`)

        const packagesAfter = sh(DEBIAN.name, 'dpkg-query -W | md5sum')
        report('37. Debian: 아무것도 설치하지 않음', [packages !== packagesAfter && '패키지 목록이 바뀜'], `dpkg-query -W 체크섬 ${packages.slice(0, 8)} 그대로`)
    } finally {
        ops.end()
        sub.end()
    }
}

async function rocky (): Promise<void> {
    const ops = await waitForSsh(ROCKY.port, 'ops')
    docker(['exec', '-i', ROCKY.name, 'sh'], ROCKY_SETUP)
    const packages = sh(ROCKY.name, 'rpm -qa | sort | md5sum')
    const sub = await connect(ROCKY.port, 'subroot')
    const running = (comm: string): number => count(ROCKY.name, comm)
    try {
        const r = await readReport(ops, 'rocky ops')
        const n = server(r, 'nginx')
        const a = server(r, 'apache')
        const refused = await steps(ops, [testStep(a), reloadStep(a)])
        report('37. Rocky 9 (systemd 없음), ops — nginx 는 conf.d, httpd 는 localhost.crt 가 없어 시작 못 함 → 시험 실패, 다시 읽기 거부', [
            r.systemd && 'systemd 라고 함',
            [n.version, n.unit, n.state, n.test, n.source].join() !== 'nginx/1.20.1,,running,ok,dump' && `nginx ${n.version} ${n.unit} ${n.state} ${n.test} ${n.source}`,
            sites(n) !== 'shop.example.test 8082 nginx/conf.d/shop.conf:1, nginx.conf 8081/[::]:8081 nginx/nginx.conf:38' && `nginx 사이트 ${sites(n)}`,
            [a.version, a.layout, a.state, a.test, a.source].join() !== 'Apache/2.4.62 (Rocky Linux),rhel,stopped,failed,dump' && `httpd ${a.version} ${a.state} ${a.test} ${a.source}`,
            sites(a) !== 'httpd.conf 80 httpd/conf/httpd.conf:47, ssl.conf _default_:443 httpd/conf.d/ssl.conf:40' && `httpd 사이트 ${sites(a)}`,
            !/localhost\.crt' does not exist/.test(a.testOutput) && `시험 출력 ${a.testOutput}`,
            names(refused) !== 'test=1' && `단계 ${names(refused)}`,
            running('httpd') !== 0 && 'httpd 가 떠 있음',
        ], `nginx ${n.version} (${n.state}): ${sites(n)} / ${a.version} (${a.state}, 시험 ${a.test}: ${a.testOutput.split('\n')[1]}): ${sites(a)}; 다시 읽기 → ${names(refused)}`)

        sh(ROCKY.name, 'openssl req -x509 -newkey rsa:2048 -nodes -keyout /etc/pki/tls/private/localhost.key -out /etc/pki/tls/certs/localhost.crt -days 30 -subj /CN=localhost 2>/dev/null')
        const graceful = await steps(ops, [testStep(a), reloadStep(a)])
        await sleep(1500)
        const after = server(await readReport(ops, 'rocky ops after'), 'apache')
        report('37. 인증서를 만든 뒤 다시 읽기 → apachectl configtest 통과 → httpd -k graceful 이 시작', [
            names(graceful) !== 'test=0 reload=0' && `단계 ${names(graceful)} ${graceful[graceful.length - 1]?.output}`,
            running('httpd') === 0 && 'httpd 가 안 뜸',
            [after.state, after.test].join() !== 'running,ok' && `다음 목록 ${after.state} ${after.test}`,
        ], `${terminalCommand([testStep(a), reloadStep(a)])} → ${names(graceful)} (${graceful[1]?.output.split('\n').pop()}), httpd 프로세스 ${running('httpd')}개`)

        const master = sh(ROCKY.name, 'cat /run/nginx.pid')
        const workers = children(ROCKY.name, master)
        const nReload = await steps(ops, [testStep(n), reloadStep(n)])
        await sleep(1500)
        const workersAfter = children(ROCKY.name, master)
        report('37. nginx -s reload (systemd 없음): 마스터 그대로, 워커는 새로', [
            names(nReload) !== 'test=0 reload=0' && `단계 ${names(nReload)}`,
            reloadStep(n).argv.join(' ') !== '/usr/sbin/nginx -s reload' && reloadStep(n).argv.join(' '),
            sh(ROCKY.name, 'cat /run/nginx.pid') !== master && '마스터가 바뀜',
            (workers === workersAfter || !workersAfter) && `워커 ${workers} → ${workersAfter}`,
        ], `마스터 ${master} 그대로, 워커 ${workers.trim()} → ${workersAfter.trim()}`)

        const errorLog = after.logs[0]
        const access = parseLogAccess(await run(ops, logAccessScript(errorLog)))
        const followed = await followUntil(ops, followLogScript(errorLog, access.how === 'sudo', 20), 'resuming normal operations')
        const subReport = await readReport(sub, 'rocky subroot')
        const subLog = parseLogAccess(await run(sub, logAccessScript(errorLog)))
        report('37. Rocky: root 700 폴더의 httpd 오류 로그를 sudo -n tail 로, subroot 는 password', [
            errorLog !== '/etc/httpd/logs/error_log' && `로그 ${errorLog}`,
            access.how !== 'sudo' && `접근 ${access.how}`,
            !followed.includes('resuming normal operations') && '시작 기록 없음',
            server(subReport, 'nginx').test !== 'unknown' && `subroot nginx 시험 ${server(subReport, 'nginx').test}`,
            server(subReport, 'apache').test !== 'ok' && `subroot httpd 시험 ${server(subReport, 'apache').test}`,
            subLog.how !== 'denied' && `subroot 로그 ${subLog.how}`,
        ], `${errorLog} (${sh(ROCKY.name, 'stat -c "%U %a" /var/log/httpd')}) → ${access.how}; subroot: nginx 시험 ${server(subReport, 'nginx').test}, httpd 시험 ${server(subReport, 'apache').test}, 로그 ${subLog.how} (${subLog.message})`)

        report('37. Rocky: 아무것도 설치하지 않음', [packages !== sh(ROCKY.name, 'rpm -qa | sort | md5sum') && '패키지 목록이 바뀜'], 'rpm -qa 체크섬 그대로')
    } finally {
        ops.end()
        sub.end()
    }
}

async function main (): Promise<void> {
    start(DEBIAN, true)
    start(ROCKY, false)
    try {
        await debian()
        await rocky()
    } finally {
        for (const c of [DEBIAN, ROCKY]) {
            spawnSync('docker', ['rm', '-f', c.name], { env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
        }
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
