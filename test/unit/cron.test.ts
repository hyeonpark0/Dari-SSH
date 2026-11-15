import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    CronLine, FIELDS, formatOffset, formatServerTime, isSystemCrontab, nextRuns, parseCronLine, parseField, parseOffset, Schedule, withFinalNewline,
} from '../../src/terminal/cron'

function job (line: string, system = false): Extract<CronLine, { kind: 'job' }> {
    const p = parseCronLine(line, system)
    assert.equal(p.kind, 'job', JSON.stringify(p))
    return p as Extract<CronLine, { kind: 'job' }>
}

const at = (iso: string): number => Date.parse(iso)
const runs = (s: Schedule, fromIso: string, n: number, offset = 0): string[] =>
    nextRuns(s, at(fromIso), n, offset).map(ms => formatServerTime(ms, offset))

describe('cron lines', () => {
    it('reads fields: lists, ranges, steps, names, 7 = Sunday', () => {
        assert.deepEqual(parseField('*/15', FIELDS[0]), [0, 15, 30, 45])
        assert.deepEqual(parseField('1-10/3,30', FIELDS[0]), [1, 4, 7, 10, 30])
        assert.deepEqual(parseField('5/20', FIELDS[0]), [5, 25, 45], '"5/20" = from 5 to the end')
        assert.deepEqual(parseField('jan-mar,DEC', FIELDS[3]), [1, 2, 3, 12])
        assert.deepEqual(parseField('mon-fri', FIELDS[4]), [1, 2, 3, 4, 5])
        assert.deepEqual(parseField('5-7', FIELDS[4]), [0, 5, 6])
        assert.deepEqual(parseField('*', FIELDS[4]), [0, 1, 2, 3, 4, 5, 6])
        assert.deepEqual(parseField('60', FIELDS[0]), { code: 'range', field: 'minute', value: '60', min: 0, max: 59 })
        assert.equal((parseField('*/0', FIELDS[1]) as { code: string }).code, 'step')
        assert.equal((parseField('mon-xyz', FIELDS[4]) as { code: string }).code, 'syntax')
        assert.equal((parseField('10-5', FIELDS[1]) as { code: string }).code, 'syntax')
    })

    it('tells comments, settings, shortcuts and jobs apart (tabs too, like BusyBox files)', () => {
        assert.equal(parseCronLine('  # note').kind, 'comment')
        assert.equal(parseCronLine('').kind, 'blank')
        assert.deepEqual(parseCronLine('MAILTO = ops@example.com'), { kind: 'env', name: 'MAILTO' })
        assert.deepEqual(parseCronLine('@reboot /opt/app/start.sh'), { kind: 'reboot', command: '/opt/app/start.sh', user: undefined })
        const daily = job('@daily  run-parts /etc/periodic/daily')
        assert.deepEqual([daily.shortcut, daily.schedule.raw.join(' '), daily.command], ['@daily', '0 0 * * *', 'run-parts /etc/periodic/daily'])
        const busybox = job('*/15\t*\t*\t*\t*\trun-parts /etc/periodic/15min')
        assert.equal(busybox.command, 'run-parts /etc/periodic/15min')
        assert.equal(job('0 3 * * * tar czf /b/$(date +\\%F).tgz /etc  # nightly').command, 'tar czf /b/$(date +\\%F).tgz /etc  # nightly')
    })

    it('points at the wrong part of a line', () => {
        const line = '0 25 * * * echo'
        assert.deepEqual(parseCronLine(line), { kind: 'invalid', error: { code: 'range', field: 'hour', value: '25', min: 0, max: 23, start: 2, end: 4 } })
        assert.equal((parseCronLine('0 3 * *') as { error: { code: string } }).error.code, 'fields')
        assert.equal((parseCronLine('0 3 * * *') as { error: { code: string } }).error.code, 'nocommand')
        assert.equal((parseCronLine('@sometimes echo') as { error: { code: string } }).error.code, 'shortcut')
    })

    it('system crontabs have a user column', () => {
        assert.ok(isSystemCrontab('/etc/crontab'))
        assert.ok(isSystemCrontab('/etc/cron.d/certbot'))
        assert.ok(!isSystemCrontab('/var/spool/cron/crontabs/root'))
        const j = job('17 * * * * root cd / && run-parts --report /etc/cron.hourly', true)
        assert.deepEqual([j.user, j.command], ['root', 'cd / && run-parts --report /etc/cron.hourly'])
        assert.equal((parseCronLine('17 * * * * root', true) as { error: { code: string } }).error.code, 'nocommand')
        assert.deepEqual(parseCronLine('@reboot root /usr/bin/x', true), { kind: 'reboot', command: '/usr/bin/x', user: 'root' })
    })
})

describe('next runs', () => {
    it('daily at 03:00 in the server time (UTC+9)', () => {
        const s = job('0 3 * * * x').schedule
        // 2026-11-16 12:00 UTC = 21:00 in Seoul: next 03:00 Seoul is 2026-11-17 03:00
        assert.deepEqual(runs(s, '2026-11-16T12:00:00Z', 2, 540), ['2026-11-17 03:00', '2026-11-18 03:00'])
        assert.equal(new Date(nextRuns(s, at('2026-11-16T12:00:00Z'), 1, 540)[0]).toISOString(), '2026-11-16T18:00:00.000Z')
    })

    it('starts after the current minute and walks minutes, hours and months', () => {
        assert.deepEqual(runs(job('*/20 * * * * x').schedule, '2026-11-16T10:20:30Z', 3), ['2026-11-16 10:40', '2026-11-16 11:00', '2026-11-16 11:20'])
        assert.deepEqual(runs(job('30 23 31 * * x').schedule, '2026-11-01T00:00:00Z', 2), ['2026-12-31 23:30', '2027-01-31 23:30'])
    })

    it('day of month OR day of week when both are set (cron rule), AND when one is *', () => {
        // the 1st, or any Monday: Nov 2026 Mondays are 16, 23, 30; then Dec 1
        assert.deepEqual(runs(job('0 9 1 * mon x').schedule, '2026-11-16T10:00:00Z', 4), ['2026-11-23 09:00', '2026-11-30 09:00', '2026-12-01 09:00', '2026-12-07 09:00'])
        assert.deepEqual(runs(job('0 9 * * 7 x').schedule, '2026-11-16T00:00:00Z', 1), ['2026-11-22 09:00'], 'Sunday as 7')
    })

    it('29 February comes every four years; 31 February never', () => {
        assert.deepEqual(runs(job('0 0 29 2 * x').schedule, '2026-11-16T00:00:00Z', 1), ['2028-02-29 00:00'])
        assert.deepEqual(nextRuns(job('0 0 31 2 * x').schedule, at('2026-11-16T00:00:00Z'), 1), [])
    })

    it('offsets and the final newline', () => {
        assert.equal(parseOffset('+0900'), 540)
        assert.equal(parseOffset('-0330'), -210)
        assert.equal(parseOffset('garbage'), undefined)
        assert.equal(formatOffset(540), 'UTC+09:00')
        assert.equal(formatOffset(-210), 'UTC-03:30')
        assert.equal(withFinalNewline('a\r\nb'), 'a\nb\n')
        assert.equal(withFinalNewline('a\n'), 'a\n')
        assert.equal(withFinalNewline(''), '')
    })
})
