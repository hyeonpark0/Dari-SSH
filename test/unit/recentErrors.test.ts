import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { ERRORS_MARKER, errorsScript, groupErrors, parseDmesg, parseJournalJson, parseRecentErrors, parseSyslog } from '../../src/ssh/recentErrors'

// Output captured over SSH from Docker (npm run test:errors with ERRLOG_DUMP): sshtool-systemd (Debian 12,
// systemd 252) as ops (sudo -n journalctl) and subroot (sudo wants a password), dari-openssh (Alpine,
// BusyBox 1.36.1 syslogd) as subroot. Kernel lines trimmed to a few.
const DEBIAN_OPS = [
    '@@dari-errors 1',
    '@@uid 1001',
    '@@now 1794761688',
    '@@since 1794675288',
    '@@tz +0000',
    '@@hours 24',
    '@@limit 5000',
    '@@source journal',
    '@@via sudo',
    '@@json',
    '{"SYSLOG_IDENTIFIER":"kernel","MESSAGE":"PCI: Fatal: No config space access function found","__MONOTONIC_TIMESTAMP":"438735685","__REALTIME_TIMESTAMP":"1794761686456283","__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=e5;b=bc9d158be69a491ab674cfde0488305e;m=1a269345;t=6605384c717db;x=fbf4c0d366b6d9b6","PRIORITY":"3","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","_TRANSPORT":"kernel"}',
    '{"__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=1c4;b=bc9d158be69a491ab674cfde0488305e;m=1a26bbb9;t=6605384c7404f;x=f24dbb90cc8f5009","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","__REALTIME_TIMESTAMP":"1794761686466639","_TRANSPORT":"kernel","__MONOTONIC_TIMESTAMP":"438746041","PRIORITY":"3","MESSAGE":"WSL (1 - init(docker-desktop)) ERROR: ConfigApplyWindowsLibPath:2200: open /etc/ld.so.conf.d/ld.wsl.conf failed 2"}',
    '{"PRIORITY":"3","_SYSTEMD_UNIT":"ssh.service","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=364;b=bc9d158be69a491ab674cfde0488305e;m=1a2c9f1b;t=6605384cd23b1;x=5cdfb92f5219b6b6","__REALTIME_TIMESTAMP":"1794761686852529","_TRANSPORT":"syslog","MESSAGE":"pam_env(sshd:session): Unable to open env file: /etc/default/locale: No such file or directory","_COMM":"sshd","_PID":"62","__MONOTONIC_TIMESTAMP":"439131931","SYSLOG_IDENTIFIER":"sshd"}',
    '{"__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=36c;b=bc9d158be69a491ab674cfde0488305e;m=1a2df8a4;t=6605384ce7d3a;x=6a4d08ab2fc18b30","_SYSTEMD_UNIT":"ssh.service","__REALTIME_TIMESTAMP":"1794761686940986","_TRANSPORT":"syslog","SYSLOG_IDENTIFIER":"sshd","MESSAGE":"pam_env(sshd:session): Unable to open env file: /etc/default/locale: No such file or directory","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","PRIORITY":"3","_PID":"69","__MONOTONIC_TIMESTAMP":"439220388","_COMM":"sshd"}',
    '{"_TRANSPORT":"syslog","PRIORITY":"3","__MONOTONIC_TIMESTAMP":"439228832","SYSLOG_IDENTIFIER":"errlog-app","_PID":"78","_COMM":"logger","MESSAGE":"disk check failed: /dev/sdz missing","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","__REALTIME_TIMESTAMP":"1794761686949429","__CURSOR":"s=c95f55df1d1e4bc7b421cd52a450d450;i=36d;b=bc9d158be69a491ab674cfde0488305e;m=1a2e19a0;t=6605384ce9e35;x=bf723efe1b9d94e6"}',
    '{"_PID":"79","__MONOTONIC_TIMESTAMP":"439230001","_TRANSPORT":"syslog","__CURSOR":"s=c95f55df1d1e4bc7b421cd52a450d450;i=36e;b=bc9d158be69a491ab674cfde0488305e;m=1a2e1e31;t=6605384cea2c7;x=327c69d7f9795dae","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","SYSLOG_IDENTIFIER":"errlog-app","_COMM":"logger","__REALTIME_TIMESTAMP":"1794761686950599","PRIORITY":"3","MESSAGE":"disk check failed again"}',
    '{"PRIORITY":"2","__REALTIME_TIMESTAMP":"1794761686951882","SYSLOG_IDENTIFIER":"backupd","_PID":"80","_COMM":"logger","__CURSOR":"s=c95f55df1d1e4bc7b421cd52a450d450;i=36f;b=bc9d158be69a491ab674cfde0488305e;m=1a2e2334;t=6605384cea7ca;x=8ccc623e22e7b5a","_TRANSPORT":"syslog","MESSAGE":"backup aborted: no space left on device","_SYSTEMD_UNIT":"ssh.service","__MONOTONIC_TIMESTAMP":"439231284","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e"}',
    '{"MESSAGE":"cannot open /etc/demo.conf: No such file or directory","_COMM":"sh","SYSLOG_IDENTIFIER":"sh","_PID":"87","PRIORITY":"3","__MONOTONIC_TIMESTAMP":"439370496","__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=375;b=bc9d158be69a491ab674cfde0488305e;m=1a304300;t=6605384d0c796;x=2b591a060354173","_SYSTEMD_UNIT":"errlog-demo.service","_TRANSPORT":"stdout","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","__REALTIME_TIMESTAMP":"1794761687091094"}',
    '{"_TRANSPORT":"stdout","PRIORITY":"3","__REALTIME_TIMESTAMP":"1794761687091094","_SYSTEMD_UNIT":"errlog-demo.service","SYSLOG_IDENTIFIER":"sh","_COMM":"sh","__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=376;b=bc9d158be69a491ab674cfde0488305e;m=1a304300;t=6605384d0c796;x=2b591a060354173","__MONOTONIC_TIMESTAMP":"439370496","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","MESSAGE":"cannot open /etc/demo.conf: No such file or directory","_PID":"87"}',
    '{"__REALTIME_TIMESTAMP":"1794761687091094","_SYSTEMD_UNIT":"errlog-demo.service","__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=377;b=bc9d158be69a491ab674cfde0488305e;m=1a304300;t=6605384d0c796;x=a5df379ac496d904","SYSLOG_IDENTIFIER":"sh","PRIORITY":"2","_TRANSPORT":"stdout","__MONOTONIC_TIMESTAMP":"439370496","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","_COMM":"sh","_PID":"87","MESSAGE":"giving up"}',
    '{"_PID":"96","MESSAGE":"pam_env(sshd:session): Unable to open env file: /etc/default/locale: No such file or directory","__CURSOR":"s=a44771b9827c495faeed8856795d14dd;i=386;b=bc9d158be69a491ab674cfde0488305e;m=1a49de52;t=6605384ea62e8;x=fa01c74eb8081d9c","SYSLOG_IDENTIFIER":"sshd","_BOOT_ID":"bc9d158be69a491ab674cfde0488305e","__MONOTONIC_TIMESTAMP":"441048658","_TRANSPORT":"syslog","PRIORITY":"3","_COMM":"sshd","__REALTIME_TIMESTAMP":"1794761688769256","_SYSTEMD_UNIT":"ssh.service"}',
    '@@end',
]
const DEBIAN_SUBROOT = [
    '@@dari-errors 1',
    '@@uid 1000',
    '@@now 1794761688',
    '@@since 1794675288',
    '@@tz +0000',
    '@@hours 24',
    '@@limit 5000',
    '@@denied journal',
    '@@sudoerr sudo: a password is required',
    '@@kernel dmesg',
    '@@uptime 441.27',
    '@@dmesg',
    '<3>[    0.141647] PCI: Fatal: No config space access function found',
    '<3>[    1.294491] WSL (1 - init(docker-desktop)) ERROR: ConfigApplyWindowsLibPath:2200: open /etc/ld.so.conf.d/ld.wsl.conf failed 2',
    '<3>[    1.481215] misc dxg: dxgk: dxgkio_is_feature_enabled: Ioctl failed: -22',
    '@@end',
]
const ALPINE = [
    '@@dari-errors 1',
    '@@uid 1000',
    '@@now 1794761689',
    '@@since 1794675289',
    '@@tz +0000',
    '@@hours 24',
    '@@limit 5000',
    '@@source /var/log/messages',
    '@@format severity',
    '@@lines',
    'Nov 15 16:54:46 2b7e82e93db9 user.err errlog-app: disk check failed: /dev/sdz missing',
    'Nov 15 16:54:46 2b7e82e93db9 user.err errlog-app: disk check failed again',
    'Nov 15 16:54:46 2b7e82e93db9 daemon.crit backupd: backup aborted: no space left on device',
    'Nov 15 16:54:46 2b7e82e93db9 local0.err subroot: no tag here',
    '@@denied dmesg',
    '@@kerr dmesg: klogctl: Operation not permitted',
    '@@ksudoerr sudo: a password is required',
    '@@end',
]

const out = (lines: string[]) => ['Linux motd', ...lines, ''].join('\n')
const summary = (r: ReturnType<typeof parseRecentErrors>) => r.groups.map(g => [g.source, g.count, g.unit, g.priority])

describe('recent errors', () => {
    it('Debian 12 as ops: the journal through sudo -n, by unit for stdout, by program for syslog', () => {
        const r = parseRecentErrors(out(DEBIAN_OPS))
        assert.deepEqual([r.source, r.viaSudo, r.format, r.kernel.source, r.hours, r.total, r.truncated], ['journal', true, 'severity', 'journal', 24, 11, false])
        assert.equal(r.now - r.since, 86400000)
        assert.deepEqual(r.denied, [])
        assert.deepEqual(summary(r), [
            ['sshd', 3, 'ssh.service', 3],
            ['errlog-demo.service', 3, 'errlog-demo.service', 2],
            ['errlog-app', 2, undefined, 3],
            ['kernel', 2, undefined, 3],
            ['backupd', 1, 'ssh.service', 2],
        ])
        const demo = r.groups[1]
        assert.equal(demo.message, 'giving up')
        assert.equal(demo.last, Math.floor(1794761687091094 / 1000))
        assert.equal(demo.lines[0], '2026-11-15T16:54:47+0000 sh[87]: cannot open /etc/demo.conf: No such file or directory')
        assert.equal(r.groups[3].kernel, true)
        assert.match(r.groups[3].lines[0], /^2026-11-15T16:54:46\+0000 kernel: PCI: Fatal: No config space access function found$/)
    })

    it('Debian 12 as subroot: the system journal is not readable, kernel errors from dmesg', () => {
        const r = parseRecentErrors(out(DEBIAN_SUBROOT))
        assert.deepEqual([r.source, r.viaSudo, r.denied, r.sudoError], [undefined, false, ['journal'], 'sudo: a password is required'])
        assert.deepEqual([r.kernel.source, r.kernel.viaSudo, r.kernel.error], ['dmesg', false, undefined])
        assert.deepEqual(summary(r), [['kernel', 3, undefined, 3]])
        const boot = 1794761688000 - 441270
        assert.equal(r.groups[0].last, boot + 1481)
        assert.equal(r.groups[0].message, 'misc dxg: dxgk: dxgkio_is_feature_enabled: Ioctl failed: -22')
    })

    it('Alpine: BusyBox syslogd /var/log/messages by severity, dmesg not permitted', () => {
        const r = parseRecentErrors(out(ALPINE))
        assert.deepEqual([r.source, r.viaSudo, r.format, r.total], ['/var/log/messages', false, 'severity', 4])
        assert.deepEqual(summary(r), [['errlog-app', 2, undefined, 3], ['backupd', 1, undefined, 2], ['subroot', 1, undefined, 3]])
        assert.equal(r.groups[0].message, 'disk check failed again')
        assert.equal(r.groups[0].last, Date.parse('2026-11-15T16:54:46Z'))
        assert.deepEqual(r.groups[0].lines, ['Nov 15 16:54:46 2b7e82e93db9 user.err errlog-app: disk check failed: /dev/sdz missing', 'Nov 15 16:54:46 2b7e82e93db9 user.err errlog-app: disk check failed again'])
        assert.deepEqual([r.kernel.source, r.kernel.error, r.kernel.sudoError], [undefined, 'dmesg: klogctl: Operation not permitted', 'sudo: a password is required'])
        assert.deepEqual(r.denied, [])
    })

    it('rsyslog without a severity: matched by words, lines before the range dropped', () => {
        const head = [ERRORS_MARKER, '@@uid 0', '@@now 1794761688', '@@since 1794758088', '@@tz +0900', '@@hours 1', '@@limit 5000']
        const r = parseRecentErrors(out([
            ...head, '@@source /var/log/syslog', '@@format keyword', '@@lines',
            'Nov 16 00:10:00 web nginx[812]: 2026/11/16 00:10:00 [error] 812#812: *1 open() "/srv/x" failed',
            '2026-11-16T01:30:00.123456+09:00 web nginx[812]: [error] upstream timed out',
            '2026-11-16T01:31:00.000000+09:00 web kernel: [ 1234.5] EXT4-fs error (device sda1): bad block',
            'Nov 16 01:32:00 web CRON[901]: (root) error: PAM failure',
            '@@kernel dmesg', '@@uptime 100', '@@dmesg', '<3>[   99.0] I/O error, dev sda, sector 42',
            '@@end',
        ]))
        assert.deepEqual([r.source, r.format, r.hours, r.total], ['/var/log/syslog', 'keyword', 1, 4])
        assert.deepEqual(summary(r), [['kernel', 2, undefined, 3], ['CRON', 1, undefined, undefined], ['nginx', 1, undefined, undefined]])
        // the syslog kernel line and the dmesg one are both "kernel"
        assert.equal(r.groups[0].kernel, true)
        assert.equal(r.groups[2].last, Date.parse('2026-11-15T16:30:00.123Z'))
        // a line without "program:" still counts
        const odd = parseSyslog(['Nov 15 16:00:00 web some text without a tag', '', 'Nov 15 16:01:00 web postfix/smtpd[77]: fatal: no cert'], { now: 1794761688000, tz: 0 })
        assert.deepEqual(odd.map(e => [e.source, e.message, e.time]), [['unknown', 'web some text without a tag', Date.parse('2026-11-15T16:00:00Z')], ['postfix/smtpd', 'fatal: no cert', Date.parse('2026-11-15T16:01:00Z')]])
    })

    it('journal fields: PID 1 about a unit, login sessions, bytes, several lines, bad JSON', () => {
        const e = parseJournalJson([
            '{"__REALTIME_TIMESTAMP":"1794761000000000","_SYSTEMD_UNIT":"init.scope","UNIT":"nginx.service","SYSLOG_IDENTIFIER":"systemd","_PID":"1","PRIORITY":"3","MESSAGE":"Failed to start nginx.service."}',
            '{"__REALTIME_TIMESTAMP":"1794761001000000","_SYSTEMD_UNIT":"session-4.scope","SYSLOG_IDENTIFIER":"sudo","PRIORITY":"3","MESSAGE":"pam_unix(sudo:auth): conversation failed"}',
            '{"__REALTIME_TIMESTAMP":"1794761002000000","_SYSTEMD_UNIT":"user@1000.service","_COMM":"app","PRIORITY":"2","MESSAGE":[104,105,255]}',
            '{"__REALTIME_TIMESTAMP":"1794761003000000","_SYSTEMD_UNIT":"web.service","_TRANSPORT":"stdout","PRIORITY":"3","MESSAGE":"Traceback:\\n  line 1\\n"}',
            '{"__REALTIME_TIMESTAMP":"1794761004000000","_SYSTEMD_UNIT":"cron.service","_TRANSPORT":"syslog","PRIORITY":"0","MESSAGE":["a","b"]}',
            '{not json',
            '-- No entries --',
        ], 540)
        assert.deepEqual(e.map(x => [x.source, x.unit, x.priority, x.message]), [
            ['nginx.service', 'nginx.service', 3, 'Failed to start nginx.service.'],
            ['sudo', undefined, 3, 'pam_unix(sudo:auth): conversation failed'],
            ['app', undefined, 2, 'hi�'],
            ['web.service', 'web.service', 3, 'Traceback:\n  line 1'],
            ['cron.service', 'cron.service', 0, 'a'],
        ])
        assert.equal(e[0].line, '2026-11-16T01:43:20+0900 systemd[1]: Failed to start nginx.service.')
        assert.equal(e[3].line, '2026-11-16T01:43:23+0900 web.service: Traceback:\n      line 1')
    })

    it('dmesg: only emerg..err of any facility, without a time when there is no timestamp', () => {
        const e = parseDmesg(['<4>[ 1.0] a warning', '<11>[ 2.5] myapp: user error', '<2>panic soon', '<6>[ 3.0] info', 'garbage'], 1000000, 0)
        assert.deepEqual(e.map(x => [x.priority, x.time, x.message]), [[3, 1002500, 'myapp: user error'], [2, undefined, 'panic soon']])
        assert.equal(parseDmesg(['<3>[ 1.0] x'], undefined, 0)[0].time, undefined)
    })

    it('groups: most messages first, the newest message, one unit only when they agree', () => {
        const g = groupErrors([
            { source: 'a', kernel: false, message: 'old', line: '1', time: 10, unit: 'a.service' },
            { source: 'b', kernel: false, message: 'b', line: '2', time: 50 },
            { source: 'a', kernel: false, message: 'new', line: '3', time: 30, unit: 'x.service' },
            { source: 'a', kernel: false, message: 'mid', line: '4', time: 20, priority: 1 },
        ])
        assert.deepEqual(g.map(x => [x.source, x.count, x.message, x.last, x.unit, x.priority, x.lines]), [
            ['a', 3, 'new', 30, undefined, 1, ['1', '4', '3']],
            ['b', 1, 'b', 50, undefined, undefined, ['2']],
        ])
    })

    it('the limit: only the newest messages were read', () => {
        const json = Array.from({ length: 3 }, (_, i) => `{"__REALTIME_TIMESTAMP":"${1794761000000000 + i}","SYSLOG_IDENTIFIER":"x","PRIORITY":"3","MESSAGE":"m${i}"}`)
        const r = parseRecentErrors(out([ERRORS_MARKER, '@@now 1794761688', '@@since 1794675288', '@@hours 24', '@@limit 3', '@@source journal', '@@json', ...json, '@@end']))
        assert.deepEqual([r.total, r.truncated, r.limit], [3, true, 3])
        // a log file reaching back before the range was not cut
        const lines = ['Nov 10 00:00:00 h user.err x: old', 'Nov 15 16:00:00 h user.err x: a', 'Nov 15 16:01:00 h user.err x: b']
        const f = parseRecentErrors(out([ERRORS_MARKER, '@@now 1794761688', '@@since 1794675288', '@@tz +0000', '@@limit 3', '@@source /var/log/messages', '@@format severity', '@@lines', ...lines, '@@end']))
        assert.deepEqual([f.total, f.truncated], [2, false])
    })

    it('the script: read-only, sudo only with -n, the range in seconds', () => {
        const s = errorsScript(168)
        assert.ok(s.includes('S=$((N - 604800))'))
        assert.ok(s.includes("echo '@@hours 168'"))
        assert.ok(s.includes('-p err --since "@$S"'))
        assert.ok(errorsScript(1).includes('S=$((N - 3600))'))
        // every sudo call is non-interactive (the others only test whether sudo is there)
        assert.deepEqual(s.match(/sudo -?\w+/g)?.filter(m => m !== 'sudo -n') ?? [], [])
        assert.ok(!/\b(apt|apk|yum|dnf|install|rm|tee) /.test(s))
    })

    it('rejects other output', () => {
        assert.throws(() => parseRecentErrors('sh: not found\n'))
    })
})
