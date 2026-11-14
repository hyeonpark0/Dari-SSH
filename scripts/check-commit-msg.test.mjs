import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { checkMessage } from './check-commit-msg.mjs'

describe('commit message convention', () => {
    const ok = [
        'feat(sftp): add polling file watcher',
        'fix(transport,ssh): pause proxy socket before handing it to ssh2',
        'refactor!: rename extension to Dari SSH',
        'docs: describe the commit convention\n\nLonger explanation of why.\n\nRefs: #12',
        'chore(release): v0.4.0',
        'feat(ui): add host editor\n\nBREAKING CHANGE: settings moved\n\nCo-Authored-By: Someone <a@b.c>',
        'Merge branch \'main\' into feat/x',
        'Revert "feat(ui): add host editor"',
        'fixup! feat(ui): add host editor',
        'feat(ssh): support agent forwarding\n# comment lines are ignored: 한글\n',
    ]
    for (const msg of ok) {
        it(`accepts ${JSON.stringify(msg.split('\n')[0])}`, () => assert.deepEqual(checkMessage(msg), []))
    }

    const bad = [
        ['add stuff', /header must look like/],
        ['feature(ui): add host editor', /unknown type/],
        ['feat(gui): add host editor', /unknown scope/],
        ['feat(ui): Add host editor', /lowercase/],
        ['feat(ui): add host editor.', /punctuation/],
        ['fix(ssh): fixed timeout', /imperative/],
        ['feat(ui): add host editor\nbody without blank line', /blank line/],
        [`feat(ui): ${'x'.repeat(70)}`, /max 72/],
        ['feat(ui): 호스트 편집기 추가', /English/],
        ['feat(ui): add editor\n\n본문도 영어로', /English/],
    ]
    for (const [msg, re] of bad) {
        it(`rejects ${JSON.stringify(msg.split('\n')[0])}`, () => assert.match(checkMessage(msg).join('\n'), re))
    }
})
