import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    buildOpensslScript, buildReadScript, CERTS_MARKER, CertTransport, describeCertificate, DISCOVERY_SCRIPT, isSniName, locationText,
    parseDiscovery, parseOpensslOutput, parseReadOutput, ProbeRequest, readTlsCertificates,
} from '../../src/ssh/tlsCertificates'
import { PORTS_MARKER } from '../../src/ssh/listeningPorts'
import { CAPTURED_AT, OPS_DISCOVERY, OPS_READ, SUB_DISCOVERY, SUB_OPENSSL, SUB_OPENSSL_SNI, SUB_READ } from './tlsCertificates.data'

const NOW = CAPTURED_AT * 1000
const DAY = 86400000

function pemOf (read: string, path: string): string {
    const f = parseReadOutput(read).read.find(x => x.path === path)
    assert.ok(f?.pem, path)
    return f.pem
}

describe('TLS certificates: discovery', () => {
    it('the script asks for the Let\'s Encrypt names, the web server configs, then the listening ports', () => {
        assert.ok(DISCOVERY_SCRIPT.startsWith('export LC_ALL=C'))
        assert.ok(DISCOVERY_SCRIPT.indexOf(CERTS_MARKER) < DISCOVERY_SCRIPT.indexOf(PORTS_MARKER))
        assert.match(DISCOVERY_SCRIPT, /sudo -n ls -1 \$L/)
        assert.doesNotMatch(DISCOVERY_SCRIPT, /\/etc\/ssl\/certs/, 'the CA store is not read')
        assert.doesNotMatch(DISCOVERY_SCRIPT, /apk |apt-get|yum |dnf /, 'nothing is installed')
    })

    it('ops (sudo -n allowed for ls): Let\'s Encrypt names through sudo, config files resolved, ports', () => {
        const d = parseDiscovery(`Welcome!\n${OPS_DISCOVERY}`)
        assert.equal(d.uid, 1000)
        assert.equal(d.now, NOW)
        assert.equal(d.hostname, '9c44b1bf79ec')
        assert.match(d.openssl ?? '', /^OpenSSL 3\.3\.7/)
        assert.deepEqual(d.letsencrypt, { names: ['le.example.test'], viaSudo: true, denied: false }, 'README is not a certificate')
        assert.deepEqual(d.configFiles, [
            '/etc/nginx/certs/soon.crt',
            '/etc/nginx/certs/old.crt', // "certs/old.crt" is relative to the nginx prefix
            '/etc/nginx/certs/year.crt', // quotes removed
            '/etc/letsencrypt/live/le.example.test/fullchain.pem',
        ])
        assert.deepEqual(d.serverNames, ['soon.example.test', 'www.soon.example.test', 'old.example.test', 'year.example.test', 'le.example.test'], 'not "localhost"')
        assert.deepEqual(d.ports.map(p => p.port), [22, 80, 443, 8443, 9443])
        assert.deepEqual(d.ports.find(p => p.port === 9443)?.addresses, ['127.0.0.1'])
    })

    it('subroot (sudo wants a password): the Let\'s Encrypt folder is reported as not readable', () => {
        const d = parseDiscovery(SUB_DISCOVERY)
        assert.deepEqual(d.letsencrypt, { names: [], viaSudo: false, denied: true, sudoError: 'a password is required' })
        assert.equal(d.configFiles.length, 4)
        assert.deepEqual(d.ports.map(p => p.port), [22, 80, 443, 8443, 9443], 'connections (state 06, 01) are not listening ports')
    })

    it('Apache lines, variables and a server without configs or Let\'s Encrypt', () => {
        const d = parseDiscovery([
            CERTS_MARKER, '@@uid 0', '@@now 100', '@@hostname ', '@@openssl ', '@@config',
            '/etc/apache2/sites-enabled/default-ssl.conf:\t\tSSLCertificateFile\t/etc/ssl/certs/ssl-cert-snakeoil.pem',
            '/etc/apache2/sites-enabled/site.conf:    ServerName www.example.org:443',
            '/etc/apache2/sites-enabled/site.conf:    ServerAlias example.org *.example.org',
            '/etc/httpd/conf.d/ssl.conf:SSLCertificateFile conf/server.crt',
            '/etc/nginx/sites-enabled/dyn:    ssl_certificate /etc/ssl/$ssl_server_name.crt;',
            '/etc/nginx/sites-enabled/dyn:    ssl_certificate data:$cert;',
            '/etc/nginx/sites-enabled/dyn:    server_name _ ~^(?<sub>.+)\\.example\\.net$ 10.0.0.5 example.net;',
            '@@end',
        ].join('\n'))
        assert.equal(d.uid, 0)
        assert.equal(d.now, 100000)
        assert.equal(d.hostname, undefined)
        assert.equal(d.openssl, undefined, 'no openssl on the server')
        assert.equal(d.letsencrypt, undefined)
        assert.deepEqual(d.configFiles, ['/etc/ssl/certs/ssl-cert-snakeoil.pem', '/etc/httpd/conf/server.crt'])
        assert.deepEqual(d.serverNames, ['www.example.org', 'example.org', 'example.net'])
        assert.deepEqual(d.ports, [])
    })

    it('rejects unrelated output', () => {
        assert.throws(() => parseDiscovery('sh: syntax error'))
    })

    it('SNI names: host names only', () => {
        assert.ok(isSniName('www.example.org'))
        assert.ok(!isSniName('localhost'))
        assert.ok(!isSniName('10.0.0.5'))
        assert.ok(!isSniName('*.example.org'))
        assert.ok(!isSniName('_'))
        assert.ok(!isSniName('-bad.example'))
    })
})

describe('TLS certificates: files', () => {
    it('the read script quotes paths and falls back to sudo -n cat', () => {
        const s = buildReadScript(['/etc/nginx/certs/soon.crt', "/srv/it's here/a b.pem"])
        assert.match(s, /^r '\/etc\/nginx\/certs\/soon\.crt'$/m)
        assert.match(s, /^r '\/srv\/it'\\''s here\/a b\.pem'$/m)
        assert.match(s, /sudo -n cat "\$1"/)
    })

    it('ops: the root-only Let\'s Encrypt cert.pem read through sudo, the others directly', () => {
        const r = parseReadOutput(OPS_READ)
        assert.deepEqual(r.read.map(f => [f.path, f.viaSudo, !!f.pem]), [
            ['/etc/letsencrypt/live/le.example.test/cert.pem', true, true],
            ['/etc/nginx/certs/soon.crt', false, true],
            ['/etc/nginx/certs/old.crt', false, true],
            ['/etc/nginx/certs/year.crt', false, true],
        ])
        assert.deepEqual([r.denied, r.missing, r.sudoError], [[], [], undefined])
    })

    it('subroot: fullchain.pem below the root-only folder is denied with sudo\'s reason', () => {
        const r = parseReadOutput(SUB_READ)
        assert.equal(r.read.length, 3)
        assert.deepEqual(r.denied, ['/etc/letsencrypt/live/le.example.test/fullchain.pem'])
        assert.equal(r.sudoError, 'a password is required')
    })

    it('a fullchain file gives its first certificate; missing files and non-PEM files', () => {
        const soon = pemOf(OPS_READ, '/etc/nginx/certs/soon.crt')
        const year = pemOf(OPS_READ, '/etc/nginx/certs/year.crt')
        const r = parseReadOutput([
            '@@dari-certs-read 1', '@@file - /etc/ssl/fullchain.pem', soon.trim(), year.trim(), '',
            '@@missing /etc/nginx/gone.crt', '@@file - /etc/ssl/key-only.pem', '-----BEGIN PRIVATE KEY-----', 'abc', '-----END PRIVATE KEY-----', '@@end',
        ].join('\n'))
        assert.equal(r.read[0].pem?.trim(), soon.trim())
        assert.equal(r.read[1].pem, undefined)
        assert.deepEqual(r.missing, ['/etc/nginx/gone.crt'])
    })
})

describe('TLS certificates: parsing a certificate', () => {
    it('CA-signed, 10 days at creation: a warning with 9 whole days left', () => {
        const c = describeCertificate(pemOf(OPS_READ, '/etc/nginx/certs/soon.crt'), NOW)
        assert.equal(c.name, 'soon.example.test')
        assert.equal(c.commonName, 'soon.example.test')
        assert.deepEqual(c.altNames, ['soon.example.test', 'www.soon.example.test'])
        assert.equal(c.issuerName, 'Dari Test CA')
        assert.equal(c.issuer, 'O=Dari Test, CN=Dari Test CA')
        assert.equal(c.selfSigned, false)
        assert.equal(c.key, 'RSA 2048')
        assert.equal(c.daysLeft, 9)
        assert.equal(c.status, 'warning')
        assert.ok(c.notAfter - c.notBefore === 10 * DAY)
        assert.match(c.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    })

    it('self-signed EC for a year, with an IP address in subjectAltName', () => {
        const c = describeCertificate(pemOf(OPS_READ, '/etc/nginx/certs/year.crt'), NOW)
        assert.equal(c.selfSigned, true)
        assert.equal(c.subject, 'O=Dari, CN=year.example.test')
        assert.equal(c.issuerName, 'year.example.test')
        assert.deepEqual(c.altNames, ['year.example.test', '127.0.0.1'])
        assert.equal(c.key, 'EC prime256v1')
        assert.equal(c.status, 'ok')
        assert.equal(c.daysLeft, 364)
    })

    it('expired on 2025-02-01', () => {
        const c = describeCertificate(pemOf(OPS_READ, '/etc/nginx/certs/old.crt'), NOW)
        assert.equal(c.notAfter, Date.UTC(2025, 1, 1))
        assert.equal(c.notBefore, Date.UTC(2025, 0, 1))
        assert.equal(c.status, 'expired')
        assert.ok(c.daysLeft < -600)
    })

    it('the status changes at 30 days and at the end of validity', () => {
        const pem = pemOf(OPS_READ, '/etc/letsencrypt/live/le.example.test/cert.pem')
        const end = describeCertificate(pem, NOW).notAfter
        assert.equal(describeCertificate(pem, end - 30 * DAY).status, 'ok')
        assert.equal(describeCertificate(pem, end - 30 * DAY + 1).status, 'warning')
        assert.equal(describeCertificate(pem, end - 1).daysLeft, 0)
        assert.equal(describeCertificate(pem, end).status, 'expired')
    })
})

describe('TLS certificates: openssl on the server', () => {
    const reqs: ProbeRequest[] = [22, 80, 443, 8443, 9443].map(port => ({ host: '127.0.0.1', port }))

    it('the script runs openssl s_client with a timeout and only keeps the certificate', () => {
        const s = buildOpensslScript([{ host: '::1', port: 443, serverName: 'a.example' }, { host: '127.0.0.1', port: 8443 }], 4)
        assert.match(s, /T="timeout 4"/)
        assert.match(s, /^p '\[::1\]' 443 'a\.example'$/m)
        assert.match(s, /^p '127\.0\.0\.1' 8443 ''$/m)
        assert.match(s, /-servername "\$3"/)
    })

    it('captured: 22 and 80 speak no TLS, 443, 8443 and 9443 send their certificate', () => {
        const r = parseOpensslOutput(SUB_OPENSSL, reqs)
        assert.deepEqual(r.map(x => [x.req.port, !!x.pem]), [[22, false], [80, false], [443, true], [8443, true], [9443, true]])
        assert.equal(describeCertificate(r[2].pem!, NOW).name, 'soon.example.test')
        assert.equal(describeCertificate(r[4].pem!, NOW).name, 'le.example.test')
    })
})

describe('TLS certificates: everything together (captured answers replayed)', () => {
    /** Answers each script with what the real server said; tunnels refused like AllowTcpForwarding no */
    function replay (answers: Record<string, string>, log: string[]): CertTransport {
        return {
            exec: async script => {
                const marker = script.split('\n')[1]
                // the second openssl round sends names (SNI)
                const sni = marker.includes('openssl') && /^p '[^']+' \d+ '[a-z]/m.test(script)
                const key = sni ? 'openssl-sni' : marker
                log.push(key)
                return { stdout: answers[key] ?? '', stderr: '', code: 0 }
            },
            openTunnel: async () => {
                log.push('tunnel')
                throw Object.assign(new Error('(SSH) Channel open failure: administratively prohibited: open failed'), { reason: 1 })
            },
        }
    }

    it('subroot: no forwarding → the server\'s openssl (SNI finds old.example.test on 443), Let\'s Encrypt not readable', async () => {
        const log: string[] = []
        const r = await readTlsCertificates(replay({
            "echo '@@dari-certs 1'": SUB_DISCOVERY,
            "echo '@@dari-certs-read 1'": SUB_READ,
            "echo '@@dari-certs-openssl 1'": SUB_OPENSSL,
            'openssl-sni': SUB_OPENSSL_SNI,
        }, log), { now: NOW, serverName: '127.0.0.1' })
        assert.deepEqual(log.filter(x => x !== 'tunnel'), ["echo '@@dari-certs 1'", "echo '@@dari-certs-read 1'", "echo '@@dari-certs-openssl 1'", 'openssl-sni'])
        assert.equal(r.ports.method, 'openssl')
        assert.deepEqual(r.ports.checked, [22, 80, 443, 8443, 9443])
        assert.deepEqual(r.ports.tls, [443, 8443, 9443])
        assert.deepEqual(r.certificates.map(c => [c.name, c.status, c.selfSigned]), [
            ['old.example.test', 'expired', false],
            ['soon.example.test', 'warning', false],
            ['le.example.test', 'ok', false],
            ['year.example.test', 'ok', true],
        ], 'soonest first')
        assert.deepEqual(r.certificates.map(c => c.locations.map(l => locationText(l))), [
            [':443 (old.example.test)', '/etc/nginx/certs/old.crt'],
            [':443', '/etc/nginx/certs/soon.crt'],
            [':9443'],
            [':8443', '/etc/nginx/certs/year.crt'],
        ])
        assert.equal(r.files.letsencryptDenied, true)
        assert.deepEqual(r.files.denied, [], 'the folder is reported once')
        assert.equal(r.files.sudoError, 'a password is required')
        assert.equal(r.hostname, '9c44b1bf79ec')
    })

    it('no forwarding and no openssl: ports are not checked, files still are', async () => {
        const log: string[] = []
        const r = await readTlsCertificates(replay({
            "echo '@@dari-certs 1'": SUB_DISCOVERY.replace(/^@@openssl .*$/m, '@@openssl '),
            "echo '@@dari-certs-read 1'": SUB_READ,
        }, log), { now: NOW })
        assert.ok(!log.some(x => x.includes('openssl')))
        assert.deepEqual([r.ports.method, r.ports.reason, r.ports.checked], ['none', 'no-forwarding-no-openssl', []])
        assert.deepEqual(r.certificates.map(c => c.name), ['old.example.test', 'soon.example.test', 'year.example.test'])
    })

    it('ops: cert.pem of Let\'s Encrypt is read once (not fullchain.pem again) through sudo', async () => {
        const scripts: string[] = []
        const r = await readTlsCertificates({
            exec: async script => {
                scripts.push(script)
                return { stdout: script.includes('@@dari-certs-read') ? OPS_READ : script.includes('@@dari-certs-openssl') ? '@@dari-certs-openssl 1\n@@end\n' : OPS_DISCOVERY, stderr: '', code: 0 }
            },
            openTunnel: async () => {
                throw Object.assign(new Error('Channel open failure: connect failed'), { reason: 2 })
            },
        }, { now: NOW })
        assert.match(scripts[1], /^r '\/etc\/letsencrypt\/live\/le\.example\.test\/cert\.pem'$/m)
        assert.doesNotMatch(scripts[1], /fullchain/)
        assert.equal(scripts.length, 2, 'refused connections are not "forwarding prohibited": no openssl')
        assert.equal(r.ports.method, 'forward')
        assert.deepEqual(r.ports.tls, [])
        assert.deepEqual(r.certificates.find(c => c.name === 'le.example.test')?.locations, [{ kind: 'file', path: '/etc/letsencrypt/live/le.example.test/cert.pem', viaSudo: true }])
    })
})
