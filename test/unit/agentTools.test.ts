import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { AgentHost } from '../../src/agent/contract'
import {
    AGENT_STATUS_SCRIPT, ArgumentError, boolArg, decodeHead, findHost, formatCommandOutput, formatEntries, formatHosts,
    formatServerStatus, intArg, isBinary, isJournalUnit, needsTerminal, oneLine, parseFailedUnits, remotePathArg, stringArg,
    tailCommand, tailTargetArg, unifiedDiff,
} from '../../src/agent/tools'
import { STATUS_MARKER } from '../../src/ssh/serverStatus'

const hosts: AgentHost[] = [
    { id: 'h1', name: 'web', group: 'prod', address: 'web.example:22', user: 'deploy', connected: true, mode: 'ask' },
    { id: 'h2', name: 'db', address: 'db.example:22', connected: false, mode: 'readOnly' },
    { id: 'h3', name: 'Dup', address: 'a:22', connected: false, mode: 'allow' },
    { id: 'h4', name: 'Dup', address: 'b:22', connected: false, mode: 'allow' },
]

describe('agent tool arguments', () => {
    it('checks strings, numbers and booleans', () => {
        assert.equal(stringArg({ a: 'x' }, 'a'), 'x')
        assert.equal(stringArg({}, 'a', true), undefined)
        assert.throws(() => stringArg({}, 'a'), ArgumentError)
        assert.throws(() => stringArg({ a: 1 }, 'a'), /must be a string/)
        assert.equal(intArg({}, 'n', 200, 1, 2000), 200)
        assert.equal(intArg({ n: 5000 }, 'n', 200, 1, 2000), 2000)
        assert.throws(() => intArg({ n: 0 }, 'n', 200, 1, 2000), /at least 1/)
        assert.throws(() => intArg({ n: 1.5 }, 'n', 200, 1, 2000), /whole number/)
        assert.throws(() => intArg({ n: '5' }, 'n', 200, 1, 2000), /whole number/)
        assert.equal(boolArg({}, 'b'), false)
        assert.equal(boolArg({ b: true }, 'b'), true)
        assert.throws(() => boolArg({ b: 'yes' }, 'b'), /true or false/)
    })

    it('takes absolute paths only, normalized, without control characters', () => {
        assert.equal(remotePathArg({ path: '/etc/../var/log/' }), '/var/log')
        assert.equal(remotePathArg({ path: '/' }), '/')
        assert.equal(remotePathArg({ path: '//srv//app' }), '/srv/app')
        assert.throws(() => remotePathArg({ path: 'etc/passwd' }), /absolute/)
        assert.throws(() => remotePathArg({ path: '~/x' }), /absolute/)
        assert.throws(() => remotePathArg({ path: '/tmp/a\nb' }), /control/)
        assert.throws(() => remotePathArg({ path: '/tmp/a\0b' }), /control/)
    })

    it('finds hosts by id, then by name', () => {
        assert.equal(findHost(hosts, 'h2').name, 'db')
        assert.equal(findHost(hosts, 'web').id, 'h1')
        assert.equal(findHost(hosts, 'WEB').id, 'h1')
        assert.throws(() => findHost(hosts, 'Dup'), /More than one host.*h3, h4/)
        assert.throws(() => findHost(hosts, 'secret-box'), /list_hosts/)
    })

    it('accepts systemd unit names only', () => {
        for (const ok of ['nginx', 'nginx.service', 'getty@tty1.service', 'systemd-journald', 'sys-devices-a\\x2db.device', 'user@1000.service']) {
            assert.ok(isJournalUnit(ok), ok)
        }
        for (const bad of ['', '-f', '--since=1', 'a b', 'nginx;reboot', "x'y", 'a$(id)', 'a/b', 'x'.repeat(300)]) {
            assert.ok(!isJournalUnit(bad), bad)
        }
    })

    it('takes either a unit or a path for tail_log', () => {
        assert.deepEqual(tailTargetArg({ unit: 'nginx' }), { unit: 'nginx' })
        assert.deepEqual(tailTargetArg({ path: '/var/log/syslog' }), { path: '/var/log/syslog' })
        assert.throws(() => tailTargetArg({}), /either/)
        assert.throws(() => tailTargetArg({ unit: 'nginx', path: '/x' }), /either/)
        assert.throws(() => tailTargetArg({ unit: '-n 1' }), /not a systemd unit/)
    })
})

describe('agent tool commands', () => {
    it('quotes the file of tail', () => {
        assert.equal(tailCommand({ path: "/var/log/it's.log" }, 50), "tail -n 50 -- '/var/log/it'\\''s.log'")
    })

    it('reads the journal through passwordless sudo when needed', () => {
        const cmd = tailCommand({ unit: 'nginx.service' }, 200)
        assert.match(cmd, /exec journalctl -u 'nginx\.service' -n 200 --no-pager/)
        assert.match(cmd, /sudo -n journalctl -u 'nginx\.service'/)
        assert.ok(!cmd.includes(' -f'), 'never follows')
    })

    it('adds the failed units to the status script', () => {
        assert.ok(AGENT_STATUS_SCRIPT.includes(STATUS_MARKER))
        assert.ok(AGENT_STATUS_SCRIPT.includes('echo @@failed'))
        assert.ok(AGENT_STATUS_SCRIPT.trimEnd().endsWith('echo @@end'))
        assert.deepEqual(parseFailedUnits(['● nginx.service loaded failed failed A high performance web server', 'cron.service loaded failed failed Cron']), ['nginx.service', 'cron.service'])
        assert.deepEqual(parseFailedUnits([]), [])
        assert.equal(parseFailedUnits(['-']), undefined)
        assert.equal(parseFailedUnits(undefined), undefined)
    })
})

describe('agent tool output', () => {
    it('lists hosts without secrets', () => {
        const parsed = JSON.parse(formatHosts(hosts.slice(0, 2)))
        assert.deepEqual(parsed[0], { id: 'h1', name: 'web', group: 'prod', address: 'web.example:22', user: 'deploy', connected: true, mode: 'ask' })
        assert.deepEqual(Object.keys(parsed[1]), ['id', 'name', 'address', 'connected', 'mode'])
    })

    it('puts summaries on one line', () => {
        assert.equal(oneLine('a\nb\r\n  c'), 'a ⏎ b ⏎ c')
        assert.equal(oneLine('x'.repeat(200), 10), `${'x'.repeat(9)}…`)
    })

    it('detects binary data and keeps whole characters', () => {
        assert.ok(isBinary(Buffer.from([0x41, 0, 0x42])))
        assert.ok(!isBinary(Buffer.from('plain text\n')))
        const euro = Buffer.from('a€', 'utf8')
        assert.equal(decodeHead(euro.subarray(0, 2)), 'a')
        assert.equal(decodeHead(euro), 'a€')
    })

    it('lists folders first and caps the entries', () => {
        const text = formatEntries('/srv', [
            { name: 'b.txt', kind: 'file', size: 12, mtimeMs: Date.UTC(2026, 0, 2, 3, 4) },
            { name: 'a', kind: 'directory', size: 4096, mtimeMs: 0 },
            { name: 'link', kind: 'symlink', targetKind: 'directory', size: 4096, mtimeMs: 0 },
            { name: 'gone', kind: 'symlink', targetKind: null, size: 3, mtimeMs: 0 },
        ], 3)
        const lines = text.split('\n')
        assert.equal(lines[0], '/srv: 4 entries (type, size in bytes, modified UTC, name)')
        assert.equal(lines[1], 'dir\t-\t-\ta/')
        assert.equal(lines[2], 'link→dir\t-\t-\tlink/')
        assert.equal(lines[3], 'file\t12\t2026-01-02 03:04\tb.txt')
        assert.equal(lines[4], '… 1 more entries not shown')
    })

    it('formats command results', () => {
        const ok = formatCommandOutput({ code: 0, stdout: Buffer.from('hi\n'), stderr: '', truncated: false })
        assert.equal(ok, 'exit code: 0\n--- stdout ---\nhi\n')
        const failed = formatCommandOutput({ code: 1, stdout: Buffer.alloc(0), stderr: 'sudo: a password is required\n', truncated: false })
        assert.match(failed, /exit code: 1\n--- stderr ---\nsudo: a password is required/)
        assert.match(failed, /Agents cannot type passwords/)
        assert.match(formatCommandOutput({ code: null, stdout: Buffer.from([1, 0, 2]), stderr: '', truncated: true }), /exit code: none[\s\S]*binary output, 3 bytes[\s\S]*stdout cut/)
        assert.match(formatCommandOutput({ code: 0, stdout: Buffer.alloc(0), stderr: '', truncated: false }), /\(no output\)/)
        assert.ok(needsTerminal('the input device is not a TTY'))
        assert.ok(!needsTerminal('No such file or directory'))
    })

    it('formats the server status', () => {
        const text = formatServerStatus({
            host: 'web-01', os: 'Debian 12', kernel: 'Linux 6.1', uptimeSeconds: 2 * 86400 + 3 * 3600, load: [0.5, 0.4, 0.3],
            tasks: { running: 2, total: 187 }, cores: 2, cpuPercent: 12.5,
            memory: { total: 4 * 1024 ** 3, available: 1024 ** 3, swapTotal: 0, swapFree: 0 },
            disks: [{ filesystem: '/dev/sda1', mount: '/', size: 100, used: 75, available: 25 }],
            top: [{ pid: 42, name: 'nginx', cpu: 3.2, memoryBytes: 50 * 1024 ** 2 }], unsupported: false,
        }, ['nginx.service'])
        assert.match(text, /^host: web-01 \(Debian 12\), Linux 6\.1$/m)
        assert.match(text, /^uptime: 2d 3h$/m)
        assert.match(text, /^load: 0\.5 0\.4 0\.3 \(2 cores\), 2\/187 tasks running$/m)
        assert.match(text, /^cpu: 12\.5%$/m)
        assert.match(text, /^memory: 3\.0 GB of 4\.0 GB used \(75%\), no swap$/m)
        assert.match(text, /^ {2}\/: 75 B of 100 B used \(75%\), \/dev\/sda1$/m)
        assert.match(text, /^ {2}42 nginx 3\.2% 50\.0 MB$/m)
        assert.match(text, /^failed units: nginx\.service$/m)
        assert.match(formatServerStatus({ cores: 0, disks: [], top: [], unsupported: true }, undefined), /failed units: unknown/)
    })
})

describe('unifiedDiff', () => {
    it('shows a new file', () => {
        const d = unifiedDiff('/etc/app.conf', undefined, 'a\nb\n')
        assert.equal(d.text, '--- /dev/null\n+++ b/etc/app.conf\n@@ -0,0 +1,2 @@\n+a\n+b')
        assert.deepEqual([d.added, d.removed], [2, 0])
    })

    it('is empty when nothing changes', () => {
        assert.equal(unifiedDiff('/x', 'same\n', 'same\n').text, '')
    })

    it('shows a change with three lines of context', () => {
        const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
        const after = before.replace('line 10\n', 'line ten\n')
        const d = unifiedDiff('/f', before, after)
        assert.equal(d.text, [
            '--- a/f', '+++ b/f', '@@ -7,7 +7,7 @@',
            ' line 7', ' line 8', ' line 9', '-line 10', '+line ten', ' line 11', ' line 12', ' line 13',
        ].join('\n'))
        assert.deepEqual([d.added, d.removed], [1, 1])
    })

    it('splits far apart changes into hunks and joins close ones', () => {
        const lines = Array.from({ length: 30 }, (_, i) => `l${i + 1}`)
        const before = lines.join('\n') + '\n'
        const far = lines.map(l => (l === 'l2' || l === 'l25' ? `${l}!` : l)).join('\n') + '\n'
        assert.equal((unifiedDiff('/f', before, far).text.match(/^@@/gm) ?? []).length, 2)
        const close = lines.map(l => (l === 'l10' || l === 'l15' ? `${l}!` : l)).join('\n') + '\n'
        const d = unifiedDiff('/f', before, close)
        assert.equal((d.text.match(/^@@/gm) ?? []).length, 1)
        assert.match(d.text, /^@@ -7,12 \+7,12 @@$/m)
    })

    it('handles insertions, deletions and a missing final newline', () => {
        const d = unifiedDiff('/f', 'a\nb\nc', 'a\nc\nd\n')
        assert.equal(d.text, [
            '--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@',
            ' a', '-b', '-c', '\\ No newline at end of file', '+c', '+d',
        ].join('\n'))
        assert.equal(unifiedDiff('/f', 'a\n', '').text, '--- a/f\n+++ b/f\n@@ -1 +0,0 @@\n-a')
    })

    it('finds the shortest edit (Myers) inside a changed block', () => {
        const d = unifiedDiff('/f', 'a\nx\nb\ny\nc\n', 'a\nb\nz\nc\n', { context: 0 })
        assert.deepEqual([d.added, d.removed], [1, 2])
    })

    it('cuts long diffs', () => {
        const after = Array.from({ length: 5000 }, (_, i) => `row ${i}`).join('\n') + '\n'
        const d = unifiedDiff('/big', undefined, after, { limit: 1000 })
        assert.ok(d.text.length < 1100)
        assert.match(d.text, /… \(diff cut: \d+ more lines\)$/)
        assert.equal(d.added, 5000)
    })

    it('falls back to a replacement for very different large files', () => {
        const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n') + '\n'
        const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n') + '\n'
        const d = unifiedDiff('/f', a, b, { limit: 10 ** 7 })
        assert.deepEqual([d.added, d.removed], [3000, 3000])
    })
})
