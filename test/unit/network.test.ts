import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import {
    formatTarget, hexToIpv4, hexToIpv6, NET_MARKER, NET_SCRIPT, parseIfconfig, parseIpRoute, parseNetworkReport, parseReach,
    parseReachTarget, parseResolvConf, parseResolvectl, parseResolved, reachScript, REACH_MARKER,
} from '../../src/ssh/network'

// Output of NET_SCRIPT / reachScript captured from Docker (2026-11-16): sshtool-systemd (Debian 12
// slim: no ip, no ifconfig), dari-openssh:test (Alpine, BusyBox 1.36.1) and netinfo-full (Debian 12 +
// iproute2 6.1, systemd-resolved, curl 7.88, net-tools), each on the default bridge (eth0) and a
// user-defined network with IPv6 (eth1). The *-ifconfig / *-nettools runs hid `ip` with a shell function.
const root = path.resolve(__dirname, '../../..')
const fixture = (name: string): string => fs.readFileSync(path.join(root, 'test/fixtures/network', `${name}.txt`), 'utf8')
/** As over SSH: SSH_CONNECTION is "client port server port" */
const overSsh = (text: string, server: string): string => text.replace(/^@@conn *$/m, `@@conn 172.17.0.1 50122 ${server} 22`)

const addrs = (r: ReturnType<typeof parseNetworkReport>, name: string): string[] =>
    r.interfaces.find(i => i.name === name)!.addresses.map(a => `${a.address}/${a.prefix}${a.scope === 'link' ? ' link' : ''}`)

describe('network report', () => {
    it('Debian 12 slim without ip or ifconfig: /sys/class/net, fib_trie + /proc/net/route, if_inet6', () => {
        const r = parseNetworkReport(overSsh(fixture('net-debian'), '172.17.0.3'))
        assert.equal(r.interfaceSource, 'sysfs')
        assert.equal(r.routeSource, 'proc')
        assert.equal(r.uid, 1001)
        assert.equal(r.hostname, '2d369ea5af12')
        assert.deepEqual(r.interfaces.map(i => [i.name, i.state, i.mac, i.mtu, i.loopback, i.mine]), [
            ['eth0', 'UP', 'f6:e8:37:8b:9e:99', 1500, false, true],
            ['eth1', 'UP', '92:9e:40:8e:65:ae', 1500, false, false],
            ['lo', 'UNKNOWN', undefined, 65536, true, false],
        ])
        assert.deepEqual(addrs(r, 'eth0'), ['172.17.0.3/16'])
        assert.deepEqual(addrs(r, 'eth1'), ['172.29.10.2/24', 'fd00:dada::2/64', 'fe80::909e:40ff:fe8e:65ae/64 link'])
        assert.deepEqual(addrs(r, 'lo'), ['127.0.0.1/8', '::1/128'])
        assert.deepEqual([r.interfaces[1].rxBytes, r.interfaces[1].txBytes], [7984, 3374])
        assert.deepEqual(r.gateways.map(g => [g.family, g.gateway, g.dev]), [[4, '172.29.10.1', 'eth1'], [6, 'fd00:dada::1', 'eth1']])
        // local addresses, rejects and multicast of /proc/net/ipv6_route are left out
        assert.deepEqual(r.routes.map(x => x.line), [
            'default via 172.29.10.1 dev eth1', 'default via fd00:dada::1 dev eth1 metric 1024',
            '172.17.0.0/16 dev eth0', '172.29.10.0/24 dev eth1', 'fd00:dada::/64 dev eth1 metric 256', 'fe80::/64 dev eth1 metric 256',
        ])
        assert.deepEqual([r.dns.nameservers, r.dns.options, r.dns.search, r.dns.stub], [['127.0.0.11'], ['ndots:0'], [], false])
        assert.equal(r.hosts.length, 9)
        assert.deepEqual(r.hosts[0], { address: '127.0.0.1', names: ['localhost'] })
    })

    it('Alpine with BusyBox: ip -o addr / ip -o link (eth0@if7, M-DOWN), ip route with double spaces', () => {
        const r = parseNetworkReport(overSsh(fixture('net-alpine'), '172.17.0.4'))
        assert.equal(r.interfaceSource, 'ip -o')
        assert.equal(r.routeSource, 'ip')
        assert.deepEqual(r.interfaces.map(i => [i.name, i.state, i.mac, i.mine]), [
            ['eth0', 'UP', '5a:1f:8c:36:d2:d0', true], ['eth1', 'UP', 'ae:a5:a6:b3:ad:cb', false], ['lo', 'UNKNOWN', undefined, false],
        ])
        assert.deepEqual(addrs(r, 'eth1'), ['172.29.10.3/24', 'fd00:dada::3/64', 'fe80::aca5:a6ff:feb3:adcb/64 link'])
        const lan = r.routes.find(x => x.dest === '172.17.0.0/16')!
        assert.deepEqual([lan.dev, lan.src], ['eth0', '172.17.0.4'])
        assert.deepEqual(r.gateways.map(g => g.gateway), ['172.29.10.1', 'fd00:dada::1'])
        // BusyBox lists "multicast ff00::/8"; not a unicast route
        assert.ok(!r.routes.some(x => x.dest.startsWith('ff00')))
    })

    it('Debian with iproute2: ip -j addr, resolv.conf on the systemd-resolved stub with the real upstream servers', () => {
        const r = parseNetworkReport(overSsh(fixture('net-full'), '172.17.0.2'))
        assert.equal(r.interfaceSource, 'ip -j')
        assert.deepEqual(r.interfaces.map(i => [i.name, i.state, i.mac, i.mine, i.rxBytes]), [
            ['eth0', 'UP', '5a:a2:64:95:62:26', true, 1772], ['eth1', 'UP', '8a:f5:4b:48:58:70', false, 12351], ['lo', 'UNKNOWN', undefined, false, 3905],
        ])
        assert.deepEqual(addrs(r, 'eth1'), ['172.29.10.4/24', 'fd00:dada::4/64', 'fe80::88f5:4bff:fe48:5870/64 link'])
        const ra = r.routes.find(x => x.dest === '172.29.10.0/24')!
        assert.deepEqual([ra.proto, ra.src], ['kernel', '172.29.10.4'])
        assert.equal(r.routes.find(x => x.family === 6 && x.dest === 'default')!.metric, 1024)
        assert.deepEqual([r.dns.stub, r.dns.nameservers, r.dns.upstream, r.dns.upstreamSource, r.dns.search], [true, ['127.0.0.53'], ['192.168.65.7'], 'resolv.conf', []])
    })

    it('BusyBox ifconfig (no ip): IPv4 with Mask:, IPv6 from /proc/net/if_inet6, routes from /proc', () => {
        const r = parseNetworkReport(fixture('net-alpine-ifconfig'))
        assert.equal(r.interfaceSource, 'ifconfig')
        assert.deepEqual(addrs(r, 'eth0'), ['172.17.0.4/16'])
        assert.deepEqual(addrs(r, 'eth1'), ['172.29.10.3/24', 'fd00:dada::3/64', 'fe80::aca5:a6ff:feb3:adcb/64 link'])
        assert.deepEqual(addrs(r, 'lo'), ['127.0.0.1/8', '::1/128'])
        assert.equal(r.interfaces.find(i => i.name === 'eth1')!.mac, 'ae:a5:a6:b3:ad:cb')
        assert.equal(r.interfaces.some(i => i.mine), false)
    })

    it('net-tools ifconfig (no ip): "inet … netmask …", the stub upstream as well', () => {
        const r = parseNetworkReport(fixture('net-full-nettools'))
        assert.equal(r.interfaceSource, 'ifconfig')
        assert.deepEqual(addrs(r, 'eth1'), ['172.29.10.4/24', 'fd00:dada::4/64', 'fe80::88f5:4bff:fe48:5870/64 link'])
        assert.equal(r.interfaces.find(i => i.name === 'eth1')!.rxBytes, 13891577)
        assert.deepEqual(r.dns.upstream, ['192.168.65.7'])
    })

    it('parses ifconfig output on its own (both formats)', () => {
        const busybox = parseIfconfig([
            'eth0      Link encap:Ethernet  HWaddr 7E:1C:58:7F:D0:36  ',
            '          inet addr:172.17.0.3  Bcast:172.17.255.255  Mask:255.255.0.0',
            '          BROADCAST MULTICAST  MTU:1500  Metric:1',
        ])
        assert.deepEqual(busybox.map(i => [i.name, i.mac, i.state, i.mtu, i.addresses[0].prefix]), [['eth0', '7e:1c:58:7f:d0:36', 'DOWN', 1500, 16]])
        const nettools = parseIfconfig([
            'lo: flags=73<UP,LOOPBACK,RUNNING>  mtu 65536',
            '        inet 127.0.0.1  netmask 255.0.0.0',
            '        inet6 ::1  prefixlen 128  scopeid 0x10<host>',
            '        loop  txqueuelen 1000  (Local Loopback)',
        ])
        assert.deepEqual(nettools.map(i => [i.name, i.loopback, i.state, i.addresses.map(a => `${a.address}/${a.prefix} ${a.scope}`)]), [['lo', true, 'UP', ['127.0.0.1/8 host', '::1/128 host']]])
    })

    it('ip route: "via inet6", route types that are not unicast', () => {
        const r = parseIpRoute([
            'default via inet6 fe80::1 dev eth0 proto bird',
            'unreachable 10.9.0.0/16 proto static',
            'blackhole 10.8.0.0/16',
            '10.0.0.0/8 via 192.168.1.254 dev eth0 metric 100 ',
            '\tnexthop via 10.1.1.1 dev eth1 weight 1',
        ], 4)
        assert.deepEqual(r.map(x => [x.dest, x.gateway, x.dev, x.metric]), [['default', 'fe80::1', 'eth0', undefined], ['10.0.0.0/8', '192.168.1.254', 'eth0', 100]])
    })

    it('resolv.conf variants and resolvectl', () => {
        assert.deepEqual(parseResolvConf([
            '# Generated by NetworkManager', 'domain old.example', 'search corp.example lab.example', 'nameserver 10.0.0.2 # primary',
            'nameserver 2001:db8::53', '; comment', 'options rotate timeout:1',
        ]), { nameservers: ['10.0.0.2', '2001:db8::53'], search: ['corp.example', 'lab.example'], options: ['rotate', 'timeout:1'] })
        // stub without a readable /run/systemd/resolve/resolv.conf: the upstream comes from resolvectl
        const out = [NET_MARKER, '@@uid 1000', '@@hostname web', '@@conn ', '@@resolvlink ../run/systemd/resolve/stub-resolv.conf',
            '@@resolv', 'nameserver 127.0.0.53', 'options edns0 trust-ad', 'search corp.example',
            '@@resolvdns', 'Global:', 'Link 2 (ens3): 192.168.1.1 fe80::1%2', 'Link 3 (wg0): 10.8.0.1',
            '@@resolvdomain', 'Global:', 'Link 2 (ens3): corp.example', 'Link 3 (wg0): ~vpn.example', '@@hosts', '@@end', ''].join('\n')
        const r = parseNetworkReport(out)
        assert.deepEqual([r.dns.stub, r.dns.link, r.dns.upstream, r.dns.upstreamSearch, r.dns.upstreamSource, r.dns.search],
            [true, '../run/systemd/resolve/stub-resolv.conf', ['192.168.1.1', 'fe80::1%2', '10.8.0.1'], ['corp.example', '~vpn.example'], 'resolvectl', ['corp.example']])
        assert.deepEqual(parseResolvectl(['Global: 1.1.1.1 8.8.8.8', 'Link 2 (eth0): 1.1.1.1']), ['1.1.1.1', '8.8.8.8'])
        const missing = parseNetworkReport([NET_MARKER, '@@resolv', "head: cannot open '/etc/resolv.conf' for reading: No such file or directory", '@@end'].join('\n'))
        assert.equal(missing.dns.missing, true)
        assert.throws(() => parseNetworkReport('sh: syntax error'), /unexpected output/)
    })

    it('hex addresses of /proc', () => {
        assert.equal(hexToIpv4('010A1DAC'), '172.29.10.1')
        assert.equal(hexToIpv6('fd00dada000000000000000000000002'), 'fd00:dada::2')
        assert.equal(hexToIpv6('00000000000000000000000000000001'), '::1')
        assert.equal(hexToIpv6('fe80000000000000dcc002fffe9a17f3'), 'fe80::dcc0:2ff:fe9a:17f3')
        assert.equal(hexToIpv6('20010db8000100000000000000000000'), '2001:db8:1::')
        assert.equal(hexToIpv6('20010db8000000010000000000000001'), '2001:db8:0:1::1')
    })

    it('the script only reads (no package manager, no writes)', () => {
        assert.ok(!/apt|apk |yum|dnf|zypper|pacman|install|>\s*\/(etc|run|sys|proc)/.test(NET_SCRIPT))
        assert.ok(NET_SCRIPT.includes("echo '@@dari-net 1'"))
    })
})

describe('reachability from the server', () => {
    const target = (s: string) => parseReachTarget(s)!

    it('parses targets and refuses anything a shell could misread', () => {
        assert.deepEqual(parseReachTarget('example.com:443'), { host: 'example.com', port: 443 })
        assert.deepEqual(parseReachTarget(' db.internal 5432 '), { host: 'db.internal', port: 5432 })
        assert.deepEqual(parseReachTarget('[2001:db8::1]:22'), { host: '2001:db8::1', port: 22 })
        assert.deepEqual(parseReachTarget('https://example.com/health'), { host: 'example.com', port: 443, url: 'https://example.com/health' })
        assert.deepEqual(parseReachTarget('http://[fd00:dada::2]:8080/x'), { host: 'fd00:dada::2', port: 8080, url: 'http://[fd00:dada::2]:8080/x' })
        for (const bad of ['example.com', 'host:0', 'host:65536', 'a;b:22', '$(id):22', 'x`id`:1', '-oProxy:22', "it's:22", 'ftp://example.com/', 'a b c', '']) {
            assert.equal(parseReachTarget(bad), undefined, bad)
        }
        assert.equal(formatTarget(target('[2001:db8::1]:22')), '[2001:db8::1]:22')
    })

    it('puts the target into the script as quoted variables', () => {
        const s = reachScript(target('https://example.com/a?b=1&c=2'))
        assert.ok(s.includes("H='example.com'; P='443'; U='https://example.com/a?b=1&c=2'"))
        assert.ok(s.includes(`echo '${REACH_MARKER}'`))
        assert.ok(!/apt|apk |yum|dnf|install/.test(s))
        assert.throws(() => reachScript({ host: 'a;b', port: 1 }), /invalid target/)
    })

    it('Debian: bash /dev/tcp under timeout 3 (open, refused), watchdog without timeout, getent for names', () => {
        const open = parseReach(fixture('deb-open'), target('netinfo-alpine:22'))
        assert.deepEqual([open.status, open.method, open.ms, open.addresses, open.resolver, open.message], ['open', 'bash', 8, ['fd00:dada::3', '172.29.10.3'], 'getent', undefined])
        assert.deepEqual(open.tools, ['bash', 'perl', 'timeout', 'getent'])
        const refused = parseReach(fixture('deb-refused'), target('netinfo-alpine:2399'))
        assert.deepEqual([refused.status, refused.message], ['refused', 'Connection refused'])
        // the watchdog's kill: 143 and "Terminated", which is not shown
        const killed = parseReach(fixture('deb-timeout-watchdog'), target('10.255.255.1:80'))
        assert.deepEqual([killed.status, killed.ms, killed.message], ['timeout', 3003, undefined])
        const unknown = parseReach(fixture('deb-unresolved'), target('nosuch.invalid:80'))
        assert.deepEqual([unknown.status, unknown.method, unknown.addresses], ['unresolved', undefined, []])
    })

    it('Alpine: BusyBox nc -z (silent when refused), times from /proc/uptime', () => {
        const open = parseReach(fixture('alp-open'), target('netinfo-debian:22'))
        assert.deepEqual([open.status, open.method, open.ms, open.addresses], ['open', 'nc', 0, ['172.29.10.2', 'fd00:dada::2']])
        assert.deepEqual([parseReach(fixture('alp-refused'), target('netinfo-debian:2399')).status], ['refused'])
        const slow = parseReach(fixture('alp-timeout'), target('10.255.255.1:80'))
        assert.deepEqual([slow.status, slow.ms, slow.message], ['timeout', 3000, '10.255.255.1 (10.255.255.1:80): Operation timed out'])
        assert.equal(parseReach(fixture('alp-unresolved'), target('nosuch.invalid:80')).status, 'unresolved')
    })

    it('curl for URLs: connected even when the answer is not HTTP, refused, HTTPS 200', () => {
        const ssh = parseReach(fixture('full-http09'), target('http://netinfo-debian:22/'))
        assert.deepEqual([ssh.status, ssh.method, ssh.ms, ssh.httpStatus, ssh.remoteIp, ssh.message], ['open', 'curl', 2, 0, 'fd00:dada::2', 'Received HTTP/0.9 when not allowed'])
        const closed = parseReach(fixture('full-curl-refused'), target('http://netinfo-debian:2399/'))
        assert.deepEqual([closed.status, closed.httpStatus], ['refused', 0])
        const web = parseReach(fixture('full-https'), target('https://example.com/'))
        assert.deepEqual([web.status, web.httpStatus, web.ms, web.remoteIp, web.addresses.length], ['open', 200, 75, '172.66.147.243', 4])
    })

    const attempt = (method: string, rc: number, out: string[], extra: string[] = []): string => [
        REACH_MARKER, '@@tools bash nc perl python3 curl', '@@resolver getent', '@@rrc 0', '@@addrs', '10.0.0.5        STREAM db', ...extra,
        `@@method ${method}`, '@@t0 1794761907478313378 659.75', `@@rc ${rc}`, '@@t1 1794761907480313378 659.75', '@@out', ...out, '@@end', '',
    ].join('\n')

    it('messages of OpenBSD nc, perl, python3 and curl timeouts', () => {
        const t = target('db:5432')
        // OpenBSD nc -z -v (captured on netinfo-full)
        assert.equal(parseReach(attempt('nc', 0, ['Connection to netinfo-debian (fd00:dada::2) 22 port [tcp/*] succeeded!']), t).status, 'open')
        const nc = parseReach(attempt('nc', 1, ['nc: connect to netinfo-debian (fd00:dada::2) port 2399 (tcp) failed: Connection refused']), t)
        assert.deepEqual([nc.status, nc.ms], ['refused', 2])
        assert.equal(parseReach(attempt('nc', 1, ['nc: connect to 10.255.255.1 port 80 (tcp) timed out: Operation now in progress']), t).status, 'timeout')
        assert.equal(parseReach(attempt('nc', 1, ['nc: getaddrinfo for host "nosuch.invalid" port 80: Name or service not known']), t).status, 'unresolved')
        // perl IO::Socket::IP (captured on sshtool-systemd)
        assert.deepEqual(['Connection refused', 'Connection timed out', 'Name or service not known'].map(m => parseReach(attempt('perl', 1, [m]), t).status), ['refused', 'timeout', 'unresolved'])
        // python3 socket.create_connection
        const py = parseReach(attempt('python3', 1, ['Traceback (most recent call last):', '  File "<string>", line 1, in <module>', 'ConnectionRefusedError: [Errno 111] Connection refused']), t)
        assert.deepEqual([py.status, py.message], ['refused', 'Connection refused'])
        assert.equal(parseReach(attempt('python3', 1, ['TimeoutError: timed out']), t).status, 'timeout')
        // curl 28 / 6 (captured on netinfo-full)
        const u = target('http://10.255.255.1/')
        assert.equal(parseReach(attempt('curl', 28, ['curl: (28) Failed to connect to 10.255.255.1 port 80 after 3001 ms: Timeout was reached', 'dari-curl 000  0.000000']), u).status, 'timeout')
        assert.equal(parseReach(attempt('curl', 6, ['curl: (6) Could not resolve host: nosuch.invalid', 'dari-curl 000  0.000000']), u).status, 'unresolved')
        // bash built without /dev/tcp is skipped for the next tool: the last attempt counts
        const next = parseReach(attempt('bash', 1, ['dari: /dev/tcp/db/5432: No such file or directory', '@@unusable'], []).replace('@@end', ['@@method nc', '@@rc 0', '@@out', '@@end'].join('\n')), t)
        assert.deepEqual([next.method, next.status], ['nc', 'open'])
        // nothing to connect with
        const none = parseReach([REACH_MARKER, '@@tools', '@@method none', '@@end'].join('\n'), t)
        assert.deepEqual([none.status, none.tools], ['noTool', []])
    })

    it('nslookup when there is no getent (BusyBox output, the server block is skipped)', () => {
        assert.deepEqual(parseResolved([
            'Server:\t\t127.0.0.11', 'Address:\t127.0.0.11:53', '', 'Non-authoritative answer:', 'Name:\tnetinfo-debian', 'Address: fd00:dada::2', '',
            'Non-authoritative answer:', 'Name:\tnetinfo-debian', 'Address: 172.29.10.2', '',
        ], 'nslookup'), ['fd00:dada::2', '172.29.10.2'])
        assert.deepEqual(parseResolved(['Server:\t\t127.0.0.11', 'Address:\t127.0.0.11:53', '', "** server can't find nosuch.invalid: NXDOMAIN"], 'nslookup'), [])
    })
})
