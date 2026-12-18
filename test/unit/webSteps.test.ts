import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { classifyStepResults } from '../../src/ssh/webSteps'

const PASSWORD = 'sudo: a password is required'
const DENIED = 'ops is not in the sudoers file.  This incident will be reported.'

describe('classifyStepResults', () => {
    it('all steps ran and the last passed: ok, reloaded when a reload passed', () => {
        const steps = [{ name: 'test', code: 0, output: 'syntax is ok' }, { name: 'reload', code: 0, output: '' }]
        assert.deepEqual(classifyStepResults(steps, 2, 1000, 'x'), { ok: true, steps, reloaded: true })
        assert.deepEqual(classifyStepResults(steps.slice(0, 1), 1, 1000, 'x'), { ok: true, steps: steps.slice(0, 1), reloaded: false })
    })

    it('no step reported anything: failed with the given message', () => {
        assert.deepEqual(classifyStepResults([], 2, 1000, 'exit code 2'), { ok: false, problem: 'failed', message: 'exit code 2', steps: [], reloaded: false })
    })

    it('sudo wants a password or is not allowed (not as root)', () => {
        const password = [{ name: 'test', code: 1, output: PASSWORD }]
        assert.deepEqual(classifyStepResults(password, 2, 1000, 'x'), { ok: false, problem: 'password', message: PASSWORD, steps: password, reloaded: false })
        const denied = [{ name: 'test', code: 1, output: DENIED }]
        assert.equal(classifyStepResults(denied, 2, 1000, 'x').problem, 'denied')
        assert.equal(classifyStepResults([{ name: 'reload', code: 127, output: 'sh: sudo: not found' }], 2, 1000, 'x').problem, 'denied')
        // As root there is no sudo: the same text is the step's own failure
        assert.equal(classifyStepResults(password, 2, 0, 'x').problem, 'test')
    })

    it('a failed config test is "test", any other failed step "failed"', () => {
        const test = [{ name: 'enable', code: 0, output: '' }, { name: 'test', code: 1, output: 'emerg: unknown directive' }]
        assert.deepEqual(classifyStepResults(test, 2, 1000, 'x'), { ok: false, problem: 'test', message: 'emerg: unknown directive', steps: test, reloaded: false })
        const reload = [{ name: 'test', code: 0, output: '' }, { name: 'reload', code: 1, output: 'Job failed' }]
        assert.deepEqual(classifyStepResults(reload, 2, 1000, 'x'), { ok: false, problem: 'failed', message: 'Job failed', steps: reload, reloaded: false })
    })

    it('stopped early after passing steps: classified by the last one that ran', () => {
        const partial = [{ name: 'test', code: 0, output: '' }]
        assert.deepEqual(classifyStepResults(partial, 2, 1000, 'x'), { ok: false, problem: 'test', message: '', steps: partial, reloaded: false })
    })
})
