/**
 * What came of the root steps of a web server action (config test, reload, enabling a site…), from
 * the results `parseActionOutput` read. No `vscode` import: unit-tested in plain Node.
 */
import { classifySudoError } from './systemd'
import type { StepResult } from './webServer'

export interface WebActionResult {
    ok: boolean
    /**
     * password: sudo wants one (a terminal was offered); denied: this account may not use sudo for it;
     * test: the config test failed (nothing was reloaded); failed: another step failed
     */
    problem?: 'password' | 'denied' | 'test' | 'failed'
    message?: string
    steps: StepResult[]
    reloaded: boolean
}

/**
 * Classifies the results of `stepCount` steps run as account `uid` (the script stops at the first
 * failure). `noResult` is the message when no step reported anything (the script's stderr or exit code).
 */
export function classifyStepResults (results: StepResult[], stepCount: number, uid: number, noResult: string): WebActionResult {
    const reloaded = results.some(x => x.name === 'reload' && x.code === 0)
    const last = results[results.length - 1]
    if (results.length === stepCount && last.code === 0) {
        return { ok: true, steps: results, reloaded }
    }
    if (!last) {
        return { ok: false, problem: 'failed', message: noResult, steps: results, reloaded }
    }
    const sudo = uid !== 0 ? classifySudoError(last.code, last.output) : 'other'
    if (sudo === 'password') {
        return { ok: false, problem: 'password', message: last.output, steps: results, reloaded }
    }
    if (sudo === 'denied' || sudo === 'missing') {
        return { ok: false, problem: 'denied', message: last.output, steps: results, reloaded }
    }
    return { ok: false, problem: last.name === 'test' ? 'test' : 'failed', message: last.output, steps: results, reloaded }
}
