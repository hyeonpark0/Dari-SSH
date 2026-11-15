import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { briefStatus, briefText, formatBytes, parseDisks, parseProcesses, parseStatus, STATUS_MARKER, STATUS_SCRIPT, STATUS_SCRIPT_BRIEF, summarize } from '../../src/ssh/serverStatus'

/** Output of the script on a 2-core Linux box (GNU), with `busy` extra ticks for CPU and pid 42 */
function linuxOutput (busy: number, idle: number, nginxTicks: number): string {
    return [
        'Last login: banner text that must be skipped',
        STATUS_MARKER,
        '@@host', 'web-01',
        '@@kernel', 'Linux 6.1.0-18-amd64 x86_64',
        '@@os', 'Debian GNU/Linux 12 (bookworm)',
        '@@uptime', '273906.12 1037110.45',
        '@@load', '0.52 0.40 0.31 2/187 12345',
        '@@cpu',
        `cpu  ${1000 + busy} 0 500 ${8000 + idle} 100 0 0 0 0 0`,
        'cpu0 700 0 250 4000 50 0 0 0 0 0',
        'cpu1 800 0 250 4000 50 0 0 0 0 0',
        '@@mem',
        'MemTotal:        4000000 kB',
        'MemFree:          500000 kB',
        'MemAvailable:    3000000 kB',
        'Buffers:          100000 kB',
        'Cached:          1000000 kB',
        'SwapTotal:       1000000 kB',
        'SwapFree:         750000 kB',
        '@@page', '4096',
        '@@df',
        'Filesystem     1024-blocks     Used Available Capacity Mounted on',
        '/dev/sda1         20000000 15000000   5000000      75% /',
        'tmpfs              1000000        0   1000000       0% /dev/shm',
        'tmpfs               400000     1000    399000       1% /run',
        '/dev/sdb1        100000000 10000000  90000000      10% /srv/my data',
        '/dev/sda1         20000000 15000000   5000000      75% /',
        '@@proc',
        '1 (systemd) S 0 1 1 0 -1 4194560 1 1 0 0 120 80 0 0 20 0 1 0 2 170000000 3000 18446744073709551615',
        `42 (nginx: worker) S 1 42 42 0 -1 4194560 1 1 0 0 ${nginxTicks} 0 0 0 20 0 1 0 2 170000000 10000 18446744073709551615`,
        '77 (odd) name)) R 1 77 77 0 -1 4194560 1 1 0 0 5 5 0 0 20 0 1 0 2 170000000 100 18446744073709551615',
        '@@end',
    ].join('\n')
}

describe('server status', () => {
    it('the script only uses sh, /proc and common tools (nothing installed)', () => {
        assert.ok(STATUS_SCRIPT.startsWith('export LC_ALL=C'))
        assert.ok(STATUS_SCRIPT.includes(STATUS_MARKER))
        assert.doesNotMatch(STATUS_SCRIPT, /\b(python|perl|top|free|vmstat|iostat|sudo|curl|wget)\b/)
    })

    it('parses a Linux sample after a banner', () => {
        const s = parseStatus(linuxOutput(0, 0, 50))
        assert.equal(s.host, 'web-01')
        assert.equal(s.os, 'Debian GNU/Linux 12 (bookworm)')
        assert.equal(s.kernel, 'Linux 6.1.0-18-amd64 x86_64')
        assert.equal(s.uptimeSeconds, 273906.12)
        assert.deepEqual(s.load, [0.52, 0.4, 0.31])
        assert.deepEqual(s.tasks, { running: 2, total: 187 })
        assert.equal(s.cores, 2)
        assert.deepEqual(s.cpu, { total: 1000 + 500 + 8000 + 100, idle: 8100 })
        assert.deepEqual(s.memory, { total: 4000000 * 1024, available: 3000000 * 1024, swapTotal: 1000000 * 1024, swapFree: 750000 * 1024 })
        assert.equal(s.processes.length, 3)
    })

    it('computes CPU use between two samples, and per-process CPU like top', () => {
        const first = parseStatus(linuxOutput(0, 0, 50))
        const second = parseStatus(linuxOutput(150, 50, 150))   // 200 ticks: 150 busy, 50 idle
        const initial = summarize(undefined, first)
        assert.equal(initial.cpuPercent, undefined, 'one sample is not enough')
        assert.equal(initial.top[0].cpu, undefined)
        assert.equal(initial.top[0].name, 'nginx: worker', 'first sample: by memory')
        const st = summarize(first, second)
        assert.equal(st.cpuPercent, 75)
        // nginx used 100 of the 200 ticks of 2 cores = one full core
        assert.deepEqual(st.top[0], { pid: 42, name: 'nginx: worker', cpu: 100, memoryBytes: 10000 * 4096, memory: 1 })
        assert.equal(st.top.find(p => p.pid === 1)?.cpu, 0)
        assert.equal(st.unsupported, false)
        assert.ok(!('processes' in st))
    })

    it('keeps names with spaces and parentheses', () => {
        const procs = parseProcesses(['77 (odd) name)) R 1 77 77 0 -1 4194560 1 1 0 0 5 5 0 0 20 0 1 0 2 170000000 100 0', 'garbage', ''], 4096)
        assert.deepEqual(procs, [{ pid: 77, name: 'odd) name)', ticks: 10, rssBytes: 100 * 4096, state: 'R', ppid: 1, startTicks: 2 }])
    })

    it('lists real disks only, once (bind mounts), with mount points containing spaces', () => {
        const disks = parseDisks([
            'Filesystem     1024-blocks     Used Available Capacity Mounted on',
            'overlay           61255492 20000000  38000000      35% /',
            'tmpfs                65536        0     65536       0% /dev',
            'shm                  65536        0     65536       0% /dev/shm',
            '/dev/sda1         61255492 20000000  38000000      35% /etc/hosts',
            '/dev/sda1         61255492 20000000  38000000      35% /etc/hostname',
            '/dev/sda1         61255492 20000000  38000000      35% /etc/resolv.conf',
            '/dev/sdb1        100000000 10000000  90000000      10% /srv/my data',
            '/dev/loop3           56832    56832         0     100% /snap/core/123',
        ])
        assert.deepEqual(disks.map(d => d.mount), ['/', '/etc/hosts', '/srv/my data'], 'one entry per file system, shortest path')
        assert.deepEqual(disks[2], { filesystem: '/dev/sdb1', mount: '/srv/my data', size: 100000000 * 1024, used: 10000000 * 1024, available: 90000000 * 1024 })
    })

    it('BusyBox: no getconf, no MemAvailable on old kernels', () => {
        const s = parseStatus([
            STATUS_MARKER,
            '@@host', 'alpine',
            '@@kernel', 'Linux 3.10.0 x86_64',
            '@@os', 'Alpine Linux v3.20',
            '@@uptime', '61.00 100.00',
            '@@load', '0.00 0.01 0.05 1/12 99',
            '@@cpu', 'cpu  10 0 10 1000 0 0 0 0', 'cpu0 10 0 10 1000 0 0 0 0',
            '@@mem', 'MemTotal: 1000 kB', 'MemFree: 200 kB', 'Buffers: 100 kB', 'Cached: 300 kB',
            '@@page', '4096',
            '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on', 'overlay 1000 500 500 50% /',
            '@@proc',
            '@@end',
        ].join('\n'))
        assert.equal(s.memory?.available, 600 * 1024)
        assert.equal(s.memory?.swapTotal, 0)
        assert.equal(s.cores, 1)
        assert.equal(s.disks.length, 1)
        assert.deepEqual(s.processes, [])
    })

    it('a server without /proc (macOS, BSD) still shows its disks', () => {
        const s = parseStatus([STATUS_MARKER, '@@host', 'mac', '@@kernel', 'Darwin 23.1.0 arm64', '@@os', '@@uptime', '@@load', '@@cpu', '@@mem', '@@page', '4096',
            '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/disk3s1 500000000 200000000 300000000 40% /', '@@proc', '@@end'].join('\n'))
        const st = summarize(undefined, s)
        assert.equal(st.unsupported, true)
        assert.equal(st.os, undefined)
        assert.equal(st.disks.length, 1)
    })

    it('rejects output without the marker (the script did not run)', () => {
        assert.throws(() => parseStatus('fish: Unknown command\n'), /no status marker/)
    })

    it('status bar: a brief script without processes, and the three numbers', () => {
        assert.ok(!STATUS_SCRIPT_BRIEF.includes('@@proc'))
        assert.ok(STATUS_SCRIPT_BRIEF.includes('@@cpu') && STATUS_SCRIPT_BRIEF.includes('@@df') && STATUS_SCRIPT_BRIEF.endsWith('echo @@end'))
        const first = parseStatus(linuxOutput(0, 0, 50))
        const initial = briefStatus(summarize(undefined, first))
        // memory 1 - 3000000/4000000 = 25%, root disk 15000000 / 20000000 = 75%
        assert.deepEqual(initial, { cpu: undefined, memory: 25, disk: 75, diskMount: '/', high: false })
        assert.equal(briefText(initial), 'MEM 25%  DISK 75%')
        const b = briefStatus(summarize(first, parseStatus(linuxOutput(190, 10, 60))))
        assert.equal(b.cpu, 95)
        assert.equal(b.high, true)
        assert.equal(briefText(b), 'CPU 95%  MEM 25%  DISK 75%')
        assert.equal(briefText({ high: false }), '')
    })

    it('formats sizes', () => {
        assert.equal(formatBytes(512), '512 B')
        assert.equal(formatBytes(1536), '1.5 KB')
        assert.equal(formatBytes(4000000 * 1024), '3.8 GB')
        assert.equal(formatBytes(300 * 1024 * 1024), '300 MB')
    })
})
