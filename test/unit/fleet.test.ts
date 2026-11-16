import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import {
    classifyError, clockSkew, displayWidth, errorRow, FLEET_MARKER, FLEET_SCRIPT, FleetRow, formatFleetTable, formatSkew, formatUptime, groupCounts,
    FleetConnection, parseFleet, rankRows, readHost, rowSummary, selectHosts, summarizeHost,
} from '../../src/ssh/fleet'
import { STATUS_MARKER, STATUS_SCRIPT_BRIEF } from '../../src/ssh/serverStatus'
import { HostProfile } from '../../src/config/profile'

const NOW = 1794760208

interface Opts {
    now?: string
    cores?: number
    load?: string
    memTotal?: number
    memAvailable?: number
    swapTotal?: number
    swapFree?: number
    df?: string[]
    init?: string
    failed?: string[]
    reboot?: string[]
    proc?: boolean
}

/** Output of the fleet script with the given values (defaults: a quiet 2-core Debian box) */
function output (o: Opts = {}): string {
    const cores = o.cores ?? 2
    return [
        'Welcome banner',
        FLEET_MARKER,
        STATUS_MARKER,
        '@@now', o.now ?? `${NOW}.250000000`,
        '@@host', 'web-01',
        '@@kernel', 'Linux 6.1.0-18-amd64 x86_64',
        '@@os', 'Debian GNU/Linux 12 (bookworm)',
        ...(o.proc === false ? ['@@uptime', '@@load', '@@cpu', '@@mem'] : [
            '@@uptime', '273906.12 1037110.45',
            '@@load', `${o.load ?? '0.52 0.40 0.31'} 2/187 12345`,
            '@@cpu', 'cpu  1000 0 500 8000 100 0 0 0 0 0', ...Array.from({ length: cores }, (_, i) => `cpu${i} 500 0 250 4000 50 0 0 0 0 0`),
            '@@mem',
            `MemTotal: ${o.memTotal ?? 4000000} kB`,
            `MemAvailable: ${o.memAvailable ?? 3000000} kB`,
            `SwapTotal: ${o.swapTotal ?? 1000000} kB`,
            `SwapFree: ${o.swapFree ?? 750000} kB`,
        ]),
        '@@page', '4096',
        '@@df', 'Filesystem     1024-blocks     Used Available Capacity Mounted on',
        ...(o.df ?? ['/dev/sda1 20000000 15000000 5000000 75% /', '/dev/sdb1 1000000 500000 500000 50% /var/lib/data']),
        '@@init', o.init ?? 'systemd',
        '@@failed', ...(o.failed ?? ['#rc 0']),
        '@@reboot', ...(o.reboot ?? []),
        '@@end', '',
    ].join('\n')
}

const BASE = { host: 'web1', target: 'ops@web1', ms: 120 }
const row = (o: Opts = {}, sent = NOW * 1000, received = NOW * 1000 + 500): FleetRow => summarizeHost(BASE, parseFleet(output(o)), sent, received)

describe('fleet: script', () => {
    it('contains the brief status script, the clock first, and only reads', () => {
        const lines = FLEET_SCRIPT.split('\n')
        assert.equal(lines[1], `echo '${FLEET_MARKER}'`)
        assert.ok(lines.indexOf("echo @@now; date +%s.%N 2>/dev/null || date +%s") < lines.findIndex(l => l.startsWith('echo @@df')))
        for (const l of STATUS_SCRIPT_BRIEF.split('\n').filter(x => x.startsWith('echo @@') && x !== 'echo @@end')) {
            assert.ok(lines.includes(l), l)
        }
        assert.equal(lines.filter(l => l === 'echo @@end').length, 1)
        assert.ok(!/\b(rm|mv|tee|install|apt-get|apk add|dnf|yum|kill|reboot|sudo)\b/.test(FLEET_SCRIPT.replace(/reboot-(required|needed)|@@reboot|reboot pending/g, '')))
        assert.ok(FLEET_SCRIPT.includes('systemctl list-units --state=failed --no-legend --plain --no-pager'))
    })

    const sh = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' })
    it('runs in a real POSIX sh and its output parses', { skip: sh.status !== 0 ? 'no sh' : false }, () => {
        const r = spawnSync('sh', ['-s'], { input: FLEET_SCRIPT, encoding: 'utf8' })
        const s = parseFleet(r.stdout)
        assert.ok(s.clock && Math.abs(s.clock.seconds - Date.now() / 1000) < 60, r.stdout)
        assert.ok(s.init)
        assert.ok(!s.reboot.required || s.reboot.reasons.length >= 0)
    })
})

describe('fleet: parse', () => {
    it('reads status, clock, init, failed units and the reboot flag', () => {
        const s = parseFleet(output({
            failed: ['dari-broken.service loaded failed failed Broken demo', '● nginx.service loaded failed failed A high performance web server', '#rc 0'],
            reboot: ['file /var/run/reboot-required', 'pkg linux-image-6.1.0-20-amd64', 'pkg libc6'],
        }))
        assert.equal(s.status.host, 'web-01')
        assert.equal(s.status.cores, 2)
        assert.deepEqual(s.clock, { seconds: NOW + 0.25, precise: true })
        assert.equal(s.init, 'systemd')
        assert.deepEqual(s.failedUnits, ['dari-broken.service', 'nginx.service'])
        assert.deepEqual(s.reboot, { required: true, reasons: ['linux-image-6.1.0-20-amd64', 'libc6'] })
    })

    it('BusyBox: no nanoseconds, no systemd (PID 1 name), no reboot flag', () => {
        // BusyBox 1.36 prints "%N" as nothing: "1794801231."
        for (const now of [`${NOW}`, `${NOW}.`, `${NOW}.%N`, `${NOW}.N`]) {
            const s = parseFleet(output({ now, init: 'sshd', failed: [] }))
            assert.deepEqual(s.clock, { seconds: NOW, precise: false }, now)
            assert.equal(s.init, 'sshd')
            assert.equal(s.failedUnits, undefined)
            assert.deepEqual(s.reboot, { required: false, reasons: [] })
        }
    })

    it('systemctl that fails is an error, not zero failed units', () => {
        const s = parseFleet(output({ failed: ['Failed to connect to bus: No such file or directory', '#rc 1'] }))
        assert.equal(s.failedUnits, undefined)
        assert.equal(s.failedError, 'Failed to connect to bus: No such file or directory')
    })

    it('a newer kernel (RPM) or removed modules (Arch) and openSUSE\'s flag mean a reboot', () => {
        assert.deepEqual(parseFleet(output({ reboot: ['kernel 5.14.0-427.el9.x86_64'] })).reboot, { required: true, reasons: ['kernel 5.14.0-427.el9.x86_64'] })
        assert.deepEqual(parseFleet(output({ reboot: ['kernel installed'] })).reboot, { required: true, reasons: ['linux'] })
        assert.deepEqual(parseFleet(output({ reboot: ['file /run/reboot-needed'] })).reboot, { required: true, reasons: [] })
    })

    it('output without the marker is refused', () => {
        assert.throws(() => parseFleet(output().replace(FLEET_MARKER, 'nope')), /fleet marker/)
    })
})

describe('fleet: clock skew', () => {
    it('is 0 inside the request window, the distance outside it', () => {
        const sent = NOW * 1000
        assert.equal(clockSkew({ seconds: NOW + 0.3, precise: true }, sent, sent + 800), 0)
        assert.equal(clockSkew({ seconds: NOW + 10.8, precise: true }, sent, sent + 800), 10)
        assert.equal(clockSkew({ seconds: NOW - 120, precise: true }, sent, sent + 800), -120)
        // whole seconds: the real time can be up to 1 s later than printed
        assert.equal(clockSkew({ seconds: NOW - 1, precise: false }, sent, sent + 100), 0)
        assert.equal(clockSkew({ seconds: NOW - 3, precise: false }, sent, sent + 100), -2)
    })

    it('formats', () => {
        assert.deepEqual([formatSkew(3), formatSkew(-75), formatSkew(600), formatSkew(-10800), formatSkew(259200)], ['+3s', '-75s', '+10m', '-3h', '+3d'])
        assert.deepEqual([formatUptime(42 * 60), formatUptime(5 * 3600 + 12 * 60), formatUptime(12 * 86400 + 4 * 3600 + 5)], ['42m', '5h 12m', '12d 4h'])
    })
})

describe('fleet: errors', () => {
    it('by level, code, class and English text', () => {
        const err = (message: string, extra: object = {}): Error => Object.assign(new Error(message), extra)
        assert.equal(classifyError(err('인증에 실패했습니다', { level: 'client-authentication' })), 'auth')
        assert.equal(classifyError(err('Authentication failed (all available authentication methods were tried)')), 'auth')
        assert.equal(classifyError(err('연결 시간 초과', { level: 'client-timeout' })), 'timeout')
        assert.equal(classifyError(Object.assign(new Error('Timed out'), { name: 'TimeoutError' })), 'timeout')
        assert.equal(classifyError(err('connect ECONNREFUSED 127.0.0.1:1', { code: 'ECONNREFUSED' })), 'unreachable')
        assert.equal(classifyError(err('getaddrinfo ENOTFOUND nowhere.invalid', { code: 'ENOTFOUND' })), 'unreachable')
        assert.equal(classifyError(err('jump host E2E: connect EHOSTUNREACH 10.0.0.9:22')), 'unreachable')
        assert.equal(classifyError(Object.assign(new Error('Cancelled'), { name: 'CancelledError' })), 'cancelled')
        assert.equal(classifyError(err('anything'), { timedOut: true }), 'timeout')
        assert.equal(classifyError(err('anything'), { cancelled: true }), 'cancelled')
        assert.equal(classifyError(err('The server did not run the script')), 'error')
        assert.equal(classifyError('plain string'), 'error')
    })
})

describe('fleet: host summary and levels', () => {
    it('a quiet host is ok', () => {
        const r = row()
        assert.equal(r.state, 'ok')
        assert.deepEqual(
            [r.os, r.load, r.cpus, r.loadPerCpu, r.memoryPercent, r.swapPercent, r.disk, r.systemd, r.failedUnits, r.rebootRequired, r.clockSkewSeconds],
            ['Debian GNU/Linux 12 (bookworm)', 0.52, 2, 0.26, 25, 25, { mount: '/', percent: 75, available: 5000000 * 1024 }, true, [], false, 0],
        )
        assert.deepEqual(r.problems, [])
    })

    it('warnings and critical values, each marked', () => {
        const r = row({
            load: '9.00 5.00 1.00', cores: 4, memAvailable: 200000, swapFree: 400000,
            df: ['/dev/sda1 20000000 17000000 3000000 85% /', '/dev/sdb1 1000000 950000 50000 95% /var'],
            failed: ['a.service loaded failed failed A', '#rc 0'], reboot: ['file /var/run/reboot-required'],
            now: `${NOW - 90}`,
        })
        assert.equal(r.state, 'critical')
        assert.deepEqual(r.problems.map(p => `${p.field}:${p.level}`), ['disk:critical', 'memory:critical', 'swap:warning', 'load:critical', 'failed:warning', 'reboot:warning', 'clock:critical'])
        assert.equal(r.disk?.mount, '/var')
        assert.equal(r.clockSkewSeconds, -89)
        assert.match(r.problems.find(p => p.field === 'clock')!.text, /behind this PC/)
        assert.match(r.problems[0].text, /^disk \/var 95% full \(48\.8 MB free\)$/)
    })

    it('no swap and no systemd', () => {
        const r = row({ swapTotal: 0, swapFree: 0, init: 'init', failed: [] })
        assert.equal(r.swapPercent, undefined)
        assert.equal(r.systemd, false)
        assert.equal(r.failedUnits, undefined)
        assert.equal(r.state, 'ok')
    })

    it('a server without /proc still shows its disks and clock', () => {
        const r = row({ proc: false })
        assert.equal(r.unsupported, true)
        assert.equal(r.memoryPercent, undefined)
        assert.equal(r.disk?.percent, 75)
        assert.equal(r.os, 'Debian GNU/Linux 12 (bookworm)')
    })
})

describe('fleet: ranking and table', () => {
    const ok = summarizeHost({ ...BASE, host: 'calm' }, parseFleet(output()), NOW * 1000, NOW * 1000 + 100)
    const busy = summarizeHost({ ...BASE, host: 'busy' }, parseFleet(output({ load: '5.00 1 1', cores: 2 })), NOW * 1000, NOW * 1000 + 100)
    const full = summarizeHost({ ...BASE, host: 'full' }, parseFleet(output({ df: ['/dev/sda1 100 99 1 99% /'], failed: ['x.service loaded failed failed X', '#rc 0'] })), NOW * 1000, NOW * 1000 + 100)
    const warn = summarizeHost({ ...BASE, host: 'warn' }, parseFleet(output({ reboot: ['file /var/run/reboot-required'] })), NOW * 1000, NOW * 1000 + 100)
    const down = errorRow({ ...BASE, host: 'down', target: 'root@10.0.0.9' }, 'unreachable', 'connect ECONNREFUSED 10.0.0.9:22')
    const stopped = errorRow({ ...BASE, host: 'stopped' }, 'cancelled', 'Cancelled')

    it('worst first: not reached, critical (more problems first), warning, ok, cancelled', () => {
        assert.deepEqual(rankRows([ok, stopped, warn, busy, down, full]).map(r => r.host), ['down', 'full', 'busy', 'warn', 'calm', 'stopped'])
    })

    it('an aligned table with marks, a summary and details', () => {
        const text = formatFleetTable([ok, busy, down, full, warn], new Date(NOW * 1000), 'en-US')
        const lines = text.split('\n')
        assert.equal(lines[1], '5 hosts · 1 not reached · 2 critical · 1 warning · 1 ok')
        const header = lines.findIndex(l => l.startsWith('Host'))
        assert.ok(header > 0)
        const rows = lines.slice(header + 2, header + 7)
        assert.deepEqual(rows.map(l => l.split(/\s+/)[0]), ['down', 'full', 'busy', 'warn', 'calm'])
        assert.match(rows[0], /^down\s+unreachable\s+— connect ECONNREFUSED 10\.0\.0\.9:22$/)
        assert.match(rows[1], /\/ 99% !!/)
        assert.match(rows[1], /\s1 !\s/)
        assert.match(rows[2], /5\.00\/2 !!/)
        assert.match(rows[3], /yes !/)
        // columns line up: "Memory" header ends where every value of that column ends
        const memEnd = lines[header].indexOf('Memory') + 'Memory'.length
        for (const l of rows.slice(1)) {
            assert.equal(l.slice(memEnd - 3, memEnd), '25%', l)
        }
        assert.ok(text.includes('## Details'))
        assert.ok(text.includes('down (root@10.0.0.9) — unreachable\n  connect ECONNREFUSED 10.0.0.9:22'))
        assert.ok(text.includes('  !! disk / 99% full (1.0 KB free)'))
        assert.ok(text.includes('  !  1 failed units: x.service'))
        assert.ok(!text.includes('calm (ops@web1)'))
    })

    it('Hangul counts two columns', () => {
        assert.equal(displayWidth('웹서버1'), 7)
        assert.equal(displayWidth('web'), 3)
    })

    it('a one-line summary per host', () => {
        assert.equal(rowSummary(full), 'load 0.52/2 · mem 25% · / 99% · 1 failed')
        assert.equal(rowSummary(down), 'connect ECONNREFUSED 10.0.0.9:22')
    })
})

describe('fleet: host selection', () => {
    const host = (id: string, group?: string): HostProfile => ({ id, name: id, group, host: id, port: 22 } as HostProfile)
    const hosts = [host('a', 'Prod/Web'), host('b', 'Prod/Web/EU'), host('c', 'Prod/DB'), host('d'), host('e', 'Staging')]

    it('groups include sub-groups, ids and all, in list order, each once', () => {
        assert.deepEqual(selectHosts(hosts, { groups: ['Prod/Web'] }).map(h => h.id), ['a', 'b'])
        assert.deepEqual(selectHosts(hosts, { groups: [' Prod '], ids: ['d', 'a'] }).map(h => h.id), ['a', 'b', 'c', 'd'])
        assert.deepEqual(selectHosts(hosts, { all: true }).map(h => h.id), ['a', 'b', 'c', 'd', 'e'])
        assert.deepEqual(selectHosts(hosts, {}).map(h => h.id), [])
    })

    it('group counts', () => {
        assert.deepEqual(groupCounts(hosts), [
            { group: 'Prod', count: 3 }, { group: 'Prod/DB', count: 1 }, { group: 'Prod/Web', count: 2 }, { group: 'Prod/Web/EU', count: 1 }, { group: 'Staging', count: 1 },
        ])
    })
})

describe('fleet: one host over a connection', () => {
    const profile = { id: 'p1', name: 'web1', user: 'ops', host: '10.0.0.5', port: 2222 }
    function fake (o: { connect?: () => Promise<void>, stdout?: string, stderr?: string, code?: number, delayMs?: number } = {}) {
        const log: string[] = []
        const conn: FleetConnection = {
            state: 'disconnected',
            connect: async () => {
                log.push('connect')
                await (o.connect?.() ?? Promise.resolve())
            },
            exec: (command, opts) => new Promise((resolve, reject) => {
                log.push(`exec ${command} ${Buffer.from(opts.stdin ?? []).toString().includes(FLEET_MARKER)}`)
                const timer = setTimeout(() => resolve({ code: o.code ?? 0, stdout: Buffer.from(o.stdout ?? output()), stderr: o.stderr ?? '' }), o.delayMs ?? 0)
                opts.signal?.addEventListener('abort', () => {
                    clearTimeout(timer)
                    reject(Object.assign(new Error('Command cancelled'), { name: 'CancelledError' }))
                })
            }),
            unref: () => log.push('unref'),
        }
        return { conn, log }
    }

    it('reads and summarizes, and always gives the reference back', async () => {
        const { conn, log } = fake({ stdout: output({ now: (Date.now() / 1000).toFixed(3) }) })
        const r = await readHost(profile, () => conn, new AbortController().signal)
        assert.deepEqual([r.host, r.target, r.profileId, r.state, r.os], ['web1', 'ops@10.0.0.5:2222', 'p1', 'ok', 'Debian GNU/Linux 12 (bookworm)'])
        assert.deepEqual(log, ['connect', 'exec sh -s true', 'unref'])
    })

    it('a refused connection is a row, not an exception', async () => {
        const errors: unknown[] = []
        const { conn, log } = fake({ connect: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:2222'), { code: 'ECONNREFUSED' })) })
        const r = await readHost(profile, () => conn, new AbortController().signal, { onError: e => errors.push(e) })
        assert.deepEqual([r.state, r.error, errors.length], ['unreachable', 'connect ECONNREFUSED 10.0.0.5:2222', 1])
        assert.deepEqual(log, ['connect', 'unref'])
        const thrown = await readHost(profile, () => { throw new Error('Jump host "nope" not found') }, new AbortController().signal)
        assert.deepEqual([thrown.state, thrown.error], ['error', 'Jump host "nope" not found'])
    })

    it('a script that hangs times out; cancelling gives cancelled', async () => {
        const slow = fake({ delayMs: 5000 })
        const r = await readHost(profile, () => slow.conn, new AbortController().signal, { scriptTimeoutMs: 50 })
        assert.deepEqual([r.state, r.error], ['timeout', 'No answer from the script within 0.05 seconds'])
        assert.deepEqual(slow.log, ['connect', 'exec sh -s true', 'unref'])
        const abort = new AbortController()
        const pending = readHost(profile, () => fake({ delayMs: 5000 }).conn, abort.signal)
        setTimeout(() => abort.abort(), 20)
        assert.equal((await pending).state, 'cancelled')
    })

    it('output that is not the script\'s shows stderr', async () => {
        const { conn } = fake({ stdout: 'This account is currently not available.\n', stderr: 'nologin: not allowed', code: 1 })
        const r = await readHost(profile, () => conn, new AbortController().signal)
        assert.deepEqual([r.state, r.error], ['error', 'nologin: not allowed'])
        const { conn: quiet } = fake({ stdout: '', code: 127 })
        assert.equal((await readHost(profile, () => quiet, new AbortController().signal)).error, 'The server did not run the status script (exit code 127)')
    })
})
