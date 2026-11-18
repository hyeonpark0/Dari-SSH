import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    allGroups, applyGroupChanges, checkNewGroup, deleteGroup, moveGroup, moveHosts, moveSavedGroups, normalizeGroup, pruneSavedGroups,
    renameGroup, renameSavedGroups, savedChildNames,
} from '../../src/config/groupMove'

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

describe('empty groups (UI-40)', () => {
    const saved = ['Lab', 'Prod/Db', 'Stage/Api/v2']

    it('lists saved groups with their parents next to the hosts\' groups', () => {
        assert.deepEqual(allGroups(hosts, saved), ['Lab', 'Prod', 'Prod/Db', 'Prod/Web', 'Prod/Web/Edge', 'Production', 'Stage', 'Stage/Api', 'Stage/Api/v2'])
    })

    it('finds the saved groups directly below a group', () => {
        assert.deepEqual(savedChildNames(saved, undefined).sort(), ['Lab', 'Prod', 'Stage'])
        assert.deepEqual(savedChildNames(saved, 'Prod'), ['Db'])
        assert.deepEqual(savedChildNames(saved, 'Stage'), ['Api'])
        assert.deepEqual(savedChildNames(saved, 'Stage/Api'), ['v2'])
        assert.deepEqual(savedChildNames(saved, 'Lab'), [])
        assert.deepEqual(savedChildNames(saved, 'Pro'), [], 'not a look-alike prefix')
    })

    it('checks new group names: not empty, no slash at either end, no duplicates', () => {
        const existing = allGroups(hosts, saved)
        assert.deepEqual(checkNewGroup(undefined, 'Test', existing), { path: 'Test' })
        assert.deepEqual(checkNewGroup('Prod', ' Cache ', existing), { path: 'Prod/Cache' })
        assert.deepEqual(checkNewGroup('Prod', 'Cache/Redis', existing), { path: 'Prod/Cache/Redis' }, 'a path makes sub-groups')
        assert.deepEqual(checkNewGroup(undefined, '  ', existing), { problem: 'empty' })
        assert.deepEqual(checkNewGroup(undefined, '/Test', existing), { problem: 'slash' })
        assert.deepEqual(checkNewGroup(undefined, 'Test/', existing), { problem: 'slash' })
        assert.deepEqual(checkNewGroup(undefined, 'A//B', existing), { problem: 'slash' })
        assert.deepEqual(checkNewGroup(undefined, 'A/ /B', existing), { problem: 'slash' })
        assert.deepEqual(checkNewGroup('Prod', 'Web', existing), { problem: 'exists' }, 'a group of hosts')
        assert.deepEqual(checkNewGroup(undefined, 'Lab', existing), { problem: 'exists' }, 'a saved group')
        assert.deepEqual(checkNewGroup(undefined, 'Stage', existing), { problem: 'exists' }, 'the parent of a saved group')
        assert.deepEqual(checkNewGroup(undefined, 'Prod / Web', existing), { problem: 'exists' }, 'spaces around parts do not count')
    })

    it('drops saved groups once a host is in them or below, and duplicates', () => {
        assert.deepEqual(pruneSavedGroups(hosts, ['Lab', ' Lab ', 'Prod', 'Prod/Web/Edge', 'Prod/Db', '', 'Production/Old']), ['Lab', 'Prod/Db', 'Production/Old'])
        const moved = applyGroupChanges(hosts, moveHosts(hosts, ['e'], 'Lab'))
        assert.deepEqual(pruneSavedGroups(moved, saved), ['Prod/Db', 'Stage/Api/v2'], 'a host moved in: a normal group now')
    })

    it('renames and moves saved groups with their sub-groups', () => {
        assert.deepEqual(renameSavedGroups(saved, 'Stage', 'Test'), ['Lab', 'Prod/Db', 'Test/Api/v2'])
        assert.deepEqual(renameSavedGroups(saved, 'Stage/Api', ''), ['Lab', 'Prod/Db', 'v2'])
        assert.deepEqual(renameSavedGroups(saved, 'Lab', ''), ['Prod/Db', 'Stage/Api/v2'])
        assert.deepEqual(renameSavedGroups(saved, 'Pro', 'X'), saved, 'not a look-alike prefix')
        assert.deepEqual(moveSavedGroups(saved, 'Lab', 'Prod'), ['Prod/Lab', 'Prod/Db', 'Stage/Api/v2'])
        assert.deepEqual(moveSavedGroups(saved, 'Stage/Api', undefined), ['Lab', 'Prod/Db', 'Api/v2'])
        assert.equal(moveSavedGroups(saved, 'Stage', 'Stage/Api'), 'into itself')
    })

    it('deletes an empty group and keeps its parent', () => {
        const d = deleteGroup(hosts, saved, 'Stage/Api/v2')
        assert.deepEqual([d.changes.size, d.saved, d.parent], [0, ['Lab', 'Prod/Db', 'Stage/Api'], 'Stage/Api'])
        const top = deleteGroup(hosts, saved, 'Lab')
        assert.deepEqual([top.changes.size, top.saved, top.parent], [0, ['Prod/Db', 'Stage/Api/v2'], undefined])
        const parentOnly = deleteGroup(hosts, saved, 'Stage')
        assert.deepEqual(parentOnly.saved, ['Api/v2', 'Lab', 'Prod/Db'], 'its empty sub-groups move up')
    })

    it('deletes a group with hosts by moving them (and sub-groups) up one level', () => {
        const d = deleteGroup(hosts, ['Prod/Web/Empty'], 'Prod/Web')
        assert.deepEqual(asObject(d.changes), { b: 'Prod', c: 'Prod/Edge' })
        assert.deepEqual([d.saved, d.parent], [['Prod/Empty'], 'Prod'])
        const top = deleteGroup(hosts, ['Prod'], 'Prod')
        assert.deepEqual(asObject(top.changes), { a: undefined, b: 'Web', c: 'Web/Edge' })
        assert.deepEqual(top.saved, [], 'the deleted group is not kept')
    })
})
