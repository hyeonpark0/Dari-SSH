/**
 * DARI-05: the web links found in what a server shows during login (keyboard-interactive).
 */
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { findWebLinks, linkHost, MAX_WEB_LINKS } from '../../src/ssh/webLinks'

describe('findWebLinks (DARI-05)', () => {
    const url = 'https://gmt.example.test/approve/req-7f3a?c=1'

    it('finds the link in GMTerminal\'s approval instructions', () => {
        const text = `Enter the 6-digit code from your authenticator app, or approve this sign-in in your browser:\n    ${url}\nCheck that the page shows the code K7Q2, approve it there, then press Enter here.`
        assert.deepEqual(findWebLinks(text), [url])
    })

    it('stops at text in another script that follows the link directly', () => {
        // "{ $url }에서 승인한 뒤" in the Korean locale
        assert.deepEqual(findWebLinks(`아직 승인되지 않았습니다. ${url}에서 승인한 뒤 Enter를 누르세요.`), [url])
    })

    it('leaves out sentence punctuation and brackets around the link', () => {
        assert.deepEqual(findWebLinks(`Approve at ${url}.`), [url])
        assert.deepEqual(findWebLinks(`(approve at ${url}), then press Enter`), [url])
        assert.deepEqual(findWebLinks(`see "${url}"; then`), [url])
        assert.deepEqual(findWebLinks(`<${url}>`), [url])
        // brackets that belong to the link stay
        assert.deepEqual(findWebLinks('https://en.wikipedia.org/wiki/SSH_(protocol).'), ['https://en.wikipedia.org/wiki/SSH_(protocol)'])
    })

    it('stops at terminal colour codes', () => {
        assert.deepEqual(findWebLinks(`\x1b[1m${url}\x1b[0m`), [url])
    })

    it('offers only http and https, each link once, at most a few', () => {
        assert.deepEqual(findWebLinks('file:///etc/passwd javascript:alert(1) ftp://x/y vscode://kopensource.dari-ssh/connect'), [])
        assert.deepEqual(findWebLinks(`${url} and again ${url}`), [url])
        assert.deepEqual(findWebLinks('HTTP://EXAMPLE.TEST/A'), ['HTTP://EXAMPLE.TEST/A'])
        const many = Array.from({ length: 6 }, (_, i) => `http://h${i}.test/`).join(' ')
        assert.equal(findWebLinks(many).length, MAX_WEB_LINKS)
    })

    it('ignores text that only looks like a link', () => {
        assert.deepEqual(findWebLinks('https:// nothing'), [])
        assert.deepEqual(findWebLinks('xhttps://a.test'), [])
        assert.deepEqual(findWebLinks('no links here'), [])
    })

    it('shows the host the browser opens, not a user name in front of it', () => {
        assert.equal(linkHost('https://bank.test@evil.test/login'), 'evil.test')
        assert.equal(linkHost('http://gmt.example.test:8443/approve'), 'gmt.example.test:8443')
    })
})
