import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { applyHostDefaults, newHostId, normalizeProfile } from '../../src/config/profile'

describe('hostDefaults (DATA-04)', () => {
    const defaults = { user: 'deploy', port: 2222, privateKeys: ['~/.ssh/work'], term: 'xterm', onSessionEnd: 'reconnect', host: 'nope', id: 'nope', forwards: [{ type: 'Dynamic', port: 1 }] }

    it('fills only unset fields and only allowed keys', () => {
        const merged = applyHostDefaults({ id: 'a', host: 'h', port: 22 }, defaults) as Record<string, unknown>
        assert.equal(merged.user, 'deploy')
        assert.equal(merged.port, 22, 'the host value wins')
        assert.deepEqual(merged.privateKeys, ['~/.ssh/work'])
        assert.equal(merged.host, 'h')
        assert.equal(merged.id, 'a')
        assert.equal(merged.forwards, undefined, 'forwards are per host')
        const p = normalizeProfile(merged, 'settings').profile!
        assert.equal(p.user, 'deploy')
        assert.equal(p.onSessionEnd, 'reconnect')
    })

    it('ignores missing or invalid defaults', () => {
        const raw = { id: 'a', host: 'h' }
        assert.equal(applyHostDefaults(raw, undefined), raw)
        assert.equal(applyHostDefaults(raw, [1, 2]), raw)
        assert.equal(applyHostDefaults('x', defaults), 'x')
    })
})

describe('readable host ids', () => {
    it('slugs the name and adds a random suffix', () => {
        assert.equal(newHostId('Web Server #1', () => false, () => 'AB12-xyz'), 'web-server-1-ab12')
        assert.equal(newHostId('웹서버', () => false, () => '9f3c'), 'host-9f3c')
        assert.match(newHostId('a'.repeat(60), () => false, () => '0000'), /^a{24}-0000$/)
    })

    it('retries until the id is free', () => {
        const suffixes = ['aaaa', 'bbbb']
        assert.equal(newHostId('db', id => id === 'db-aaaa', () => suffixes.shift()!), 'db-bbbb')
    })

    it('produces URI-safe ids', () => {
        assert.match(newHostId('Ünïcödé / spaces & stuff', () => false, () => '1a2b'), /^[a-z0-9-]+$/)
    })
})
