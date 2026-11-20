import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { harmlessArgs, mustConfirm, runsUnattended, testOnly } from '../../src/core/unattended'

describe('command arguments that skip a confirmation (SEC-26)', () => {
    it('honours confirm: false only in test mode', () => {
        assert.equal(mustConfirm(true, false), false)
        assert.equal(mustConfirm(false, false), true)
        for (const value of [undefined, true, 'false', 0, null]) {
            assert.equal(mustConfirm(true, value), true, String(value))
            assert.equal(mustConfirm(false, value), true, String(value))
        }
    })

    it('runs harmless actions in both modes and the others only in test mode', () => {
        const harmless = ['list', 'report']
        assert.equal(runsUnattended(false, 'list', harmless), true)
        assert.equal(runsUnattended(false, 'report', harmless), true)
        assert.equal(runsUnattended(false, 'delete', harmless), false)
        assert.equal(runsUnattended(false, undefined, harmless), false)
        assert.equal(runsUnattended(false, ['list'], harmless), false)
        assert.equal(runsUnattended(false, 'list', []), false)
        assert.equal(runsUnattended(true, 'delete', harmless), true)
        assert.equal(runsUnattended(true, undefined, []), true)
    })

    it('keeps only the preselecting arguments outside test mode', () => {
        const args = { host: 'web', terminal: 'web (1)', files: ['C:\\x.txt'], folder: 'C:\\Users', onExists: 'replace' as const }
        assert.deepEqual(harmlessArgs(true, args, ['host']), args)
        assert.deepEqual(harmlessArgs(false, args, ['host', 'terminal']), { host: 'web', terminal: 'web (1)' })
        assert.deepEqual(harmlessArgs(false, args, []), {})
        // A key that is allowed but not given stays absent (so `??` defaults still apply)
        assert.equal('paths' in harmlessArgs(false, args as { host: string, paths?: string[] }, ['paths']), false)
    })

    it('does not take keys from the prototype', () => {
        const args = Object.create({ password: 'inherited' }) as { password?: string }
        assert.deepEqual(harmlessArgs(false, args, ['password']), {})
    })

    it('picks the value given in test mode, else the fallback', () => {
        assert.equal(testOnly(true, 'given', 'asked'), 'given')
        assert.equal(testOnly(false, 'given', 'asked'), 'asked')
        assert.equal(testOnly<boolean | undefined>(false, true, undefined), undefined)
    })
})
