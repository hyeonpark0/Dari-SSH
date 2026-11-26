import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BEGIN, END, NOTICES_FILE, bundledPackages, noticesSection, packageInfo, uniqueInfos, withSection } from './third-party-notices.mjs'

describe('THIRD_PARTY_NOTICES.md (SEC-30)', () => {
    it('lists every bundled npm package with its full license text, as generated', async () => {
        const names = await bundledPackages()
        assert.ok(names.includes('ssh2') && names.includes('basic-ftp'), names.join(', '))
        const infos = uniqueInfos(names.map(packageInfo))
        for (const i of infos) {
            assert.ok(i.license && i.license !== 'undefined', `${i.name}: license`)
            assert.ok(i.text.length > 100, `${i.name}: license text`)
        }
        const current = readFileSync(NOTICES_FILE, 'utf8').replace(/\r\n/g, '\n')
        assert.equal(withSection(current, noticesSection(infos)), current, 'run: node scripts/third-party-notices.mjs --write')
    })

    it('reads nested copies from their own folder and lists a release once', async () => {
        const names = await bundledPackages()
        const nested = names.filter(n => n.includes('/node_modules/'))
        for (const n of nested) {
            assert.equal(packageInfo(n).name, n.split('node_modules/').pop())
        }
        const infos = uniqueInfos([{ name: 'a', version: '1' }, { name: 'a', version: '1' }, { name: 'a', version: '2' }])
        assert.deepEqual(infos.map(i => i.version), ['1', '2'])
    })

    it('replaces only the generated part', () => {
        const text = `# T\n\n${BEGIN}\nold\n${END}\n\n## Tabby\n`
        assert.equal(withSection(text, `${BEGIN}\nnew\n${END}`), `# T\n\n${BEGIN}\nnew\n${END}\n\n## Tabby\n`)
        assert.throws(() => withSection('# T\n', 'x'), /markers missing/)
    })
})
