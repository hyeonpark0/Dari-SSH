import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { decodeIPv4, decodeIPv6, forwardTarget, ListeningPort, parsePorts, PORTS_MARKER, PORTS_SCRIPT } from '../../src/ssh/listeningPorts'

const TCP_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode                                                     '
const TCP6_HEADER = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'
const ANY6 = '00000000000000000000000000000000'

// Real output of PORTS_SCRIPT, Debian 12 as the non-root account "ops": its own listener on
// 127.0.0.1:3000 shows the program, root's sshd only its owner
const DEBIAN_OPS = [
    'Last login: banner noise', PORTS_MARKER, '@@uid 1001',
    '@@tcp', TCP_HEADER,
    '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 15467 1 0000000033975752 100 0 0 10 0                     ',
    '   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9408 1 000000008ce128e0 100 0 0 10 0                      ',
    '   2: 0100007F:A1B2 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000  1001        0 15999 1 0000000033975752 20 4 30 10 -1                    ',
    '@@tcp6', TCP6_HEADER,
    `   0: ${ANY6}:0016 ${ANY6}:0000 0A 00000000:00000000 00:00000000 00000000     0        0 9410 1 0000000011891704 100 0 0 10 0`,
    '@@sockets', '12 15467',
    '@@procs', '12 perl perl /w/listen.pl ',
    '@@users', '0 root', '1 daemon', '1001 ops',
    '@@end', '',
].join('\n')

describe('listening ports', () => {
    it('reads /proc/net/tcp and tcp6 (Debian 12, not root): listeners only, one entry per port', () => {
        const { uid, ports } = parsePorts(DEBIAN_OPS)
        assert.equal(uid, 1001)
        assert.deepEqual(ports, [
            { port: 22, addresses: ['0.0.0.0', '::'], user: 'root' },
            { port: 3000, addresses: ['127.0.0.1'], user: 'ops', pid: 12, program: 'perl', command: 'perl /w/listen.pl' },
        ])
    })

    it('BusyBox as root (Alpine): every program is known', () => {
        const out = [
            PORTS_MARKER, '@@uid 0', '@@tcp', TCP_HEADER,
            '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12609 1 00000000b0efd4e9 100 0 0 10 0',
            '   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2466 1 000000006583f386 100 0 0 10 0',
            '@@tcp6', TCP6_HEADER,
            `   0: ${ANY6}:0016 ${ANY6}:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2467 1 000000003d859b2c 100 0 0 10 0`,
            '@@sockets', '7 12609', '8 2466', '8 2467',
            '@@procs', '7 nc nc -lk -p 8080 -s 127.0.0.1 ', '8 sshd sshd: /usr/sbin/sshd -D -e [listener] 0 of 10-100 startups ',
            '@@users', '0 root', '@@end',
        ].join('\n')
        assert.deepEqual(parsePorts(out).ports.map(p => [p.port, p.program, p.pid, p.addresses.join(',')]), [
            [22, 'sshd', 8, '0.0.0.0,::'],
            [8080, 'nc', 7, '127.0.0.1'],
        ])
    })

    it('decodes kernel addresses (32-bit words in host byte order)', () => {
        assert.equal(decodeIPv4('0100007F'), '127.0.0.1')
        assert.equal(decodeIPv4('0500000A'), '10.0.0.5')
        assert.equal(decodeIPv6(ANY6), '::')
        assert.equal(decodeIPv6('00000000000000000000000001000000'), '::1')
        assert.equal(decodeIPv6('B80D0120000000000000000001000000'), '2001:db8::1')
        assert.equal(decodeIPv6('000080FE00000000FFA8F20201E6FF3A'), 'fe80::2f2:a8ff:3aff:e601')
        assert.equal(decodeIPv6('0000000000000000FFFF00000100007F'), '127.0.0.1', 'IPv4-mapped shown as IPv4')
    })

    it('forwards to an address the listener accepts', () => {
        const at = (...addresses: string[]): string => forwardTarget({ port: 1, addresses, user: 'x' } as ListeningPort)
        assert.equal(at('0.0.0.0', '::'), '127.0.0.1')
        assert.equal(at('127.0.0.53'), '127.0.0.53')
        assert.equal(at('::1'), '::1')
        assert.equal(at('::'), 'localhost')
        assert.equal(at('10.0.0.5'), '10.0.0.5')
    })

    it('rejects output without the marker; the script needs only sh, cat, awk, ls, tr, cut', () => {
        assert.throws(() => parsePorts('sh: syntax error'), /unexpected output/)
        assert.ok(!/\b(ss|netstat|lsof)\b/.test(PORTS_SCRIPT))
    })
})
