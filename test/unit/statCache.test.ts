import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { StatCache } from '../../src/sftp/statCache'

describe('StatCache (SFTP-17)', () => {
    function cache (ttl = 1000): { c: StatCache<string>, tick: (ms: number) => void } {
        let t = 0
        const c = new StatCache<string>(ttl, () => t)
        return { c, tick: ms => { t += ms } }
    }

    it('expires entries after the TTL', () => {
        const { c, tick } = cache()
        c.setStat('/a', 'A')
        tick(1000)
        assert.equal(c.getStat('/a'), 'A')
        tick(1)
        assert.equal(c.getStat('/a'), undefined)
    })

    it('stores children stats from a listing', () => {
        const { c } = cache()
        c.setDir('/d', [['x', 'X'], ['y', 'Y']])
        assert.deepEqual(c.getDir('/d'), [['x', 'X'], ['y', 'Y']])
        assert.equal(c.getStat('/d/x'), 'X')
        c.setDir('/', [['top', 'T']])
        assert.equal(c.getStat('/top'), 'T')
    })

    it('invalidates the path, everything below it and the parent listing', () => {
        const { c } = cache()
        c.setDir('/d', [['sub', 'S'], ['f', 'F']])
        c.setDir('/d/sub', [['deep', 'D']])
        c.setDir('/dx', [['other', 'O']])
        c.invalidate('/d/sub')
        assert.equal(c.getStat('/d/sub'), undefined)
        assert.equal(c.getDir('/d/sub'), undefined)
        assert.equal(c.getStat('/d/sub/deep'), undefined)
        assert.equal(c.getDir('/d'), undefined, 'parent listing')
        assert.equal(c.getStat('/d/f'), 'F', 'siblings stay')
        assert.equal(c.getStat('/dx/other'), 'O', 'look-alike prefixes stay')
    })

    it('stores nothing when disabled', () => {
        const { c } = cache(0)
        c.setStat('/a', 'A')
        c.setDir('/d', [['x', 'X']])
        assert.equal(c.size, 0)
        assert.equal(c.getStat('/a'), undefined)
    })
})
