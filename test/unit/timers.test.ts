import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import {
    activatedService, isTimerName, parseListTimers, parseSchedules, parseShow, parseTimerList, serviceFailed, shortTimerName,
    terminalTimerActionCommand, timerActionCommand, timerCatCommand, TIMERS_MARKER, timersScript,
} from '../../src/ssh/timers'

// Output of timersScript captured from Docker (2026-11-16): sshtool-systemd (Debian 12, systemd 252
// as PID 1) with its own timers (apt-daily, dpkg-db-backup, e2scrub_all, fstrim, systemd-tmpfiles-clean)
// plus test timers written at runtime: dari-backup (OnCalendar every minute, Persistent), dari-broken
// (OnBootSec + OnUnitActiveSec, its service exits 3), dari-spare (disabled, never loaded at boot) and
// dari-slow (its service was running). As root, as ops (plain systemctl works without root), as subroot
// through `sudo -n` (sudo wants a password); the same image without systemd as PID 1; Alpine (no systemctl).
const root = path.resolve(__dirname, '../../..')
const fixture = (name: string): string => fs.readFileSync(path.join(root, 'test/fixtures/timers', `${name}.txt`), 'utf8')

describe('timers script', () => {
    it('lists with the header (for the column positions), then the unit files and properties', () => {
        const s = timersScript('systemctl')
        assert.ok(s.includes(`echo '${TIMERS_MARKER}'`))
        assert.ok(s.includes('systemctl list-timers --all --full --no-pager 2>&1'))
        assert.ok(!s.includes('--no-legend --no-pager 2>&1'), 'list-timers keeps its header')
        assert.ok(s.includes('set -f'), 'unit names are not globbed')
        assert.ok(s.includes('-p Id,Description,LoadState,ActiveState,SubState,UnitFileState,Unit,TimersCalendar,TimersMonotonic,Persistent $U'))
        assert.ok(!s.includes('sudo'))
        const sudo = timersScript('sudo -n systemctl')
        assert.equal(sudo.match(/sudo -n systemctl /g)?.length, 5)
    })
})

describe('timer list', () => {
    it('Debian 12 as root: times, schedules, enabled state, the service and how its last run went', () => {
        const l = parseTimerList(fixture('debian12-root'))
        assert.equal(l.uid, 0)
        assert.equal(l.problem, undefined)
        // the failed run first, then systemd's order (next run first), then the timer that is not loaded
        assert.deepEqual(l.timers.map(t => t.unit), [
            'dari-broken.timer', 'dari-backup.timer', 'systemd-tmpfiles-clean.timer', 'apt-daily-upgrade.timer', 'apt-daily.timer',
            'dpkg-db-backup.timer', 'e2scrub_all.timer', 'fstrim.timer', 'dari-spare.timer',
        ])
        const t = (unit: string) => l.timers.find(x => x.unit === unit)!
        assert.deepEqual(t('dari-backup.timer'), {
            unit: 'dari-backup.timer', description: 'Dari test backup every minute', load: 'loaded', active: 'active', sub: 'waiting',
            enabled: 'enabled', activates: 'dari-backup.service', schedules: ['OnCalendar=*-*-* *:*:00'], persistent: true,
            next: 'Mon 2026-11-16 01:29:00 UTC', left: '14s left', last: 'Mon 2026-11-16 01:28:20 UTC', passed: '25s ago',
            service: {
                unit: 'dari-backup.service', description: 'Dari test backup', active: 'inactive', sub: 'dead', result: 'success', status: 0,
                lastStart: 'Mon 2026-11-16 01:28:20 UTC', lastExit: 'Mon 2026-11-16 01:28:20 UTC',
            },
        })
        const broken = t('dari-broken.timer')
        assert.deepEqual(broken.schedules, ['OnBootSec=1min', 'OnUnitActiveSec=10min'])
        assert.deepEqual([broken.passed, broken.persistent], ['3min 40s ago', false])
        assert.deepEqual([broken.service?.active, broken.service?.result, broken.service?.status], ['failed', 'exit-code', 3])
        assert.ok(serviceFailed(broken.service))
        assert.ok(!serviceFailed(t('dari-backup.timer').service))
        // never ran since boot: no last run, no timestamps
        const apt = t('apt-daily.timer')
        assert.deepEqual([apt.next, apt.left, apt.last, apt.passed], ['Mon 2026-11-16 14:57:17 UTC', '13h left', undefined, undefined])
        assert.deepEqual(apt.schedules, ['OnCalendar=*-*-* 06,18:00:00'])
        assert.equal(apt.service?.lastStart, undefined)
        // the condition (not in a container) keeps it inactive: no next run
        const fstrim = t('fstrim.timer')
        assert.deepEqual([fstrim.active, fstrim.sub, fstrim.enabled, fstrim.next, fstrim.left], ['inactive', 'dead', 'enabled', undefined, undefined])
        assert.deepEqual(t('systemd-tmpfiles-clean.timer').schedules, ['OnBootSec=15min', 'OnUnitActiveSec=1d'])
        assert.equal(t('systemd-tmpfiles-clean.timer').enabled, 'static')
        // disabled and not in list-timers: from the unit files and show
        const spare = t('dari-spare.timer')
        assert.deepEqual([spare.active, spare.enabled, spare.next, spare.activates, spare.schedules], [
            'inactive', 'disabled', undefined, 'dari-spare.service', ['OnCalendar=Mon *-*-* 00:00:00'],
        ])
    })

    it('Debian 12 as ops (not root) while a service runs: activating, static timer without a description', () => {
        const l = parseTimerList(fixture('debian12-running'))
        assert.equal(l.uid, 1001)
        const slow = l.timers.find(x => x.unit === 'dari-slow.timer')!
        assert.deepEqual([slow.enabled, slow.left, slow.schedules], ['static', '31min left', ['OnCalendar=*-*-* *:00:00']])
        assert.deepEqual([slow.service?.active, slow.service?.sub, slow.service?.lastStart], ['activating', 'start', 'Mon 2026-11-16 01:28:56 UTC'])
        assert.ok(!serviceFailed(slow.service), 'running is not failing')
        assert.equal(l.timers.find(x => x.unit === 'dari-backup.timer')!.left, '677ms left')
        assert.equal(l.timers.length, 10)
    })

    it('sudo -n that wants a password: failed with sudo\'s message', () => {
        const l = parseTimerList(fixture('debian12-subroot-sudo'))
        assert.deepEqual([l.uid, l.problem, l.error, l.timers.length], [1000, 'failed', 'sudo: a password is required', 0])
    })

    it('no systemctl, or systemd not running', () => {
        assert.equal(parseTimerList(fixture('alpine-missing')).problem, 'missing')
        assert.equal(parseTimerList(fixture('debian12-notrunning')).problem, 'notrunning')
        assert.throws(() => parseTimerList('sh: 1: syntax error'), /unexpected output/)
    })

    it('older systemd (CentOS 7, systemd 219): "n/a" for none, two-column unit files, wider spacing', () => {
        // written after systemd 219's format (not captured: no image with that systemd as PID 1 here)
        const l = parseTimerList([
            TIMERS_MARKER, '@@uid 0', '@@list',
            'NEXT                         LEFT          LAST                         PASSED       UNIT                         ACTIVATES',
            'Tue 2026-11-17 00:00:00 KST  22h left      Mon 2026-11-16 00:00:01 KST  1h 30min ago unbound-anchor.timer          unbound-anchor.service',
            'n/a                          n/a           n/a                          n/a          fstrim.timer                 fstrim.service',
            '', '2 timers listed.', 'Pass --all to see loaded but inactive timers, too.', '@@list-exit 0',
            '@@files', 'fstrim.timer                 disabled', 'unbound-anchor.timer         enabled',
            '@@show', 'Id=unbound-anchor.timer', 'Unit=unbound-anchor.service', 'TimersCalendar={ OnCalendar=*-*-* 00:00:00 ; next_elapse=Tue 2026-11-17 00:00:00 KST }',
            '', '@@services', '@@end',
        ].join('\n'))
        assert.deepEqual(l.timers.map(t => [t.unit, t.next, t.left, t.last, t.passed, t.activates, t.enabled, t.schedules.length]), [
            ['unbound-anchor.timer', 'Tue 2026-11-17 00:00:00 KST', '22h left', 'Mon 2026-11-16 00:00:01 KST', '1h 30min ago', 'unbound-anchor.service', 'enabled', 1],
            ['fstrim.timer', undefined, undefined, undefined, undefined, 'fstrim.service', 'disabled', 0],
        ])
    })

    it('CRLF line ends and no timers at all', () => {
        const l = parseTimerList([TIMERS_MARKER, '@@uid 5', '@@list', 'NEXT LEFT LAST PASSED UNIT ACTIVATES', '', '0 timers listed.', '@@list-exit 0', '@@files', '', '@@show', '', '@@services', '@@end', ''].join('\r\n'))
        assert.deepEqual([l.uid, l.problem, l.timers], [5, undefined, []])
    })
})

describe('timer parsing helpers', () => {
    it('list-timers columns follow the header, extra columns do not matter', () => {
        const rows = parseListTimers([
            'NEXT                        LEFT     LAST PASSED UNIT       ACTIVATES   EXTRA',
            '-                           -        -    -      a.timer    a.service   x y',
            'Mon 2026-11-16 01:39:04 UTC 1h left  -    -      b@1.timer  b@1.service -',
            '-                           -        -    -      not-a-timer x.service  -',
        ])
        assert.deepEqual(rows, [
            { next: undefined, left: undefined, last: undefined, passed: undefined, unit: 'a.timer', activates: 'a.service' },
            { next: 'Mon 2026-11-16 01:39:04 UTC', left: '1h left', last: undefined, passed: undefined, unit: 'b@1.timer', activates: 'b@1.service' },
        ])
        assert.deepEqual(parseListTimers(['Failed to connect to bus']), [])
    })

    it('show blocks: properties in any order, repeated Timers* lines kept', () => {
        const blocks = parseShow(['Id=a.timer', 'TimersMonotonic={ OnBootUSec=1min ; next_elapse=0 }', 'TimersMonotonic={ OnActiveUSec=5s ; next_elapse=0 }', '', 'Description=x=y', 'Id=b.timer'])
        assert.equal(blocks.length, 2)
        assert.equal(blocks[0].get('TimersMonotonic'), '{ OnBootUSec=1min ; next_elapse=0 }\n{ OnActiveUSec=5s ; next_elapse=0 }')
        assert.equal(blocks[1].get('Description'), 'x=y')
    })

    it('schedules as written in unit files', () => {
        assert.deepEqual(parseSchedules('{ OnCalendar=Sun *-*-* 03:10:00 ; next_elapse=Sun 2026-11-22 03:10:00 UTC }', undefined), ['OnCalendar=Sun *-*-* 03:10:00'])
        assert.deepEqual(parseSchedules(
            '{ OnCalendar=*-*-* 06:00:00 ; next_elapse=(null) }\n{ OnCalendar=*-*-* 18:00:00 ; next_elapse=(null) }',
            '{ OnUnitInactiveUSec=1h ; next_elapse=0 }\n{ OnStartupUSec=2min ; next_elapse=0 }',
        ), ['OnCalendar=*-*-* 06:00:00', 'OnCalendar=*-*-* 18:00:00', 'OnStartupSec=2min', 'OnUnitInactiveSec=1h'])
        assert.deepEqual(parseSchedules('', ''), [])
    })

    it('names: timers only, no templates', () => {
        assert.ok(isTimerName('apt-daily.timer'))
        assert.ok(isTimerName('certbot-renew@example.com.timer'))
        assert.ok(!isTimerName('foo@.timer'))
        assert.ok(!isTimerName('apt-daily.service'))
        assert.ok(!isTimerName("x.timer'; rm -rf /; '.timer"))
        assert.equal(shortTimerName('apt-daily.timer'), 'apt-daily')
    })
})

describe('timer commands', () => {
    const timer = parseTimerList(fixture('debian12-root')).timers.find(t => t.unit === 'dari-backup.timer')!

    it('changes the timer through systemctl or sudo -n, quoted', () => {
        assert.equal(timerActionCommand('systemctl', 'stop', 'dari-backup.timer'), "systemctl stop 'dari-backup.timer'")
        assert.equal(timerActionCommand('sudo -n systemctl', 'disable', 'dari-backup.timer'), "sudo -n systemctl disable 'dari-backup.timer'")
        assert.equal(terminalTimerActionCommand('enable', 'dari-backup.timer'), "sudo systemctl enable 'dari-backup.timer'")
        assert.throws(() => timerActionCommand('systemctl', 'start', 'dari-backup.service'), /not a timer/)
        assert.throws(() => terminalTimerActionCommand('start', "a'b.timer"), /not a timer/)
    })

    it('the unit file of the timer and its service together', () => {
        assert.equal(activatedService(timer), 'dari-backup.service')
        assert.equal(timerCatCommand(timer), "systemctl cat --no-pager 'dari-backup.timer' 'dari-backup.service' 2>&1")
        const other = { ...timer, activates: 'backup.target' }
        assert.equal(activatedService(other), '')
        assert.equal(timerCatCommand(other), "systemctl cat --no-pager 'dari-backup.timer' 2>&1")
    })
})
