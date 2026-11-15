import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { fillPlaceholders, moveItem, parseSnippets, placeholders, snippetsFor, snippetToSetting } from '../../src/terminal/snippets'

describe('snippets', () => {
    it('reads the setting, skipping invalid entries', () => {
        assert.deepEqual(parseSnippets([
            { name: ' Logs ', command: 'tail -f x' },
            { name: 'No command' },
            { command: 'no name' },
            { name: 'Type only', command: 'ls', enter: false, hosts: ['web', 3] },
            'junk',
        ]), [
            { name: 'Logs', command: 'tail -f x', description: undefined, hosts: undefined, enter: true },
            { name: 'Type only', command: 'ls', description: undefined, hosts: ['web'], enter: false },
        ])
    })

    it('finds and fills placeholders', () => {
        const cmd = 'grep {{pattern}} {{file:/var/log/syslog}} | head -{{lines:20}} # {{pattern}}'
        assert.deepEqual(placeholders(cmd), [{ label: 'pattern', default: undefined }, { label: 'file', default: '/var/log/syslog' }, { label: 'lines', default: '20' }])
        assert.equal(fillPlaceholders(cmd, { pattern: 'err', file: '/tmp/a', lines: '5' }), 'grep err /tmp/a | head -5 # err')
        assert.deepEqual(placeholders('echo ${HOME} {x}'), [], 'shell syntax is not a placeholder')
    })

    it('filters by host name, id or group', () => {
        const s = parseSnippets([
            { name: 'all', command: 'a' },
            { name: 'web', command: 'b', hosts: ['web-1'] },
            { name: 'prod', command: 'c', hosts: ['Prod'] },
            { name: 'id', command: 'd', hosts: ['db-9f3c'] },
        ])
        const names = (host: { id: string, name: string, group?: string }) => snippetsFor(s, host).map(x => x.name)
        assert.deepEqual(names({ id: 'web-1-ab12', name: 'web-1', group: 'Prod/Web' }), ['all', 'web', 'prod'])
        assert.deepEqual(names({ id: 'db-9f3c', name: 'db', group: 'Production' }), ['all', 'id'], 'Prod must not match Production')
        assert.equal(snippetsFor(s, undefined).length, 4)
    })

    it('writes short settings entries', () => {
        assert.deepEqual(snippetToSetting({ name: ' Logs ', command: 'ls', enter: true, hosts: [], description: ' ' }), { name: 'Logs', command: 'ls' })
        assert.deepEqual(snippetToSetting({ name: 'x', command: 'cd /', enter: false, hosts: ['web'], description: 'go' }), { name: 'x', command: 'cd /', description: 'go', hosts: ['web'], enter: false })
    })

    it('reorders entries for drag and drop', () => {
        assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 0, 2), ['b', 'a', 'c', 'd'], 'dropped onto c: before c')
        assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 3, 1), ['a', 'd', 'b', 'c'])
        assert.deepEqual(moveItem(['a', 'b', 'c'], 0, 3), ['b', 'c', 'a'], 'dropped below the list: last')
    })
})
