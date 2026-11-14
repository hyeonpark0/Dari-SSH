import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { isWritable, parseIdOutput, RemoteIdentity } from '../../src/sftp/writable'

describe('read-only detection (SFTP-14)', () => {
    it('parses id output', () => {
        assert.deepEqual(parseIdOutput('1000\n1000 4 27\n'), { uid: 1000, gids: [1000, 4, 27] })
        assert.deepEqual(parseIdOutput('0\r\n0\r\n'), { uid: 0, gids: [0] })
        assert.equal(parseIdOutput('This service allows sftp connections only.\n'), undefined)
        assert.equal(parseIdOutput(''), undefined)
    })

    const me: RemoteIdentity = { uid: 1000, gids: [1000, 27] }
    const cases: [string, { permissions: number, uid?: number, gid?: number }, RemoteIdentity | undefined, boolean][] = [
        ['owner with u+w', { permissions: 0o644, uid: 1000, gid: 1000 }, me, true],
        ['owner without u+w', { permissions: 0o444, uid: 1000, gid: 1000 }, me, false],
        ['owner: the group bit does not count', { permissions: 0o464, uid: 1000, gid: 27 }, me, false],
        ['group member with g+w', { permissions: 0o664, uid: 0, gid: 27 }, me, true],
        ['group member without g+w', { permissions: 0o646, uid: 0, gid: 27 }, me, false],
        ['other with o+w', { permissions: 0o666, uid: 0, gid: 0 }, me, true],
        ['other without o+w', { permissions: 0o664, uid: 0, gid: 0 }, me, false],
        ['root writes anything', { permissions: 0o444, uid: 5, gid: 5 }, { uid: 0, gids: [0] }, true],
        ['unknown identity: any w bit', { permissions: 0o600, uid: 0, gid: 0 }, undefined, true],
        ['unknown identity: no w bit', { permissions: 0o444, uid: 0, gid: 0 }, undefined, false],
        ['no owner info: any w bit', { permissions: 0o200 }, me, true],
    ]
    for (const [name, stat, who, expected] of cases) {
        it(name, () => assert.equal(isWritable(stat, who), expected))
    }
})
