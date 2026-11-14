import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { allGroups, moveGroup, moveHosts, normalizeGroup, renameGroup } from '../../src/config/groupMove'

const hosts = [
    { id: 'a', group: 'Prod' },
    { id: 'b', group: 'Prod/Web' },
    { id: 'c', group: ' Prod / Web / Edge ' },
    { id: 'd', group: 'Production' },
    { id: 'e' },
]

const asObject = (m: Map<string, string | undefined> | string) => (typeof m === 'string' ? m : Object.fromEntries(m))

describe('moving hosts and groups (UI-10)', () => {
    it('normalizes group paths', () => {
        assert.equal(normalizeGroup(' Prod / Web/ '), 'Prod/Web')
        assert.equal(normalizeGroup(' / '), undefined)
        assert.equal(normalizeGroup(undefined), undefined)
    })

    it('moves hosts, skipping those already there', () => {
        assert.deepEqual(asObject(moveHosts(hosts, ['a', 'e'], 'Prod')), { e: 'Prod' })
        assert.deepEqual(asObject(moveHosts(hosts, ['b'], undefined)), { b: undefined })
        assert.deepEqual(asObject(moveHosts(hosts, ['c'], 'Prod/Web/Edge')), {}, 'only whitespace differs')
    })

    it('moves a group with its sub-groups under another group or to the top', () => {
        assert.deepEqual(asObject(moveGroup(hosts, 'Prod/Web', 'Production')), { b: 'Production/Web', c: 'Production/Web/Edge' })
        assert.deepEqual(asObject(moveGroup(hosts, 'Prod/Web', undefined)), { b: 'Web', c: 'Web/Edge' })
        assert.equal(asObject(moveGroup(hosts, 'Prod', 'Prod/Web')), 'into itself')
        assert.equal(asObject(moveGroup(hosts, 'Prod', 'Prod')), 'into itself')
    })

    it('renames groups without touching look-alike names', () => {
        assert.deepEqual(asObject(renameGroup(hosts, 'Prod', 'Live')), { a: 'Live', b: 'Live/Web', c: 'Live/Web/Edge' })
        assert.deepEqual(asObject(renameGroup(hosts, 'Prod/Web', '')), { b: undefined, c: 'Edge' })
        assert.deepEqual(asObject(renameGroup(hosts, 'Prod', 'Prod')), {})
    })

    it('lists every group including parents', () => {
        assert.deepEqual(allGroups(hosts), ['Prod', 'Prod/Web', 'Prod/Web/Edge', 'Production'])
    })
})
