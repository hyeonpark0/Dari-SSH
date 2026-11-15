import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { buildDiagnostics, LogRing } from '../../src/core/diagnostics'

describe('diagnostics report', () => {
    it('keeps the last log lines', () => {
        const ring = new LogRing(3)
        for (const n of [1, 2, 3, 4]) {
            ring.add('info', `line ${n}`)
        }
        assert.deepEqual(ring.all().map(l => l.replace(/^\S+ /, '')), ['[info] line 2', '[info] line 3', '[info] line 4'])
    })

    it('summarizes hosts without names or addresses', () => {
        const report = buildDiagnostics({
            extension: '0.16.0', vscode: '1.146.0', language: 'ko', os: 'win32 10.0 x64', node: '22.0.0',
            conflicting: ['idevel.vscode-ssh-tool 0.2.1'],
            hosts: [
                { source: 'settings', auth: 'publicKey', jump: true, proxy: false, proxyCommand: false, x11: false, agentForward: false, forwards: 2, algorithms: false },
                { source: 'sshConfig', auth: 'auto', jump: false, proxy: true, proxyCommand: false, x11: true, agentForward: false, forwards: 0, algorithms: true },
            ],
            settings: { verifyHostKeys: true },
            connections: { connected: 1, shellFileMode: 0 },
            log: ['l1'],
        })
        assert.match(report, /2 host\(s\) by source: settings 1, sshConfig 1/)
        assert.match(report, /jump host 1, proxy 1, ProxyCommand 0, X11 1, agent forwarding 0, algorithms 1, forwards 2/)
        assert.match(report, /idevel\.vscode-ssh-tool 0\.2\.1/)
        assert.match(report, /"verifyHostKeys": true/)
    })
})
