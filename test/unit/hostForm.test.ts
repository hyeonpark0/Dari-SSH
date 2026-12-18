import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { formToPatch, hostToForm } from '../../src/config/hostForm'

const raw = {
    id: 'web-1-ab12',
    name: 'web-1',
    host: 'web.example.com',
    port: 2222,
    user: 'deploy',
    auth: 'publicKey',
    privateKeys: ['~/.ssh/a', '~/.ssh/b'],
    jumpHost: ['bastion', 'edge'],
    proxy: { type: 'socks5', host: '127.0.0.1', port: 1080 },
    agentForward: true,
    reuseConnection: false,
    onSessionEnd: 'reconnect',
    forwards: [{ type: 'Local', port: 15432, targetAddress: 'db', targetPort: 5432, description: 'pg' }],
    loginScripts: [{ expect: '$ ', send: 'sudo -i', optional: true }],
    password: 'left alone',
}

describe('host editor form (UI-20)', () => {
    it('turns a settings entry into form values', () => {
        const f = hostToForm(raw)
        assert.equal(f.port, '2222')
        assert.equal(f.privateKeys, '~/.ssh/a\n~/.ssh/b')
        assert.equal(f.jumpHost, 'bastion, edge')
        assert.equal(f.proxyType, 'socks5')
        assert.equal(f.proxyPort, '1080')
        assert.equal(f.reuseConnection, false)
        assert.equal(f.agentForward, true)
        assert.deepEqual(f.forwards[0], { type: 'Local', host: '', port: '15432', targetAddress: 'db', targetPort: '5432', description: 'pg' })
        assert.deepEqual(f.loginScripts, [{ expect: '$ ', send: 'sudo -i', optional: true }])
        const empty = hostToForm({ id: 'x', host: 'h' })
        assert.equal(empty.auth, 'auto')
        assert.equal(empty.reuseConnection, true)
        assert.equal(empty.onSessionEnd, 'auto')
    })

    it('round-trips without changes', () => {
        const { patch, errors } = formToPatch(hostToForm(raw), raw)
        assert.deepEqual(errors, [])
        assert.equal(patch.port, 2222)
        assert.deepEqual(patch.privateKeys, ['~/.ssh/a', '~/.ssh/b'])
        assert.deepEqual(patch.proxy, { type: 'socks5', host: '127.0.0.1', port: 1080 })
        assert.deepEqual(patch.forwards, [{ type: 'Local', port: 15432, targetAddress: 'db', targetPort: 5432, description: 'pg' }])
        assert.deepEqual(patch.loginScripts, [{ expect: '$ ', send: 'sudo -i', optional: true }])
        assert.equal('password' in patch, false, 'fields outside the form are not touched')
    })

    it('removes values that equal the defaults or are empty', () => {
        const f = hostToForm(raw)
        Object.assign(f, { port: '22', auth: 'auto', user: ' ', privateKeys: '\n', proxyType: '', agentForward: false, reuseConnection: true, onSessionEnd: 'auto', term: 'xterm-256color', forwards: [], loginScripts: [] })
        const { patch, errors } = formToPatch(f, raw)
        assert.deepEqual(errors, [])
        for (const key of ['port', 'auth', 'user', 'privateKeys', 'proxy', 'agentForward', 'reuseConnection', 'onSessionEnd', 'term', 'forwards', 'loginScripts']) {
            assert.equal(patch[key], undefined, key)
            assert.ok(key in patch, `${key} is removed explicitly`)
        }
    })

    it('reports field errors and saves nothing', () => {
        const f = hostToForm(raw)
        Object.assign(f, { host: '', port: '99999', readyTimeout: 'abc', remotePath: 'relative/path', proxyHost: '' })
        f.forwards.push({ type: 'Remote', host: '', port: '80', targetAddress: '', targetPort: '', description: '' })
        f.loginScripts.push({ expect: '', send: 'oops', optional: false })
        const fields = formToPatch(f, raw).errors.map(e => e.field).sort()
        assert.deepEqual(fields, ['forwards.1', 'host', 'loginScripts.1', 'port', 'proxyHost', 'readyTimeout', 'remotePath'])
    })

    it('checks the proxy port like the other numbers and keeps any valid one', () => {
        const f = hostToForm(raw)
        for (const [typed, port, bad] of [['22', 22, false], [' 8080 ', 8080, false], ['', undefined, false], ['0', undefined, true], ['70000', undefined, true], ['1e3', undefined, true]] as const) {
            f.proxyPort = typed
            const { patch, errors } = formToPatch(f, raw)
            assert.deepEqual(errors.map(e => e.field), bad ? ['proxyPort'] : [], typed)
            if (!bad) {
                assert.deepEqual(patch.proxy, { type: 'socks5', host: '127.0.0.1', ...(port !== undefined ? { port } : {}) }, typed)
            }
        }
    })

    it('drops empty login script rows and keeps dynamic forwards without a target', () => {
        const f = hostToForm({ id: 'x', host: 'h' })
        f.loginScripts.push({ expect: '', send: '', optional: false })
        f.forwards.push({ type: 'Dynamic', host: '', port: '1080', targetAddress: 'ignored', targetPort: '', description: '' })
        const { patch, errors } = formToPatch(f, { id: 'x', host: 'h' })
        assert.deepEqual(errors, [])
        assert.equal(patch.loginScripts, undefined)
        assert.deepEqual(patch.forwards, [{ type: 'Dynamic', port: 1080 }])
    })

    it('drops jump host rows left empty and keeps the order of the rest', () => {
        const f = hostToForm({ id: 'x', host: 'h' })
        for (const [typed, saved] of [
            ['edge-1a2b, , admin@b:2222,', 'edge-1a2b, admin@b:2222'],
            [' ', undefined],
            ['', undefined],
            ['b ,a', 'b, a'],
        ] as const) {
            f.jumpHost = typed
            const { patch, errors } = formToPatch(f, { id: 'x', host: 'h' })
            assert.deepEqual(errors, [])
            assert.equal(patch.jumpHost, saved, JSON.stringify(typed))
        }
    })
})
