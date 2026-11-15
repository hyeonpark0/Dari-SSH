import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    HOST_STATUS_BACKGROUND_MS, HOST_STATUS_INTERVAL_MS, HOST_STATUS_SECOND_SAMPLE_MS, HOST_STATUS_UNSUPPORTED_MS,
    highParts, hostStatusText, HostStatusTracker, nextDelay, statusTooltipLines,
} from '../../src/ssh/hostListStatus'
import { parseStatus, STATUS_MARKER, StatusSample } from '../../src/ssh/serverStatus'

/** A brief sample of a 2-core Linux box: memory and disk use in %, CPU counters */
function sample (o: { busy: number, idle: number, memUsed?: number, diskUsed?: number }): StatusSample {
    const memUsed = o.memUsed ?? 40
    const diskUsed = o.diskUsed ?? 71
    return parseStatus([
        STATUS_MARKER,
        '@@host', 'web-01',
        '@@cpu', `cpu  ${o.busy} 0 0 ${o.idle} 0 0 0 0`, 'cpu0 0 0 0 0 0 0 0 0', 'cpu1 0 0 0 0 0 0 0 0',
        '@@mem', 'MemTotal: 1000000 kB', `MemAvailable: ${1000000 - memUsed * 10000} kB`,
        '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on',
        `/dev/sda1 1000000 ${diskUsed * 10000} ${(100 - diskUsed) * 10000} ${diskUsed}% /`,
        '@@end',
    ].join('\n'))
}

const LINUX_FAIL = 'sh: not found'

describe('host list status text', () => {
    it('shows the three numbers, CPU only once known', () => {
        assert.equal(hostStatusText({ cpu: 12, memory: 40, disk: 71, high: false }), 'CPU 12% · MEM 40% · DISK 71%')
        assert.equal(hostStatusText({ memory: 40, disk: 71, high: false }), 'MEM 40% · DISK 71%')
        assert.equal(hostStatusText({ high: false }), '')
    })

    it('names the values at 90% or more', () => {
        assert.deepEqual(highParts({ cpu: 95, memory: 89, disk: 90, high: true }), ['CPU', 'DISK'])
        assert.deepEqual(highParts({ memory: 40, high: false }), [])
    })
})

describe('host list status schedule', () => {
    it('next delay: second sample soon, then 30 s focused / 2 min in the background, rarely when unsupported', () => {
        assert.equal(nextDelay({ hasCpu: false, unsupported: false, failed: false, focused: true }), HOST_STATUS_SECOND_SAMPLE_MS)
        assert.equal(nextDelay({ hasCpu: true, unsupported: false, failed: false, focused: true }), HOST_STATUS_INTERVAL_MS)
        assert.equal(nextDelay({ hasCpu: true, unsupported: false, failed: false, focused: false }), HOST_STATUS_BACKGROUND_MS)
        assert.equal(nextDelay({ hasCpu: false, unsupported: false, failed: true, focused: true }), HOST_STATUS_INTERVAL_MS)
        assert.equal(nextDelay({ hasCpu: false, unsupported: true, failed: false, focused: true }), HOST_STATUS_UNSUPPORTED_MS)
        assert.equal(HOST_STATUS_INTERVAL_MS, 30000)
        assert.ok(HOST_STATUS_BACKGROUND_MS > HOST_STATUS_INTERVAL_MS)
    })

    it('a newly connected host is due at once; MEM/DISK first, CPU from the second sample', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a'], 1000)
        assert.deepEqual(tr.due(1000), ['a'])
        assert.equal(tr.get('a')?.reading, undefined)
        assert.ok(tr.start('a'))
        const first = tr.finish('a', sample({ busy: 100, idle: 900 }), 1500, true)
        assert.equal(first?.text, 'MEM 40% · DISK 71%')
        assert.equal(first?.brief.high, false)
        assert.equal(tr.nextWake(1500), HOST_STATUS_SECOND_SAMPLE_MS)
        assert.deepEqual(tr.due(1500 + HOST_STATUS_SECOND_SAMPLE_MS - 1), [])
        const t2 = 1500 + HOST_STATUS_SECOND_SAMPLE_MS
        assert.deepEqual(tr.due(t2), ['a'])
        tr.start('a')
        // 30 busy of 100 ticks
        const second = tr.finish('a', sample({ busy: 130, idle: 970 }), t2, true)
        assert.equal(second?.text, 'CPU 30% · MEM 40% · DISK 71%')
        assert.equal(tr.nextWake(t2), HOST_STATUS_INTERVAL_MS)
        assert.equal(tr.get('a')?.reading?.time, t2)
    })

    it('never two samples of one host at once', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a', 'b'], 0)
        assert.ok(tr.start('a'))
        assert.equal(tr.start('a'), false, 'still running')
        assert.deepEqual(tr.due(100000), ['b'], 'a running sample is not due again')
        assert.equal(tr.start('unknown'), false)
        // Only b can wake the timer while a is running
        tr.start('b')
        assert.equal(tr.nextWake(0), undefined)
    })

    it('one sample per host per interval with several hosts', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a', 'b'], 0)
        let runs = 0
        for (let now = 0; now <= 120000; now += 1000) {
            for (const id of tr.due(now)) {
                tr.start(id)
                runs++
                tr.finish(id, sample({ busy: now, idle: now }), now, true)
            }
        }
        // per host: 0 s, 2 s (CPU), then 32, 62 and 92 s → 5
        assert.equal(runs, 10)
    })

    it('a 90% value marks the reading high', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a'], 0)
        tr.start('a')
        const r = tr.finish('a', sample({ busy: 1, idle: 1, memUsed: 92, diskUsed: 50 }), 0, true)
        assert.equal(r?.brief.high, true)
        assert.equal(r?.text, 'MEM 92% · DISK 50%')
    })

    it('a disconnected host is forgotten, and a late sample of it is ignored', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a', 'b'], 0)
        tr.start('a')
        assert.deepEqual(tr.sync(['b'], 10), ['a'])
        assert.equal(tr.get('a'), undefined)
        assert.equal(tr.finish('a', sample({ busy: 1, idle: 1 }), 20, true), undefined)
        assert.deepEqual(tr.ids(), ['b'])
        // Connected again: fresh state, due now
        tr.sync(['a', 'b'], 30)
        assert.deepEqual(tr.due(30).sort(), ['a', 'b'])
        assert.deepEqual(tr.sync([], 40).sort(), ['a', 'b'])
        assert.equal(tr.nextWake(40), undefined, 'nothing to wait for')
    })

    it('a failure drops the old numbers and tries again on the next interval (no CPU baseline)', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a'], 0)
        tr.start('a')
        tr.finish('a', sample({ busy: 1, idle: 1 }), 0, true)
        tr.start('a')
        tr.fail('a', LINUX_FAIL, 2000, true)
        assert.deepEqual(tr.get('a'), { error: LINUX_FAIL })
        assert.equal(tr.nextWake(2000), HOST_STATUS_INTERVAL_MS)
        tr.start('a')
        const r = tr.finish('a', sample({ busy: 50, idle: 50 }), 32000, true)
        assert.equal(r?.brief.cpu, undefined, 'the CPU needs two good samples again')
    })

    it('back in focus: a host on the slow background interval is read on the normal one', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a'], 0)
        tr.start('a')
        tr.finish('a', sample({ busy: 1, idle: 1 }), 0, false)
        tr.start('a')
        tr.finish('a', sample({ busy: 2, idle: 2 }), 2000, false)
        assert.equal(tr.nextWake(2000), HOST_STATUS_BACKGROUND_MS)
        tr.focused(5000)
        assert.equal(tr.nextWake(5000), 2000 + HOST_STATUS_INTERVAL_MS - 5000)
        // Long overdue: now
        tr.focused(60000)
        assert.equal(tr.nextWake(60000), 0)
    })

    it('a server without /proc is read rarely', () => {
        const tr = new HostStatusTracker()
        tr.sync(['mac'], 0)
        tr.start('mac')
        const r = tr.finish('mac', parseStatus([STATUS_MARKER, '@@host', 'mac', '@@cpu', '@@mem', '@@df', '@@end'].join('\n')), 0, true)
        assert.equal(r?.status.unsupported, true)
        assert.equal(r?.text, '')
        assert.equal(tr.nextWake(0), HOST_STATUS_UNSUPPORTED_MS)
    })
})

describe('host list status tooltip', () => {
    it('full brief status: CPU, memory used/total, disk mount and %, high values, sampled time', () => {
        const tr = new HostStatusTracker()
        tr.sync(['a'], 0)
        tr.start('a')
        tr.finish('a', sample({ busy: 0, idle: 0, memUsed: 40, diskUsed: 95 }), 0, true)
        assert.deepEqual(statusTooltipLines(tr.get('a')!, '10:00:00'), [
            'CPU: measuring…',
            'Memory: 391 MB / 977 MB (40%)',
            'Disk /: 95% used, 48.8 MB free',
            '90% or more: DISK',
            'Sampled at 10:00:00',
        ])
        tr.start('a')
        tr.finish('a', sample({ busy: 10, idle: 90, memUsed: 40, diskUsed: 50 }), 2000, true)
        const lines = statusTooltipLines(tr.get('a')!, '10:00:02')
        assert.equal(lines[0], 'CPU: 10% of 2 cores')
        assert.ok(!lines.some(l => l.startsWith('90% or more')))
    })

    it('before the first sample, after a failure, and on a server without /proc', () => {
        assert.deepEqual(statusTooltipLines({}, ''), ['Reading the server status…'])
        assert.deepEqual(statusTooltipLines({ error: 'timeout' }, ''), ['Cannot read the server status: timeout'])
        const tr = new HostStatusTracker()
        tr.sync(['mac'], 0)
        tr.start('mac')
        tr.finish('mac', parseStatus([STATUS_MARKER, '@@host', 'mac', '@@end'].join('\n')), 0, true)
        assert.deepEqual(statusTooltipLines(tr.get('mac')!, ''), ['Server status is only available on Linux servers'])
    })
})
