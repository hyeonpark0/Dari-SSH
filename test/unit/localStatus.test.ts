import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { availableFromVmStat, cpuTimes, sampleLocal, systemRoot } from '../../src/core/localStatus'
import { briefStatus, briefText, summarize } from '../../src/ssh/serverStatus'

describe('status of this PC', () => {
    it('adds up the CPU times of all cores', () => {
        const core = (user: number, idle: number) => ({ model: 'x', speed: 1, times: { user, nice: 0, sys: 10, idle, irq: 0 } })
        assert.deepEqual(cpuTimes([core(100, 800), core(50, 900)]), { total: 1870, idle: 1700 })
        assert.equal(cpuTimes([]), undefined)
    })

    it('macOS: available memory includes inactive, speculative and purgeable pages', () => {
        const out = [
            'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
            'Pages free:                               10000.',
            'Pages active:                            500000.',
            'Pages inactive:                          200000.',
            'Pages speculative:                         5000.',
            'Pages throttled:                              0.',
            'Pages wired down:                        150000.',
            'Pages purgeable:                           1000.',
        ].join('\n')
        assert.equal(availableFromVmStat(out), (10000 + 200000 + 5000 + 1000) * 16384)
        assert.equal(availableFromVmStat(''), undefined)
    })

    it('uses the system drive on Windows and / elsewhere', () => {
        assert.equal(systemRoot('win32', { SystemDrive: 'D:' }), 'D:\\')
        assert.equal(systemRoot('win32', {}), 'C:\\')
        assert.equal(systemRoot('linux', { SystemDrive: 'D:' }), '/')
    })

    it('samples this machine: CPU after two samples, memory and the system disk', async () => {
        const first = await sampleLocal()
        assert.ok(first.cores >= 1 && first.cpu && first.memory && first.memory.total > 0)
        assert.equal(first.disks.length, 1)
        assert.equal(process.platform === 'win32' ? first.load : first.load?.length, process.platform === 'win32' ? undefined : 3)
        // keep a core busy for a moment so the counters move
        const end = Date.now() + 150
        while (Date.now() < end) { /* busy */ }
        const b = briefStatus(summarize(first, await sampleLocal(), 0))
        assert.ok(b.cpu !== undefined && b.cpu >= 0 && b.cpu <= 100, `cpu ${b.cpu}`)
        assert.ok(b.memory !== undefined && b.memory > 0 && b.memory <= 100)
        assert.ok(b.disk !== undefined && b.disk >= 0 && b.disk <= 100)
        assert.match(briefText(b), /^CPU \d+% {2}MEM \d+% {2}DISK \d+%$/)
    })
})
