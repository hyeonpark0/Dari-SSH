import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { AgentRequest } from '../../src/agent/contract'
import { approvalDetail, DIALOG_DETAIL_LIMIT } from '../../src/agent/approvalDetail'

const request = (r: Partial<AgentRequest>): AgentRequest =>
    ({ client: 'claude-code', tool: 'run_command', access: 'exec', hostId: 'web', summary: 'run "systemctl restart nginx"', ...r })

describe('agent approval dialog detail', () => {
    it('shows the summary, the tool and the whole command', () => {
        assert.deepEqual(approvalDetail(request({ detail: 'systemctl restart nginx' }), undefined), {
            text: 'run "systemctl restart nginx"\nTool: run_command\n\nsystemctl restart nginx',
            full: 'systemctl restart nginx',
            cut: false,
        })
        assert.deepEqual(approvalDetail(request({}), undefined), { text: 'run "systemctl restart nginx"\nTool: run_command', full: '', cut: false })
    })

    it('puts the danger warning first', () => {
        const d = approvalDetail(request({ detail: 'rm -rf /' }), 'deletes files recursively')
        assert.deepEqual(d.text.split('\n'), [
            'Warning: this looks dangerous (deletes files recursively). Read it carefully before you allow it.',
            '',
            'run "systemctl restart nginx"',
            'Tool: run_command',
            '',
            'rm -rf /',
        ])
    })

    it('says where a read goes', () => {
        const d = approvalDetail(request({ access: 'read', tool: 'read_file', summary: 'read /etc/shadow' }), undefined)
        assert.equal(d.text, 'read /etc/shadow\nTool: read_file\n\nWhat it reads goes to the agent and to the AI service it uses.')
    })

    it('cuts a long detail and says how much more there is', () => {
        const long = 'x'.repeat(DIALOG_DETAIL_LIMIT + 25)
        const d = approvalDetail(request({ access: 'write', detail: long }), undefined)
        assert.equal(d.cut, true)
        assert.equal(d.full, long)
        const lines = d.text.split('\n')
        assert.equal(lines[3], 'x'.repeat(DIALOG_DETAIL_LIMIT))
        assert.equal(lines[4], '… 25 more characters. "Show Full Detail" opens all of it.')
        // exactly at the limit: not cut
        assert.equal(approvalDetail(request({ detail: 'y'.repeat(DIALOG_DETAIL_LIMIT) }), undefined).cut, false)
    })

    it('cleans what the agent sent: escapes, bidi overrides, line breaks in the one-line fields', () => {
        const d = approvalDetail(request({
            summary: 'run\n"ls"\u001b[31m',
            tool: 'run\u202e_command',
            detail: 'echo a\r\necho \u001b]0;title\u0007b\u0000',
        }), undefined)
        assert.equal(d.text, 'run "ls"\nTool: run_command\n\necho a\necho b')
        assert.equal(d.full, 'echo a\necho b')
    })

    it('cuts a long summary to one line of 300 characters', () => {
        const d = approvalDetail(request({ summary: 's'.repeat(400) }), undefined)
        assert.equal(d.text.split('\n')[0], `${'s'.repeat(299)}…`)
    })
})
