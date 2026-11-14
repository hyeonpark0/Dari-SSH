import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { promptMatchesUser, SudoPromptDetector } from '../../src/terminal/sudoPrompt'

describe('sudo prompt detection (TERM-25)', () => {
    it('detects the default prompt and the user it asks for', () => {
        const d = new SudoPromptDetector()
        assert.equal(d.feed('$ sudo apt update\r\n'), undefined)
        assert.deepEqual(d.feed('[sudo] password for alice: '), { user: 'alice' })
    })

    it('handles a prompt split across chunks and wrapped in colors', () => {
        const d = new SudoPromptDetector()
        assert.equal(d.feed('\x1b[1m[sudo] pass'), undefined)
        assert.deepEqual(d.feed('word for bob:\x1b[0m '), { user: 'bob' })
    })

    it('accepts translated prompts that keep the [sudo] tag, without a user', () => {
        const d = new SudoPromptDetector()
        assert.deepEqual(d.feed('[sudo] Passwort für carol: '), { user: undefined })
    })

    it('ignores the prompt once more output follows, and text that only mentions sudo', () => {
        const d = new SudoPromptDetector()
        assert.ok(d.feed('[sudo] password for alice: '))
        assert.equal(d.feed('\r\nSorry, try again.\r\n'), undefined)
        assert.equal(new SudoPromptDetector().feed('echo "[sudo] password for x: done"\r\n'), undefined)
        assert.equal(new SudoPromptDetector().feed('Password: '), undefined, 'generic prompts (su, ssh) are not sudo')
    })

    it('starts over after reset', () => {
        const d = new SudoPromptDetector()
        d.feed('[sudo] password for ')
        d.reset()
        assert.equal(d.feed('alice: '), undefined)
    })

    it('offers the saved password only for the login user', () => {
        assert.equal(promptMatchesUser({ user: 'alice' }, 'alice'), true)
        assert.equal(promptMatchesUser({ user: 'root' }, 'alice'), false, 'after su, sudo asks for another user')
        assert.equal(promptMatchesUser({ user: undefined }, 'alice'), true)
        assert.equal(promptMatchesUser({ user: 'alice' }, undefined), false)
    })
})
