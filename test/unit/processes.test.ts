import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { killScript, parseProcessList, PROCS_MARKER, PROCS_SCRIPT, terminalKillCommand } from '../../src/ssh/processes'

// Stat lines from a real Debian 12 server (account "ops", uid 1001): a busy loop (13), sleep (12),
// root's sshd (9); the script itself is pid 15 and its helpers are its children (16)
const SLEEP = '12 (sleep) S 11 11 11 0 -1 4194560 77 0 0 0 0 0 0 0 20 0 1 0 1185 2560000 346 18446744073709551615 98543851872256'
const SSHD = '9 (sshd) S 1 9 9 0 -1 4194624 69 0 0 0 0 0 0 0 20 0 1 0 1185 15835136 840 18446744073709551615 1 1 0 0'
const busy = (utime: number) => `13 (sh) R 11 11 11 0 -1 4194304 83 0 0 0 ${utime} 0 0 0 20 0 1 0 1185 2654208 394 18446744073709551615`
const SELF = '15 (sh) S 11 11 11 0 -1 4194304 83 0 0 0 1 0 0 0 20 0 1 0 1300 2654208 394 0'
const HELPER = '16 (cat) R 15 11 11 0 -1 4194304 83 0 0 0 0 0 0 0 20 0 1 0 1301 2654208 100 0'
const ZOMBIE = '20 (defunct one) Z 11 11 11 0 -1 4194304 83 0 0 0 3 0 0 0 20 0 1 0 1200 0 0 0'

const sample = (cpu: string, utime: number) => [
    '@@dari-status 1', '@@cpu', cpu, 'cpu0 0 0 0 0 0 0 0 0',
    '@@mem', 'MemTotal:        2000000 kB', 'MemAvailable:    1000000 kB', '@@page', '4096',
    '@@proc', SSHD, SLEEP, busy(utime), SELF, HELPER, ZOMBIE, '@@end',
]

const OUT = [
    'motd', PROCS_MARKER, '@@self 15', '@@uid 1001',
    '@@a', ...sample('cpu  394 0 304 18757 93 0 90 0 0 0', 150),
    '@@b', ...sample('cpu  495 0 304 20262 93 0 92 0 0 0', 250),
    '@@owners', '9 0', '12 1001', '13 1001', '15 1001', '16 1001', '20 1001',
    '@@users', '0 root', '1001 ops',
    '@@cmdlines', '9 sshd: /usr/sbin/sshd [listener] 0 of 10-100 startups ', '12 sleep 300 ', '13 sh -c while :; do :; done ', '15 sh -s ', '16 cat ', '20 ',
    '@@done', '',
].join('\n')

describe('processes', () => {
    it('lists processes busiest first with owner and command line, without the script itself', () => {
        const { uid, processes } = parseProcessList(OUT)
        assert.equal(uid, 1001)
        assert.deepEqual(processes.map(p => [p.pid, p.name, p.user, p.command]), [
            [13, 'sh', 'ops', 'sh -c while :; do :; done'],
            [9, 'sshd', 'root', 'sshd: /usr/sbin/sshd [listener] 0 of 10-100 startups'],
            [12, 'sleep', 'ops', 'sleep 300'],
            [20, 'defunct one', 'ops', ''],
        ])
        const loop = processes[0]
        // 100 ticks of 1 core over 1606 ticks of all (1 core): about 6%
        assert.ok(loop.cpu > 5 && loop.cpu < 7, String(loop.cpu))
        assert.deepEqual([loop.state, loop.ppid, loop.startTicks, loop.memoryBytes], ['R', 11, 1185, 394 * 4096])
        assert.equal(processes[3].state, 'Z')
    })

    it('rejects output without the marker', () => {
        assert.throws(() => parseProcessList('sh: 1: awk: not found'), /unexpected output/)
    })

    it('the list script reads /proc only (no ps options, which differ between GNU and BusyBox)', () => {
        assert.ok(!/\bps\b/.test(PROCS_SCRIPT))
        assert.match(PROCS_SCRIPT, /^sleep 1$/m)
    })

    it('kills only the same process (pid and start time), then waits for it to end', () => {
        const s = killScript(4242, 1185, 'TERM', false)
        assert.match(s, /^same\(\) \{ \[ "\$\(sed 's\/\.\*\) \/\/' \/proc\/4242\/stat 2>\/dev\/null \| cut -d' ' -f20\)" = "1185" \]; \}$/m)
        assert.match(s, /^same \|\| exit 3$/m)
        assert.match(s, /^kill -TERM 4242 \|\| exit 4$/m)
        assert.match(s, /^ {2}zombie && exit 0$/m)
        assert.match(s, /^exit 5$/m)
        assert.match(killScript(4242, 1185, 'KILL', true), /^sudo -n kill -KILL 4242 \|\| exit 4$/m)
        for (const pid of [0, 1, -5, 1.5, NaN]) {
            assert.throws(() => killScript(pid, 1, 'TERM', false), /not a process/)
        }
        assert.equal(terminalKillCommand(4242, 'TERM'), 'sudo kill -TERM 4242')
        assert.throws(() => terminalKillCommand(1, 'KILL'), /not a process/)
    })
})
