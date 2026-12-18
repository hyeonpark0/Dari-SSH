import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import {
    actionScript, apacheWords, followLogScript, logAccessScript, matchInclude, parseActionOutput, parseApacheS, parseEnvvars, parseLogAccess,
    parseNginxConfig, parseWebServers, reloadStep, siteLabel, siteStep, splitNginxDump, terminalCommand, testStep, WEB_ACTION_MARKER, WEB_MARKER,
    WEB_SCRIPT, WebServer, WebServerReport,
} from '../../src/ssh/webServer'

// Output of WEB_SCRIPT captured from Docker (2026-11-16, scenario 37's containers):
//   - debian12: webserver-debian:test (Debian 12, systemd 252 as PID 1) with nginx 1.22.1 (sites
//     default and app.example.test enabled, static.example.test not; conf.d/status.conf) and Apache
//     2.4.71 on 8080 (000-default and blog enabled, default-ssl not). ops: passwordless sudo for the
//     web server tools; subroot: sudo wants a password. "broken": a conf.d file with a typo.
//   - rocky9: webserver-rocky:test (Rocky 9, no systemd) with nginx 1.20.1 (conf.d/shop.conf) and
//     httpd 2.4.62 that never started: mod_ssl's localhost.crt is missing, so its config test fails.
const root = path.resolve(__dirname, '../../..')
const fixture = (name: string): string => fs.readFileSync(path.join(root, 'test/fixtures/webserver', `${name}.txt`), 'utf8')
const report = (name: string): WebServerReport => parseWebServers(fixture(name))
const server = (r: WebServerReport, kind: string): WebServer => r.servers.find(s => s.kind === kind)!
const rows = (s: WebServer) => s.sites.map(x => [x.loaded ? '+' : '-', siteLabel(x), x.listen.join(','), `${x.file}:${x.line}`])

describe('web server script', () => {
    it('runs both servers, the test as root first, and prefixes every file line', () => {
        assert.ok(WEB_SCRIPT.includes(`echo '${WEB_MARKER}'`))
        assert.ok(WEB_SCRIPT.includes('PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"'), 'nginx / apache2 are in sbin, not in a user PATH')
        assert.ok(WEB_SCRIPT.includes('test_as "$N" -t'))
        assert.ok(WEB_SCRIPT.includes('run_as "$N" -T'), 'the dump only after a passing test')
        assert.ok(WEB_SCRIPT.includes('test_as "$A" configtest'))
        assert.ok(WEB_SCRIPT.includes('O=$(run_as "$X" -S 2>&1)'), 'RHEL: httpd -S (its apachectl has no -S)')
        assert.ok(WEB_SCRIPT.includes("pre() { sed 's/^/|/'; }"))
        assert.ok(!/apt|dnf|yum|apk|install/.test(WEB_SCRIPT), 'nothing is installed')
    })
})

describe('nginx config syntax', () => {
    it('reads directives, blocks, quotes, comments and lines', () => {
        const d = parseNginxConfig([
            'user www-data; # who',
            'http {',
            '    server {',
            '        listen 443 ssl;',
            '        server_name "a.test" b.test;',
            '        location ~ ^/x { proxy_pass http://127.0.0.1:${port}; }',
            "        add_header X-Test 'a; b {c}';",
            '    }',
            '}',
        ].join('\n'))
        assert.deepEqual(d.map(x => [x.name, x.args, x.line]), [['user', ['www-data'], 1], ['http', [], 2]])
        const s = d[1].block![0]
        assert.deepEqual([s.name, s.line], ['server', 3])
        assert.deepEqual(s.block!.map(x => [x.name, x.args, x.line]), [
            ['listen', ['443', 'ssl'], 4],
            ['server_name', ['a.test', 'b.test'], 5],
            ['location', ['~', '^/x'], 6],
            ['add_header', ['X-Test', 'a; b {c}'], 7],
        ])
        assert.deepEqual(s.block![2].block!.map(x => [x.name, x.args]), [['proxy_pass', ['http://127.0.0.1:${port}']]])
    })

    it('splits nginx -T into its files', () => {
        const files = splitNginxDump(['# configuration file /etc/nginx/nginx.conf:', 'a;', '', '# configuration file /etc/nginx/x.conf:', 'b;', ''])
        assert.deepEqual([...files], [['/etc/nginx/nginx.conf', ['a;']], ['/etc/nginx/x.conf', ['b;']]], 'without the empty line nginx adds')
    })

    it('matches includes like nginx (relative to the config folder, sorted)', () => {
        const files = ['/etc/nginx/nginx.conf', '/etc/nginx/sites-enabled/b', '/etc/nginx/sites-enabled/a', '/etc/nginx/conf.d/x.conf', '/etc/nginx/conf.d/x.conf.bak', '/etc/nginx/snippets/ssl.conf']
        assert.deepEqual(matchInclude('/etc/nginx/sites-enabled/*', '/etc/nginx', files), ['/etc/nginx/sites-enabled/a', '/etc/nginx/sites-enabled/b'])
        assert.deepEqual(matchInclude('conf.d/*.conf', '/etc/nginx', files), ['/etc/nginx/conf.d/x.conf'])
        assert.deepEqual(matchInclude('snippets/ssl.conf', '/etc/nginx', files), ['/etc/nginx/snippets/ssl.conf'])
        assert.deepEqual(matchInclude('/etc/nginx/modules-enabled/*.conf', '/etc/nginx', files), [])
    })
})

describe('Apache config syntax', () => {
    it('splits words with quotes', () => {
        assert.deepEqual(apacheWords('CustomLog "logs/access log" combined'), ['CustomLog', 'logs/access log', 'combined'])
        assert.deepEqual(apacheWords("Header set X 'a b'"), ['Header', 'set', 'X', 'a b'])
    })

    it('reads apachectl -S', () => {
        const s = parseApacheS([
            'VirtualHost configuration:',
            '*:8080                 is a NameVirtualHost',
            '         default server 172.17.0.2 (/etc/apache2/sites-enabled/000-default.conf:1)',
            '         port 8080 namevhost blog.example.test (/etc/apache2/sites-enabled/blog.conf:1)',
            '                 alias www.blog.example.test',
            'ServerRoot: "/etc/apache2"',
            'Main DocumentRoot: "/var/www/html"',
            'Main ErrorLog: "/var/log/apache2/error.log"',
        ])
        assert.deepEqual([...s.vhosts], ['/etc/apache2/sites-enabled/000-default.conf:1', '/etc/apache2/sites-enabled/blog.conf:1'])
        assert.deepEqual([s.serverRoot, s.documentRoot, s.errorLog], ['/etc/apache2', '/var/www/html', '/var/log/apache2/error.log'])
    })

    it('reads Debian envvars', () => {
        const v = parseEnvvars(['export APACHE_RUN_USER=www-data', 'export APACHE_LOG_DIR=/var/log/apache2$SUFFIX'])
        assert.equal(v.get('APACHE_LOG_DIR'), '/var/log/apache2')
    })
})

describe('web servers on Debian 12 (systemd, sites-available)', () => {
    it('ops: nginx -T through sudo -n, the server blocks with includes followed', () => {
        const r = report('debian12-ops')
        assert.deepEqual([r.uid, r.systemd, r.servers.map(s => s.kind)], [1001, true, ['nginx', 'apache']])
        const n = server(r, 'nginx')
        assert.deepEqual([n.version, n.layout, n.unit, n.state, n.enabled, n.running, n.test, n.viaSudo, n.source, n.mainConfig],
            ['nginx/1.22.1', 'debian', 'nginx', 'active', 'enabled', true, 'ok', true, 'dump', '/etc/nginx/nginx.conf'])
        assert.deepEqual(rows(n), [
            ['+', 'localhost', '127.0.0.1:8089', '/etc/nginx/conf.d/status.conf:1'],
            ['+', 'app.example.test', '80,[::]:80', '/etc/nginx/sites-enabled/app.example.test:2'],
            ['+', 'app.example.test', '443 ssl', '/etc/nginx/sites-enabled/app.example.test:14'],
            ['+', 'default', '80 default_server,[::]:80 default_server', '/etc/nginx/sites-enabled/default:21'],
            ['-', 'static.example.test', '8088', '/etc/nginx/sites-available/static.example.test:1'],
        ])
        const [, http, https, def] = n.sites
        assert.deepEqual([http.names, http.proxyPass, http.root, http.accessLogs, http.errorLogs, http.site],
            [['app.example.test', 'www.app.example.test'], ['http://127.0.0.1:3000'], undefined, ['/var/log/nginx/app.access.log'], ['/var/log/nginx/app.error.log'], 'app.example.test'])
        assert.deepEqual([https.root, https.proxyPass, https.sslCertificate, https.accessLogs], ['/var/www/app', ['http://127.0.0.1:4000/'], '/etc/ssl/certs/ssl-cert-snakeoil.pem', ['/var/log/nginx/access.log']],
            'ssl_certificate from snippets/snakeoil.conf, the access log of the http block')
        assert.deepEqual([def.names, def.root, def.site], [['_'], '/var/www/html', 'default'])
        assert.deepEqual(n.available.map(a => [a.name, a.enabled, a.linkKind, a.link]), [
            ['app.example.test', true, 'symlink', '/etc/nginx/sites-enabled/app.example.test'],
            ['default', true, 'symlink', '/etc/nginx/sites-enabled/default'],
            ['static.example.test', false, undefined, undefined],
        ])
        assert.deepEqual(n.logs, ['/var/log/nginx/error.log', '/var/log/nginx/access.log', '/var/log/nginx/app.error.log', '/var/log/nginx/app.access.log'],
            'built with --error-log-path=stderr: the config\'s own error_log')
    })

    it('ops: Apache vhosts from the files, loaded ones from apache2ctl -S, ${APACHE_LOG_DIR} filled in', () => {
        const a = server(report('debian12-ops'), 'apache')
        assert.deepEqual([a.version, a.layout, a.binary, a.ctl, a.unit, a.state, a.test, a.source, a.siteTools, a.configRoot],
            ['Apache/2.4.71 (Debian)', 'debian', '/usr/sbin/apache2', '/usr/sbin/apache2ctl', 'apache2', 'active', 'ok', 'dump', true, '/etc/apache2'])
        assert.deepEqual(rows(a), [
            ['+', '000-default.conf', '*:8080', '/etc/apache2/sites-enabled/000-default.conf:1'],
            ['+', 'blog.example.test', '*:8080', '/etc/apache2/sites-enabled/blog.conf:1'],
            ['-', 'default-ssl.conf', '*:443', '/etc/apache2/sites-available/default-ssl.conf:1'],
        ], 'Listen 443 inside <IfModule ssl_module> makes no main server')
        const blog = a.sites[1]
        assert.deepEqual([blog.names, blog.root, blog.proxyPass, blog.errorLogs, blog.accessLogs, blog.site], [
            ['blog.example.test', 'www.blog.example.test', 'old.blog.example.test'], '/var/www/blog', ['/api → http://127.0.0.1:5000/', 'http://127.0.0.1:5001/'],
            ['/var/log/apache2/blog-error.log'], ['/var/log/apache2/blog-access.log'], 'blog.conf',
        ])
        assert.equal(a.sites[2].sslCertificate, '/etc/ssl/certs/ssl-cert-snakeoil.pem')
        assert.deepEqual(a.available.map(x => [x.name, x.enabled]), [['000-default.conf', true], ['blog.conf', true], ['default-ssl.conf', false]])
        assert.deepEqual(a.logs.slice(0, 2), ['/var/log/apache2/error.log', '/var/log/apache2/other_vhosts_access.log'])
    })

    it('Apache vhost names: ServerName first even after ServerAlias, each name once', () => {
        const ops = fixture('debian12-ops')
        // The enabled blog.conf (the first copy) with its aliases first and every name repeated
        const shuffled = ops.replace(/\| {4}ServerName blog\.example\.test\r?\n\| {4}ServerAlias www\.blog\.example\.test \\\r?\n\| {8}old\.blog\.example\.test\r?\n/, [
            '|    ServerAlias www.blog.example.test blog.example.test',
            '|    ServerName blog.example.test',
            '|    ServerAlias old.blog.example.test www.blog.example.test',
            '|    ServerName blog.example.test',
            '',
        ].join('\n'))
        assert.notEqual(shuffled, ops)
        const blog = server(parseWebServers(shuffled), 'apache').sites.find(x => x.site === 'blog.conf')!
        assert.deepEqual([blog.names, siteLabel(blog)], [['blog.example.test', 'www.blog.example.test', 'old.blog.example.test'], 'blog.example.test'])
    })

    it('subroot (sudo wants a password): nginx test unknown, sites from the files; Apache tests as the account', () => {
        const r = report('debian12-subroot')
        const n = server(r, 'nginx')
        assert.deepEqual([n.test, n.viaSudo, n.sudoError, n.source], ['unknown', false, 'a password is required', 'files'])
        assert.match(n.testOutput, /Permission denied/)
        assert.deepEqual(rows(n), rows(server(report('debian12-ops'), 'nginx')), 'the same sites from the files')
        const a = server(r, 'apache')
        assert.deepEqual([a.test, a.viaSudo, a.source, a.unreadable], ['ok', false, 'dump', []])
    })

    it('a broken nginx config: the test failed, the sites still read from the files', () => {
        const n = server(report('debian12-ops-broken'), 'nginx')
        assert.deepEqual([n.test, n.viaSudo, n.source], ['failed', true, 'files'])
        assert.match(n.testOutput, /unknown directive "proxy_pas" in \/etc\/nginx\/conf\.d\/broken\.conf:4/)
        assert.deepEqual(rows(n)[0], ['+', 'broken.example.test', '8090', '/etc/nginx/conf.d/broken.conf:1'])
    })
})

describe('web servers on Rocky 9 (no systemd, conf.d)', () => {
    it('ops: nginx running without a unit, httpd stopped with a failing test', () => {
        const r = report('rocky9-ops')
        assert.deepEqual([r.uid, r.systemd], [1000, false])
        const n = server(r, 'nginx')
        assert.deepEqual([n.version, n.layout, n.unit, n.state, n.test, n.source, n.available], ['nginx/1.20.1', 'other', undefined, 'running', 'ok', 'dump', []])
        assert.deepEqual(rows(n), [
            ['+', 'shop.example.test', '8082', '/etc/nginx/conf.d/shop.conf:1'],
            ['+', 'nginx.conf', '8081,[::]:8081', '/etc/nginx/nginx.conf:38'],
        ])
        assert.deepEqual([n.sites[0].proxyPass, n.sites[1].root], [['http://127.0.0.1:6000'], '/usr/share/nginx/html'])
        const a = server(r, 'apache')
        assert.deepEqual([a.version, a.layout, a.binary, a.ctl, a.state, a.running, a.test, a.viaSudo, a.source],
            ['Apache/2.4.62 (Rocky Linux)', 'rhel', '/usr/sbin/httpd', '/usr/sbin/apachectl', 'stopped', false, 'failed', true, 'dump'])
        assert.match(a.testOutput, /localhost\.crt' does not exist or is empty/)
        assert.deepEqual(rows(a), [
            ['+', 'httpd.conf', '80', '/etc/httpd/conf/httpd.conf:47'],
            ['+', 'ssl.conf', '_default_:443', '/etc/httpd/conf.d/ssl.conf:40'],
        ], 'the main server on Listen 80, the ssl.conf vhost on 443')
        assert.deepEqual([a.sites[0].main, a.sites[0].root, a.sites[1].sslCertificate], [true, '/var/www/html', '/etc/pki/tls/certs/localhost.crt'])
        assert.deepEqual(a.logs.slice(0, 2), ['/etc/httpd/logs/error_log', '/etc/httpd/logs/access_log'], 'relative to ServerRoot')
    })

    it('subroot: nginx test unknown (the account may not open the logs), httpd still failed for the cert', () => {
        const r = report('rocky9-subroot')
        assert.deepEqual([server(r, 'nginx').test, server(r, 'nginx').source], ['unknown', 'files'])
        assert.deepEqual(rows(server(r, 'nginx')), rows(server(report('rocky9-ops'), 'nginx')))
        assert.equal(server(r, 'apache').test, 'failed')
    })
})

describe('web server actions', () => {
    const deb = report('debian12-ops')
    const rocky = report('rocky9-ops')

    it('tests with nginx -t / apachectl configtest', () => {
        assert.deepEqual(testStep(server(deb, 'nginx')).argv, ['/usr/sbin/nginx', '-t'])
        assert.deepEqual(testStep(server(deb, 'apache')).argv, ['/usr/sbin/apache2ctl', 'configtest'])
        assert.deepEqual(testStep(server(rocky, 'apache')).argv, ['/usr/sbin/apachectl', 'configtest'])
    })

    it('reloads through systemd when it runs the server, the server\'s own signal otherwise', () => {
        assert.deepEqual(reloadStep(server(deb, 'nginx')).argv, ['systemctl', 'reload', 'nginx'])
        assert.deepEqual(reloadStep(server(deb, 'apache')).argv, ['systemctl', 'reload', 'apache2'])
        assert.deepEqual(reloadStep(server(rocky, 'nginx')).argv, ['/usr/sbin/nginx', '-s', 'reload'])
        assert.deepEqual(reloadStep(server(rocky, 'apache')).argv, ['/usr/sbin/httpd', '-k', 'graceful'], 'RHEL apachectl graceful asks systemctl')
        assert.deepEqual(reloadStep({ ...server(deb, 'apache'), unit: undefined }).argv, ['/usr/sbin/apache2ctl', 'graceful'])
    })

    it('enables / disables Debian sites: the link for nginx, a2ensite / a2dissite for Apache', () => {
        const n = server(deb, 'nginx')
        const a = server(deb, 'apache')
        const site = (s: WebServer, name: string) => s.available.find(x => x.name === name)!
        assert.deepEqual(siteStep(n, site(n, 'static.example.test'), true).argv,
            ['ln', '-s', '/etc/nginx/sites-available/static.example.test', '/etc/nginx/sites-enabled/static.example.test'])
        assert.deepEqual(siteStep(n, site(n, 'app.example.test'), false).argv, ['rm', '/etc/nginx/sites-enabled/app.example.test'])
        assert.throws(() => siteStep(n, { ...site(n, 'default'), linkKind: 'file' }, false), /not a link/)
        assert.throws(() => siteStep(n, { ...site(n, 'default'), name: 'a b; rm -rf /' }, true), /not a site name/)
        assert.deepEqual(siteStep(a, site(a, 'default-ssl.conf'), true).argv, ['a2ensite', '-q', 'default-ssl'])
        assert.deepEqual(siteStep(a, site(a, 'blog.conf'), false).argv, ['a2dissite', '-q', 'blog'])
    })

    it('runs the steps as root and stops at the first failure', () => {
        const steps = [testStep(server(deb, 'nginx')), reloadStep(server(deb, 'nginx'))]
        const s = actionScript(steps)
        assert.ok(s.includes(`echo '${WEB_ACTION_MARKER}'`))
        assert.ok(s.includes("O=$(asroot '/usr/sbin/nginx' '-t' 2>&1); E=$?"))
        assert.ok(s.includes("O=$(asroot 'systemctl' 'reload' 'nginx' 2>&1); E=$?"))
        assert.equal(s.match(/\[ "\$E" = 0 \] \|\| exit 0/g)?.length, 2)
        assert.ok(s.indexOf("'-t'") < s.indexOf("'reload'"), 'test first')
        assert.equal(terminalCommand(steps), 'sudo /usr/sbin/nginx -t && sudo systemctl reload nginx')
        assert.equal(terminalCommand([{ name: 'x', argv: ['tail', '/var/log/my site.log'] }]), "sudo tail '/var/log/my site.log'")
    })

    it('reads the step results (captured: a failed test, then a test and reload)', () => {
        const failed = parseActionOutput([
            WEB_ACTION_MARKER, '@@step test',
            '|2026/11/16 13:38:06 [emerg] 3169#3169: unknown directive "proxy_pas" in /etc/nginx/conf.d/broken.conf:4',
            '|nginx: configuration file /etc/nginx/nginx.conf test failed', '@@exit 1', '',
        ].join('\n'))
        assert.deepEqual(failed.map(s => [s.name, s.code]), [['test', 1]])
        assert.match(failed[0].output, /proxy_pas/)
        const ok = parseActionOutput([
            WEB_ACTION_MARKER, '@@step test', '|nginx: the configuration file /etc/nginx/nginx.conf syntax is ok',
            '|nginx: configuration file /etc/nginx/nginx.conf test is successful', '@@exit 0', '@@step reload', '|', '@@exit 0', '@@end', '',
        ].join('\r\n'))
        assert.deepEqual(ok.map(s => [s.name, s.code, s.output]), [['test', 0, 'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful'], ['reload', 0, '']])
        assert.throws(() => parseActionOutput('sh: not found'), /unexpected output/)
    })

    it('logs: how to read them, and following with tail -F', () => {
        const s = logAccessScript("/var/log/it's.log")
        assert.ok(s.includes("[ -r '/var/log/it'\\''s.log' ]"))
        assert.ok(s.includes('sudo -n tail -c 1 --'), 'tail -n 0 would not open the file')
        assert.deepEqual(parseLogAccess(`${WEB_ACTION_MARKER}\n@@log sudo\n`), { how: 'sudo' })
        assert.deepEqual(parseLogAccess('@@log denied sudo: a password is required\n'), { how: 'denied', message: 'a password is required' })
        assert.deepEqual(parseLogAccess('@@log missing\n'), { how: 'missing' })
        assert.equal(followLogScript('/var/log/nginx/access.log', false), "exec tail -n 200 -F -- '/var/log/nginx/access.log'")
        assert.equal(followLogScript('/var/log/httpd/error_log', true, 50), "exec sudo -n tail -n 50 -F -- '/var/log/httpd/error_log'")
    })
})
