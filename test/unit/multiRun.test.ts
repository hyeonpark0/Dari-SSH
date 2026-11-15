import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { formatRunReport, HostRunResult } from '../../src/ssh/multiRun'

const labels = { title: 'Command on 3 host(s)', ok: 'done', failed: 'could not run', cancelled: 'cancelled', exitCode: 'exit code', noOutput: '(no output)', truncated: '(cut)', stderr: 'stderr' }
const base = { stderr: '', ms: 1200, truncated: false }

describe('multi-host run report', () => {
    const results: HostRunResult[] = [
        { ...base, host: 'web-1', target: 'deploy@web-1', code: 0, stdout: 'up 3 days\n' },
        { ...base, host: 'web-2', target: 'deploy@web-2', code: 2, stdout: '', stderr: 'df: /x: No such file\n' },
        { ...base, host: 'db', target: 'db', code: null, stdout: '', error: 'Authentication failed' },
    ]
    const report = formatRunReport('uptime', results, labels, new Date(2026, 10, 15, 12, 0, 0))

    it('puts failures first and summarizes', () => {
        assert.match(report, /✔ 1 · ✘ 2/)
        const order = ['## web-2', '## db', '## web-1'].map(h => report.indexOf(h))
        assert.deepEqual([...order].sort((a, b) => a - b), order)
        assert.match(report, /## web-2 — ✘ exit code 2 \(1\.2s\)/)
        assert.match(report, /## db — ✘ could not run/)
        assert.match(report, /\*\*stderr\*\*/)
    })

    it('fences output safely and strips colors', () => {
        const r = formatRunReport('x', [{ ...base, host: 'h', target: 'h', code: 0, stdout: 'a ``` b \x1b[31mred\x1b[0m' }], labels)
        assert.match(r, /````\na ``` b red\n````/)
        assert.match(formatRunReport('x', [{ ...base, host: 'h', target: 'h', code: 0, stdout: '' }], labels), /_\(no output\)_/)
    })
})
