import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    applyAuthProfile, checkAuthProfileName, detachAuthProfile, hostsUsingAuthProfile, loadHostEntry, normalizeAuthProfiles, patchAuthProfileEntry,
} from '../../src/config/authProfiles'
import { formToPatch, hostToForm } from '../../src/config/hostForm'
import { authProfilePasswordKey, hostPasswordKey, passwordKey } from '../../src/config/secrets'
import { buildSshConfigExport } from '../../src/config/sshConfigExport'

const ops = { id: 'ops', name: 'Ops', user: 'deploy', auth: 'publicKey', privateKeys: ['~/.ssh/ops'], agentForward: true }

describe('authentication profiles: the list (DATA-28)', () => {
    it('reads valid entries and reports bad ones', () => {
        const r = normalizeAuthProfiles([
            ops,
            { id: 'ops', name: 'Again' },
            { name: 'No id' },
            { id: 'bad', name: 'Bad', auth: 'telepathy' },
            'text',
            { id: 'twin', name: 'ops' },
            { id: 'bare' },
        ])
        assert.deepEqual(r.profiles.map(p => p.id), ['ops', 'twin', 'bare'])
        assert.deepEqual(r.profiles[0], { id: 'ops', name: 'Ops', user: 'deploy', auth: 'publicKey', privateKeys: ['~/.ssh/ops'], agentForward: true })
        assert.deepEqual(r.profiles[2], { id: 'bare', name: 'bare', user: undefined, auth: undefined, privateKeys: undefined, agentForward: undefined })
        assert.equal(r.errors.length, 5)
        assert.match(r.errors[0], /#2.*ops/)
        assert.match(r.errors[2], /telepathy/)
        assert.match(r.errors[4], /#6.*ops/, 'a repeated name (any case) is reported but kept')
    })

    it('accepts no setting and refuses a non-list', () => {
        assert.deepEqual(normalizeAuthProfiles(undefined), { profiles: [], errors: [] })
        assert.equal(normalizeAuthProfiles({ id: 'x' }).errors.length, 1)
    })

    it('checks names for the editor', () => {
        const list = normalizeAuthProfiles([ops]).profiles
        assert.ok(checkAuthProfileName('  ', list))
        assert.ok(checkAuthProfileName('OPS', list))
        assert.equal(checkAuthProfileName('OPS', list, 'ops'), undefined, 'renaming a profile to itself')
        assert.equal(checkAuthProfileName('Admin', list), undefined)
    })

    it('patches an entry: empty values remove the key, the id stays', () => {
        assert.deepEqual(patchAuthProfileEntry({ id: 'a', name: 'A', user: 'u', privateKeys: ['k'] }, { id: 'b', user: '', privateKeys: [], auth: 'agent' }),
            { id: 'a', name: 'A', auth: 'agent' })
    })
})

describe('authentication profiles: merge order (DATA-28)', () => {
    const profiles = normalizeAuthProfiles([ops, { id: 'nouser', name: 'Keys only', privateKeys: ['~/.ssh/shared'] }]).profiles
    const defaults = { user: 'fallback', port: 2200, auth: 'password', privateKeys: ['~/.ssh/default'], keepaliveInterval: 1000 }

    it('built-in defaults <- hostDefaults <- auth profile <- host', () => {
        const r = loadHostEntry({ id: 'a', host: 'h', authProfile: 'ops', privateKeys: ['~/.ssh/mine'] }, defaults, profiles)
        const p = r.profile!
        assert.equal(p.user, 'deploy', 'profile over hostDefaults')
        assert.equal(p.auth, 'publicKey', 'profile over hostDefaults')
        assert.deepEqual(p.privateKeys, ['~/.ssh/mine'], 'host over profile')
        assert.equal(p.agentForward, true)
        assert.equal(p.port, 2200, 'fields a profile has no say in still come from hostDefaults')
        assert.equal(p.keepaliveInterval, 1000)
        assert.equal(p.term, 'xterm-256color', 'built-in default')
        assert.deepEqual([p.authProfile, p.authProfileName, p.authProfilePassword], ['ops', 'Ops', true])
        assert.equal(r.missingAuthProfile, undefined)
    })

    it('a profile without a user lets hostDefaults fill it in, and keeps the profile password', () => {
        const p = loadHostEntry({ id: 'a', host: 'h', authProfile: 'nouser' }, defaults, profiles).profile!
        assert.equal(p.user, 'fallback')
        assert.equal(p.auth, 'password')
        assert.deepEqual(p.privateKeys, ['~/.ssh/shared'])
        assert.equal(p.authProfilePassword, true)
    })

    it('a host with its own user keeps its own password', () => {
        const own = loadHostEntry({ id: 'a', host: 'h', authProfile: 'ops', user: 'root' }, undefined, profiles).profile!
        assert.equal(own.user, 'root')
        assert.equal(own.auth, 'publicKey', 'the other profile fields still apply')
        assert.equal(own.authProfilePassword, false)
        const same = loadHostEntry({ id: 'a', host: 'h', authProfile: 'ops', user: 'deploy' }, undefined, profiles).profile!
        assert.equal(same.authProfilePassword, true, 'the same user as the profile')
    })

    it('a missing profile is reported; the host still loads but names no profile', () => {
        const r = loadHostEntry({ id: 'a', host: 'h', authProfile: 'gone', user: 'u' }, defaults, profiles)
        assert.equal(r.missingAuthProfile, 'gone')
        assert.deepEqual([r.profile!.authProfile, r.profile!.authProfileName, r.profile!.authProfilePassword], ['gone', undefined, undefined])
        assert.equal(r.profile!.user, 'u')
    })

    it('hosts without a profile are loaded as before', () => {
        const r = loadHostEntry({ id: 'a', host: 'h' }, defaults, profiles)
        assert.equal(r.profile!.user, 'fallback')
        assert.equal(r.profile!.authProfile, undefined)
    })

    it('does not share arrays with the profile', () => {
        const applied = applyAuthProfile({ id: 'a', host: 'h', authProfile: 'nouser' }, profiles).raw as { privateKeys: string[] }
        applied.privateKeys.push('x')
        assert.deepEqual(profiles[1].privateKeys, ['~/.ssh/shared'])
    })
})

describe('authentication profiles: saved password key (DATA-28)', () => {
    it('uses the profile key when the host takes the user from the profile', () => {
        assert.equal(authProfilePasswordKey('ops'), 'dari:password:authProfile:ops')
        assert.equal(hostPasswordKey({ host: 'h', port: 22, authProfile: 'ops', authProfilePassword: true }, 'deploy'), authProfilePasswordKey('ops'))
        assert.equal(hostPasswordKey({ host: 'h', port: 22, authProfile: 'ops', authProfilePassword: false }, 'root'), passwordKey('root', 'h', 22))
        assert.equal(hostPasswordKey({ host: 'h', port: 2222 }, 'u'), passwordKey('u', 'h', 2222))
        // a missing profile never reads a profile key
        const missing = loadHostEntry({ id: 'a', host: 'h', authProfile: 'gone', user: 'u' }, undefined, []).profile!
        assert.equal(hostPasswordKey(missing, 'u'), passwordKey('u', 'h', 22))
    })
})

describe('authentication profiles: hosts that use one (DATA-28)', () => {
    const hosts = [
        { id: 'a', name: 'A', host: 'a', authProfile: 'ops', privateKeys: ['~/.ssh/a'] },
        { id: 'b', host: 'b.example', authProfile: 'ops' },
        { id: 'c', host: 'c', authProfile: 'other' },
        { id: 'd', host: 'd' },
    ]

    it('lists them', () => {
        assert.deepEqual(hostsUsingAuthProfile(hosts, 'ops'), [{ id: 'a', name: 'A' }, { id: 'b', name: 'b.example' }])
        assert.deepEqual(hostsUsingAuthProfile(hosts, 'none'), [])
    })

    it('detaches them, copying the login details when asked', () => {
        const profile = normalizeAuthProfiles([ops]).profiles[0]
        const plain = detachAuthProfile(hosts, profile, false) as Record<string, unknown>[]
        assert.deepEqual(plain[1], { id: 'b', host: 'b.example' })
        assert.equal(plain[2], hosts[2], 'other hosts are untouched')
        const copied = detachAuthProfile(hosts, profile, true) as Record<string, unknown>[]
        assert.deepEqual(copied[0], { id: 'a', name: 'A', host: 'a', privateKeys: ['~/.ssh/a'], user: 'deploy', auth: 'publicKey', agentForward: true })
        assert.deepEqual(copied[1], { id: 'b', host: 'b.example', user: 'deploy', auth: 'publicKey', privateKeys: ['~/.ssh/ops'], agentForward: true })
    })
})

describe('authentication profiles: host form and export (DATA-28)', () => {
    it('the form keeps the profile and refuses an unknown one', () => {
        const raw = { id: 'a', host: 'h', authProfile: 'ops' }
        const form = hostToForm(raw)
        assert.equal(form.authProfile, 'ops')
        assert.equal(formToPatch(form, raw, ['ops']).patch.authProfile, 'ops')
        assert.deepEqual(formToPatch(form, raw, ['other']).errors.map(e => e.field), ['authProfile'])
        assert.equal(formToPatch({ ...form, authProfile: '' }, raw, []).patch.authProfile, undefined, 'none removes the field')
    })

    it('exports the merged user and keys', () => {
        const profiles = normalizeAuthProfiles([ops]).profiles
        const host = loadHostEntry({ id: 'a', name: 'Web', host: 'web.example', authProfile: 'ops' }, undefined, profiles).profile!
        const missing = loadHostEntry({ id: 'b', name: 'Lost', host: 'lost.example', authProfile: 'gone' }, undefined, profiles).profile!
        const text = buildSshConfigExport([host, missing], { lookup: () => undefined }).text
        const web = text.slice(0, text.indexOf('# Dari: Lost'))
        assert.match(web, /^ {4}User deploy$/m)
        assert.match(web, /^ {4}IdentityFile ~\/\.ssh\/ops$/m)
        assert.match(web, /ForwardAgent yes/)
        assert.match(web, /authentication profile "Ops"/)
        assert.match(text.slice(text.indexOf('# Dari: Lost')), /authentication profile "gone" was not found/)
    })
})
