import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { groupBySource, LOGINS_MARKER, LOGINS_SCRIPT, parseFailedLog, parseLast, parseLoginHistory, parseWho } from '../../src/ssh/loginHistory'

// Output captured over SSH from Docker: sshtool-systemd (Debian 12, systemd 252) and dari-openssh (Alpine, BusyBox 1.36.1)
const NOW = 1794760208
const head = (uid = 1001, tz = '+0000') => ['Linux motd', LOGINS_MARKER, `@@uid ${uid}`, `@@now ${NOW}`, `@@since ${NOW - 604800}`, `@@tz ${tz}`, '@@client 172.17.0.1']
const out = (...lines: string[]) => [...lines, '@@end', ''].join('\n')
const utc = (s: string) => Date.parse(s)
const clock = { now: NOW * 1000, tz: 0 }

const DEBIAN_LAST = [
    '@@last',
    'ops      pts/0        172.17.0.1       Sun Nov 15 16:30:05 2026   still logged in',
    'ops      pts/1        172.17.0.1       Sun Nov 15 16:25:28 2026 - Sun Nov 15 16:27:28 2026  (00:02)',
    'reboot   system boot  0.0.0.0          Sun Nov 15 16:22:33 2026   still running',
    '',
    'wtmp begins Sun Nov 15 16:22:33 2026',
]

describe('login history', () => {
    it('Debian 12 as ops: who, last -F -w -i, failed logins from the journal through sudo -n', () => {
        const r = parseLoginHistory(out(
            ...head(), '@@who', 'ops      pts/0        Nov 15 16:30 (172.17.0.1)', ...DEBIAN_LAST,
            '@@source journal', '@@via sudo', '@@failed',
            '2026-11-15T16:24:08+0000 cdfff2d85c52 sshd[530]: Failed password for ops from 172.17.0.1 port 49598 ssh2',
            '2026-11-15T16:24:09+0000 cdfff2d85c52 sshd[530]: Disconnected from authenticating user ops 172.17.0.1 port 49598 [preauth]',
            '2026-11-15T16:24:11+0000 cdfff2d85c52 sshd[560]: Invalid user admin from 172.17.0.1 port 49622',
            '2026-11-15T16:24:14+0000 cdfff2d85c52 sshd[560]: Failed password for invalid user admin from 172.17.0.1 port 49622 ssh2',
            '2026-11-15T16:24:15+0000 cdfff2d85c52 sshd[560]: Disconnected from invalid user admin 172.17.0.1 port 49622 [preauth]',
            '2026-11-15T16:24:20+0000 cdfff2d85c52 sshd[596]: Failed password for root from 172.17.0.1 port 48412 ssh2',
            '2026-11-15T16:24:21+0000 cdfff2d85c52 sshd[596]: Disconnected from authenticating user root 172.17.0.1 port 48412 [preauth]',
            '2026-11-15T16:24:21+0000 cdfff2d85c52 sshd[616]: Invalid user oracle from 172.17.0.1 port 48418',
            '2026-11-15T16:24:24+0000 cdfff2d85c52 sshd[616]: Failed password for invalid user oracle from 172.17.0.1 port 48418 ssh2',
            '2026-11-15T16:24:25+0000 cdfff2d85c52 sshd[616]: Disconnected from invalid user oracle 172.17.0.1 port 48418 [preauth]',
            '2026-11-15T16:26:35+0000 cdfff2d85c52 sshd[1632]: Invalid user admin from 172.17.0.1 port 57916',
            '2026-11-15T16:26:37+0000 cdfff2d85c52 sshd[1632]: Failed password for invalid user admin from 172.17.0.1 port 57916 ssh2',
        ))
        assert.equal(r.uid, 1001)
        assert.deepEqual(r.sessions.map(s => [s.user, s.tty, s.from, s.since, s.mine]), [['ops', 'pts/0', '172.17.0.1', utc('2026-11-15T16:30:00Z'), true]])
        assert.deepEqual(r.recent.map(x => [x.user, x.tty, x.from, x.start, x.end, x.status, x.duration, x.system]), [
            ['ops', 'pts/0', '172.17.0.1', utc('2026-11-15T16:30:05Z'), undefined, 'still logged in', undefined, false],
            ['ops', 'pts/1', '172.17.0.1', utc('2026-11-15T16:25:28Z'), utc('2026-11-15T16:27:28Z'), undefined, '00:02', false],
            ['reboot', 'system boot', undefined, utc('2026-11-15T16:22:33Z'), undefined, 'still running', undefined, true],
        ])
        assert.equal(r.noRecords, false)
        assert.equal(r.failed.source, 'journal')
        assert.equal(r.failed.viaSudo, true)
        assert.equal(r.failed.attempts, 5)
        assert.deepEqual(r.failed.sources, [{
            ip: '172.17.0.1', attempts: 5, last: utc('2026-11-15T16:26:37Z'),
            users: [{ name: 'admin', count: 2 }, { name: 'ops', count: 1 }, { name: 'oracle', count: 1 }, { name: 'root', count: 1 }],
        }])
        assert.deepEqual(r.failed.denied, [])
    })

    it('Debian 12 as subroot (sudo wants a password): failed logins are not readable, the rest is', () => {
        const r = parseLoginHistory(out(
            ...head(1000), '@@who', ...DEBIAN_LAST,
            '@@denied journal', '@@sudoerr sudo: a password is required',
            '@@denied /var/log/auth.log', '@@sudoerr sudo: a password is required',
            '@@denied /var/log/btmp', '@@sudoerr sudo: a password is required',
        ))
        assert.equal(r.recent.length, 3)
        assert.deepEqual(r.sessions, [])
        assert.equal(r.failed.source, undefined)
        assert.deepEqual(r.failed.denied, ['journal', '/var/log/auth.log', '/var/log/btmp'])
        assert.equal(r.failed.sudoError, 'sudo: a password is required')
        assert.equal(r.failed.attempts, 0)
    })

    it('Debian 12 /var/log/auth.log (rsyslog RFC 3339 times), older than 7 days left out', () => {
        const r = parseLoginHistory(out(
            ...head(0), '@@who', '@@last', '@@source /var/log/auth.log', '@@failed',
            '2026-11-01T10:00:00.000001+00:00 cdfff2d85c52 sshd[100]: Failed password for root from 203.0.113.9 port 4000 ssh2',
            '2026-11-15T16:26:32.894031+00:00 cdfff2d85c52 sshd[1601]: Failed password for ops from 172.17.0.1 port 50060 ssh2',
            '2026-11-15T16:26:32.982739+00:00 cdfff2d85c52 sshd[1601]: Disconnected from authenticating user ops 172.17.0.1 port 50060 [preauth]',
            '2026-11-15T16:26:35.675215+00:00 cdfff2d85c52 sshd[1632]: Invalid user admin from 172.17.0.1 port 57916',
            '2026-11-15T16:26:37.917110+00:00 cdfff2d85c52 sshd[1632]: Failed password for invalid user admin from 172.17.0.1 port 57916 ssh2',
        ))
        assert.equal(r.failed.source, '/var/log/auth.log')
        assert.equal(r.failed.viaSudo, false)
        assert.deepEqual(r.failed.sources.map(s => [s.ip, s.attempts, s.last]), [['172.17.0.1', 2, utc('2026-11-15T16:26:37.917Z')]])
        assert.equal(r.noRecords, true)
    })

    it('Alpine: BusyBox syslog /var/log/messages, no wtmp', () => {
        const r = parseLoginHistory(out(
            ...head(1000), '@@who', '@@last', "last: can't open '/var/log/wtmp': No such file or directory",
            '@@source /var/log/messages', '@@failed',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[9]: Invalid user ops from 172.17.0.1 port 52114',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[9]: Failed password for invalid user ops from 172.17.0.1 port 52114 ssh2',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[9]: Disconnected from invalid user ops 172.17.0.1 port 52114 [preauth]',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[17]: Failed password for root from 172.17.0.1 port 52146 ssh2',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[17]: Disconnected from authenticating user root 172.17.0.1 port 52146 [preauth]',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[19]: Invalid user oracle from 172.17.0.1 port 52156',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[19]: Failed password for invalid user oracle from 172.17.0.1 port 52156 ssh2',
            'Nov 15 16:26:14 3be502fab55b auth.info sshd[19]: Disconnected from invalid user oracle 172.17.0.1 port 52156 [preauth]',
        ))
        assert.deepEqual([r.noRecords, r.recent.length, r.sessions.length], [true, 0, 0])
        assert.equal(r.failed.source, '/var/log/messages')
        assert.deepEqual(r.failed.sources.map(s => [s.ip, s.attempts, s.last, s.users.map(u => u.name)]), [
            ['172.17.0.1', 3, utc('2026-11-15T16:26:14Z'), ['ops', 'oracle', 'root']],
        ])
    })

    it('BusyBox last with an empty wtmp: only the header', () => {
        assert.deepEqual(parseLast(['USER       TTY            HOST               LOGIN        TIME'], clock), [])
        // a record in BusyBox's format: "%-10s %-14s %-18s %-12.12s"
        const [rec] = parseLast(['subroot    pts/0          172.17.0.1         Nov 15 16:25'], clock)
        assert.deepEqual([rec.user, rec.tty, rec.from, rec.start], ['subroot', 'pts/0', '172.17.0.1', utc('2026-11-15T16:25:00Z')])
        const [local] = parseLast(['root       tty1                              Nov 15 16:25'], clock)
        assert.deepEqual([local.user, local.tty, local.from], ['root', 'tty1', undefined])
    })

    it('lastb (btmp through sudo -n): one line per attempt', () => {
        const r = parseLoginHistory(out(
            ...head(1001, '+0900'), '@@who', '@@last', '@@source btmp', '@@via sudo', '@@failed',
            'oracle   ssh:notty    172.17.0.1       Mon Nov 16 01:24:24 2026 - Mon Nov 16 01:24:24 2026  (00:00)',
            'root     ssh:notty    172.17.0.1       Mon Nov 16 01:24:20 2026 - Mon Nov 16 01:24:20 2026  (00:00)',
            'admin    ssh:notty    172.17.0.1       Mon Nov 16 01:24:17 2026 - Mon Nov 16 01:24:17 2026  (00:00)',
            'admin    ssh:notty    198.51.100.7     Sun Nov  1 01:24:17 2026 - Sun Nov  1 01:24:17 2026  (00:00)',
            '',
            'btmp begins Mon Nov 16 01:24:08 2026',
        ))
        assert.equal(r.failed.attempts, 3)
        assert.deepEqual(r.failed.sources.map(s => [s.ip, s.attempts, s.last]), [['172.17.0.1', 3, utc('2026-11-15T16:24:24Z')]])
    })

    it('RHEL /var/log/secure: no year in times, repeated messages, connections closed before a password', () => {
        // Jan 2: "Dec 31" is last year
        const jan = { now: utc('2027-01-02T00:00:00Z'), tz: 0 }
        const attempts = parseFailedLog([
            'Dec 31 23:00:00 web sshd[2001]: Failed password for root from 203.0.113.5 port 5000 ssh2',
            'Dec 31 23:00:03 web sshd[2001]: message repeated 2 times: [ Failed password for root from 203.0.113.5 port 5000 ssh2]',
            'Dec 31 23:00:05 web sshd[2001]: error: maximum authentication attempts exceeded for root from 203.0.113.5 port 5000 ssh2 [preauth]',
            'Jan  1 01:00:00 web sshd[2002]: Connection closed by authenticating user root 203.0.113.5 port 5002 [preauth]',
            'Jan  1 02:00:00 web sshd[2003]: Invalid user  from 198.51.100.1 port 6000',
            'Jan  1 02:00:00 web sshd[2003]: Connection closed by invalid user  198.51.100.1 port 6000 [preauth]',
            'Jan  1 03:00:00 web sshd[2004]: Failed none for invalid user git from 198.51.100.1 port 6001 ssh2',
            'Jan  1 03:00:00 web sshd[2004]: Failed publickey for git from 2001:db8::1 port 6002 ssh2: RSA SHA256:abc',
            'Jan  1 04:00:00 web sshd[2005]: Accepted publickey for deploy from 192.0.2.10 port 6003 ssh2: ED25519 SHA256:xyz',
        ], jan, jan.now - 7 * 86400000)
        assert.deepEqual(groupBySource(attempts).map(s => [s.ip, s.attempts, s.last, s.users]), [
            ['203.0.113.5', 4, utc('2027-01-01T01:00:00Z'), [{ name: 'root', count: 4 }]],
            ['2001:db8::1', 1, utc('2027-01-01T03:00:00Z'), [{ name: 'git', count: 1 }]],
            ['198.51.100.1', 1, utc('2027-01-01T02:00:00Z'), [{ name: '', count: 1 }]],
        ])
    })

    it('who: ISO times, a console without host, BusyBox columns, the server time zone', () => {
        const kst = { now: NOW * 1000, tz: 540 }
        const s = parseWho([
            'ops      pts/0        2026-11-16 01:30 (172.17.0.1)',
            'root     tty1         2026-11-16 01:00',
            'dev      pts/2        2026-11-16 01:31 (tmux(1234).%0)',
            'USER       TTY      IDLE      TIME            HOST',
            'subroot    pts/1    00:01     Nov 16 01:25:47 10.0.0.5',
        ], kst, '10.0.0.5')
        assert.deepEqual(s.map(x => [x.user, x.tty, x.from, x.since, x.mine]), [
            ['ops', 'pts/0', '172.17.0.1', utc('2026-11-15T16:30:00Z'), false],
            ['root', 'tty1', undefined, utc('2026-11-15T16:00:00Z'), false],
            ['dev', 'pts/2', 'tmux(1234).%0', utc('2026-11-15T16:31:00Z'), false],
            ['subroot', 'pts/1', '10.0.0.5', utc('2026-11-15T16:25:47Z'), true],
        ])
    })

    it('rejects output without the marker; the script only reads', () => {
        assert.throws(() => parseLoginHistory('sh: not found\n'))
        assert.match(LOGINS_SCRIPT, /sudo -n journalctl/)
        assert.doesNotMatch(LOGINS_SCRIPT, /\b(rm|mv|cp|tee|apt-get|apk|dnf|yum|install)\b/)
    })
})
