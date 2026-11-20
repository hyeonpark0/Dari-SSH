import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { hostToForm } from '../../src/config/hostForm'
import { resolveUsername } from '../../src/config/profile'
import { authProfilePasswordKey, hostPasswordKey, hostPasswordTarget, passwordChange, passwordKey, staleSecretAction } from '../../src/config/secrets'

const resolve = (env: NodeJS.ProcessEnv) => (u: string | undefined) => resolveUsername(u, env)

describe('host editor password field: where it is saved (SEC-14)', () => {
    it('uses user@host:port, the key the connection reads', () => {
        const p = { host: 'web', port: 2222, user: 'deploy' }
        const target = hostPasswordTarget(p, resolve({}))
        assert.deepEqual(target, { key: passwordKey('deploy', 'web', 2222), user: 'deploy' })
        assert.equal(target?.key, hostPasswordKey(p, 'deploy'))
    })

    it('expands environment variables in the user name', () => {
        assert.equal(hostPasswordTarget({ host: 'web', port: 22, user: '$USER' }, resolve({ USER: 'alice' }))?.key, passwordKey('alice', 'web', 22))
    })

    it('has no key without a user name: the user is asked when connecting', () => {
        assert.equal(hostPasswordTarget({ host: 'web', port: 22 }, resolve({})), undefined)
        assert.equal(hostPasswordTarget({ host: 'web', port: 22, user: '$NOPE' }, resolve({})), undefined)
    })

    it('uses the authentication profile key when the host shares the profile password', () => {
        const p = { host: 'web', port: 22, authProfile: 'ops', authProfilePassword: true, authProfileName: 'Ops login' }
        assert.deepEqual(hostPasswordTarget(p, resolve({})), { key: authProfilePasswordKey('ops'), user: '', authProfileName: 'Ops login' })
        assert.deepEqual(hostPasswordTarget({ ...p, user: 'deploy' }, resolve({}))?.key, authProfilePasswordKey('ops'))
    })

    it('keeps a host with its own user on its own key, even with a profile', () => {
        const p = { host: 'web', port: 22, user: 'root', authProfile: 'ops', authProfilePassword: false, authProfileName: 'Ops login' }
        assert.deepEqual(hostPasswordTarget(p, resolve({})), { key: passwordKey('root', 'web', 22), user: 'root' })
    })
})

describe('host editor password field: what saving does (SEC-14)', () => {
    it('leaves the saved password alone when the field was not touched', () => {
        assert.equal(passwordChange(undefined, true), 'keep')
        assert.equal(passwordChange(undefined, false), 'keep')
    })

    it('saves a typed password', () => {
        assert.equal(passwordChange('s3cret', false), 'set')
        assert.equal(passwordChange('s3cret', true), 'set')
        assert.equal(passwordChange(' ', true), 'set', 'spaces are part of a password')
    })

    it('deletes the saved password when the field is emptied', () => {
        assert.equal(passwordChange('', true), 'delete')
        assert.equal(passwordChange('', false), 'keep')
    })

    it('never puts a password into the form the page gets', () => {
        const form = hostToForm({ id: 'h', host: 'web', user: 'deploy', password: 'from-an-old-import' })
        assert.ok(!JSON.stringify(form).includes('from-an-old-import'))
        assert.ok(!('password' in form))
    })
})

describe('saved passwords left behind (SEC-38)', () => {
    const oldKey = passwordKey('deploy', 'web', 22)
    const newKey = passwordKey('deploy', 'web', 2222)

    it('moves the password with the host, or drops one nothing uses any more', () => {
        assert.equal(staleSecretAction({ oldKey, newKey, oldSaved: true, newSaved: false, usedElsewhere: false }), 'move')
        assert.equal(staleSecretAction({ oldKey, newKey, oldSaved: true, newSaved: true, usedElsewhere: false }), 'drop')
        assert.equal(staleSecretAction({ oldKey, oldSaved: true, newSaved: false, usedElsewhere: false }), 'drop', 'host removed')
        assert.equal(staleSecretAction({ oldKey, newKey: authProfilePasswordKey('team'), oldSaved: true, newSaved: false, usedElsewhere: false }), 'drop', 'never moved into a profile')
    })

    it('keeps it when unchanged, unsaved, used by another host or owned by a profile', () => {
        assert.equal(staleSecretAction({ oldKey, newKey: oldKey, oldSaved: true, newSaved: true, usedElsewhere: false }), 'keep')
        assert.equal(staleSecretAction({ oldKey, newKey, oldSaved: false, newSaved: false, usedElsewhere: false }), 'keep')
        assert.equal(staleSecretAction({ oldKey, newKey, oldSaved: true, newSaved: false, usedElsewhere: true }), 'keep')
        assert.equal(staleSecretAction({ oldKey: authProfilePasswordKey('team'), newKey, oldSaved: true, newSaved: false, usedElsewhere: false }), 'keep')
        assert.equal(staleSecretAction({ newKey, oldSaved: false, newSaved: false, usedElsewhere: false }), 'keep')
    })

    it('finds the password of a $USER host under the resolved name', () => {
        const target = hostPasswordTarget({ host: 'web', port: 22, user: '$USER' }, resolve({ USER: 'alice' }))
        assert.equal(target?.key, passwordKey('alice', 'web', 22))
    })
})
