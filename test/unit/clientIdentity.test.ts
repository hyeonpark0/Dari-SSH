/**
 * DARI-03: the client name Dari sends to servers (SSH version string and GMT_CLIENT).
 */
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { CLIENT_ENV_NAME, clientId } from '../../src/ssh/clientId'

/** GMTerminal's `parse_declared` (crates/gmt-proto-ssh/src/command_input.rs) */
function gmtAccepts (value: string): boolean {
    const ok = (s: string | undefined) => s !== undefined && /^[A-Za-z0-9._+-]{1,64}$/.test(s)
    const [name, ...rest] = value.split('/')
    return ok(name) && (rest.length === 0 || (rest.length === 1 && ok(rest[0])))
}

describe('clientId (DARI-03)', () => {
    it('names Dari and its version in the version string and GMT_CLIENT', () => {
        assert.deepEqual(clientId('0.50.2'), { ident: 'Dari_0.50.2', env: { GMT_CLIENT: 'dari/0.50.2' } })
        assert.equal(CLIENT_ENV_NAME, 'GMT_CLIENT')
    })

    it('sends a value GMTerminal accepts, and a version string without minus signs', () => {
        for (const v of ['0.50.2', '1.0.0-beta.1', '2.0.0+build.7']) {
            const id = clientId(v)!
            assert.ok(gmtAccepts(id.env.GMT_CLIENT), id.env.GMT_CLIENT)
            assert.match(id.ident, /^Dari_[A-Za-z0-9._+]+$/)
        }
        assert.equal(clientId('1.0.0-beta.1')!.ident, 'Dari_1.0.0_beta.1')
    })

    it('says nothing for a version it cannot send as is', () => {
        for (const v of ['', 'undefined x', '1.0/2', 'x'.repeat(65), '1.0\r\n']) {
            assert.equal(clientId(v), undefined, JSON.stringify(v))
        }
    })
})
