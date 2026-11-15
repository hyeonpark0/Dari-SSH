import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as net from 'net'
import * as tls from 'tls'
import { CERTS_MARKER, CERTS_READ_MARKER, fetchCertificate, readTlsCertificates } from '../../src/ssh/tlsCertificates'
import { PORTS_MARKER } from '../../src/ssh/listeningPorts'
import { makeCert } from './testCert'

const DAY = 86400000
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0')

/** Real TLS servers on this PC stand in for the server's ports; tunnels are plain TCP connections */
describe('TLS certificates over tunnels', () => {
    const now = Date.now()
    const ca = makeCert({ cn: 'Test CA', notAfter: now + 3650 * DAY })
    const soon = makeCert({ cn: 'soon.example.test', altNames: ['soon.example.test'], notAfter: now + 10 * DAY + 3600000, issuer: { cn: 'Test CA', key: ca.key } })
    const other = makeCert({ cn: 'other.example.test', altNames: ['other.example.test'], notAfter: now - 2 * DAY + 3600000, issuer: { cn: 'Test CA', key: ca.key } })
    const self = makeCert({ cn: 'self.example.test', notAfter: now + 400 * DAY + 3600000 })
    const servers: net.Server[] = []
    let web = 0
    let selfPort = 0
    let plain = 0
    let silent = 0

    const listen = async (srv: net.Server): Promise<number> => {
        servers.push(srv)
        await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
        return (srv.address() as net.AddressInfo).port
    }

    before(async () => {
        // a web server with two virtual hosts: the default and other.example.test (SNI)
        const otherCtx = tls.createSecureContext({ key: other.key, cert: other.cert })
        web = await listen(tls.createServer({ key: soon.key, cert: soon.cert, SNICallback: (name, cb) => cb(null, name === 'other.example.test' ? otherCtx : undefined) }, s => s.end()))
        selfPort = await listen(tls.createServer({ key: self.key, cert: self.cert }, s => s.end()))
        plain = await listen(net.createServer(s => s.end('SSH-2.0-OpenSSH_9.6\r\n')))
        silent = await listen(net.createServer(() => undefined)) // accepts, never answers
    })

    after(() => {
        for (const s of servers) {
            s.close()
        }
    })

    it('fetchCertificate: the certificate of a TLS server, an error for others, a timeout for a silent one', async () => {
        const pem = await fetchCertificate(net.connect(web, '127.0.0.1'), 'other.example.test', 3000)
        assert.match(pem, /^-----BEGIN CERTIFICATE-----/)
        await assert.rejects(fetchCertificate(net.connect(plain, '127.0.0.1'), undefined, 3000))
        const t0 = Date.now()
        await assert.rejects(fetchCertificate(net.connect(silent, '127.0.0.1'), undefined, 300), /no TLS answer/)
        assert.ok(Date.now() - t0 < 2000)
    })

    it('every listening port is tried, names from the configs find other virtual hosts, files and ports are merged', async () => {
        const ports = [web, selfPort, plain, silent]
        const discovery = [
            CERTS_MARKER, '@@uid 1000', '@@now 1794761582', '@@hostname web1', '@@openssl ', '@@config',
            '/etc/nginx/sites-enabled/a:    server_name soon.example.test other.example.test;',
            '/etc/nginx/sites-enabled/a:    ssl_certificate /etc/nginx/soon.crt;',
            '@@end',
            PORTS_MARKER, '@@uid 1000', '@@tcp',
            ...ports.map((p, i) => `   ${i}: 0100007F:${hex(p)} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${100 + i} 1`),
            '@@tcp6', '@@sockets', '@@procs', '@@users', '1000 web', '@@end', '',
        ].join('\n')
        const tunnels: string[] = []
        const r = await readTlsCertificates({
            exec: async script => ({
                stdout: script.includes(CERTS_READ_MARKER) ? `${CERTS_READ_MARKER}\n@@file - /etc/nginx/soon.crt\n${soon.cert}${ca.cert}@@end\n` : discovery,
                stderr: '', code: 0,
            }),
            openTunnel: async (host, port) => {
                tunnels.push(`${host}:${port}`)
                return net.connect(port, host)
            },
        }, { now, timeoutMs: 500, serverName: 'web1.example.test' })
        assert.equal(r.ports.method, 'forward')
        assert.deepEqual(r.ports.checked, [...ports].sort((a, b) => a - b))
        assert.deepEqual(r.ports.tls.sort(), [web, selfPort].sort())
        assert.ok(tunnels.includes(`127.0.0.1:${plain}`) && tunnels.includes(`127.0.0.1:${silent}`))
        assert.deepEqual(r.certificates.map(c => [c.name, c.status, c.daysLeft, c.selfSigned]), [
            ['other.example.test', 'expired', -2, false],
            ['soon.example.test', 'warning', 10, false],
            ['self.example.test', 'ok', 400, true],
        ])
        assert.deepEqual(r.certificates[0].locations, [{ kind: 'port', port: web, serverName: 'other.example.test' }])
        assert.deepEqual(r.certificates[1].locations, [{ kind: 'port', port: web }, { kind: 'file', path: '/etc/nginx/soon.crt', viaSudo: false }])
        assert.equal(r.certificates[1].issuerName, 'Test CA')
        assert.equal(r.openssl, undefined)
    })
})
