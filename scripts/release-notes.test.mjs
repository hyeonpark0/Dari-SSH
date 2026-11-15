import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { changelogSection } from './release-notes.mjs'

describe('release notes from CHANGELOG.md (PKG-06)', () => {
    const log = '# Changelog\n\n## 1.2.0\n\n- new thing\n- other\n\n## 1.1.0 — MVP\n\n- first\n'

    it('returns the section of a version', () => {
        assert.equal(changelogSection(log, '1.2.0'), '- new thing\n- other')
        assert.equal(changelogSection(log, '1.1.0'), '- first')
        assert.equal(changelogSection(log, '9.9.9'), undefined)
        assert.equal(changelogSection(log, '1.2'), undefined, 'no prefix matches')
    })

    it('finds the current version in the real changelog', () => {
        const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
        assert.ok(changelogSection(readFileSync('CHANGELOG.md', 'utf8'), pkg.version))
    })
})
