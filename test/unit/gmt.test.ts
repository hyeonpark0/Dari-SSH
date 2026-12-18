import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { isInsecureUrl, networkError, normalizeServerUrl, parseAsset, GmtAsset } from '../../src/gmt/api'
import {
    assetAllows, buildAssetTree, buildGmtProfile, buildSelector, findAccount, findAsset, gmtProfileId, matchServer,
    parseConnectQuery, selectorSafe, serverLabel,
} from '../../src/gmt/model'
import { GmtServerStore, gmtTokenKey, StateStore } from '../../src/gmt/servers'
import { MemorySecretStore, hostPasswordKey } from '../../src/config/secrets'

function asset (over: Partial<GmtAsset> & { id: string, name: string }): GmtAsset {
    return { address: '10.0.0.1', groups: [], protocols: ['ssh'], actions: ['connect'], accounts: [{ id: 'acc-1', name: 'ops', username: 'ubuntu' }], ...over }
}

class MemoryState implements StateStore {
    readonly values = new Map<string, unknown>()
    get<T> (key: string, fallback: T): T {
        return (this.values.has(key) ? this.values.get(key) : fallback) as T
    }

    async update (key: string, value: unknown): Promise<void> {
        this.values.set(key, value)
    }
}

describe('GMTerminal server addresses (DARI-01)', () => {
    it('keeps https/http URLs in one canonical form', () => {
        assert.equal(normalizeServerUrl('https://GMT.Example.com/'), 'https://gmt.example.com')
        assert.equal(normalizeServerUrl(' https://gmt.example.com:8443/gmt/ '), 'https://gmt.example.com:8443/gmt')
        assert.equal(normalizeServerUrl('https://gmt.example.com:443'), 'https://gmt.example.com')
        assert.equal(normalizeServerUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
        assert.equal(normalizeServerUrl('https://[::1]:8443'), 'https://[::1]:8443')
    })

    it('refuses other schemes, credentials, queries, fragments and spaces', () => {
        for (const bad of ['', 'gmt.example.com', 'ftp://gmt.example.com', 'javascript:alert(1)', 'file:///etc/passwd',
            'https://user:pw@gmt.example.com', 'https://token@gmt.example.com', 'https://gmt.example.com/?token=x',
            'https://gmt.example.com/#x', 'https://gmt example.com']) {
            assert.equal(normalizeServerUrl(bad), undefined, bad)
        }
    })

    it('calls plain http insecure unless it stays on this computer', () => {
        assert.equal(isInsecureUrl('http://gmt.example.com'), true)
        assert.equal(isInsecureUrl('http://10.0.0.5:8080'), true)
        assert.equal(isInsecureUrl('http://localhost:8080'), false)
        assert.equal(isInsecureUrl('http://127.0.0.1:8080'), false)
        assert.equal(isInsecureUrl('http://[::1]:8080'), false)
        assert.equal(isInsecureUrl('https://gmt.example.com'), false)
    })

    it('labels a server by its host', () => {
        assert.equal(serverLabel('https://gmt.example.com'), 'gmt.example.com')
        assert.equal(serverLabel('https://gmt.example.com:8443/gmt'), 'gmt.example.com:8443/gmt')
    })

    it('matches a link to a registered server whatever the case or trailing slash', () => {
        const servers = [{ id: 'a', label: 'A', url: 'https://gmt.example.com' }, { id: 'b', label: 'B', url: 'https://other.example.com:8443' }]
        assert.equal(matchServer(servers, 'https://GMT.example.com/')?.id, 'a')
        assert.equal(matchServer(servers, 'https://other.example.com:8443')?.id, 'b')
        assert.equal(matchServer(servers, 'https://other.example.com'), undefined)
        assert.equal(matchServer(servers, 'http://gmt.example.com'), undefined)
    })
})

describe('GMTerminal network errors', () => {
    const fail = (code: string | undefined, message = 'boom'): Error => Object.assign(new Error(message), code ? { code } : {})

    it('sorts Node error codes into kinds and keeps the code', () => {
        for (const [code, kind] of [
            ['ECONNREFUSED', 'unreachable'], ['ENOTFOUND', 'unreachable'], ['EPIPE', 'unreachable'], ['ESOMETHINGELSE', 'unreachable'],
            ['ETIMEDOUT', 'timeout'], ['ESOCKETTIMEDOUT', 'timeout'], ['CERT_HAS_EXPIRED', 'tls'],
        ] as const) {
            const e = networkError(fail(code), 'https://gmt.example')
            assert.deepEqual([e.kind, e.code], [kind, code], code)
        }
    })

    it('reads the code of the cause, and leaves it out when there is none', () => {
        const wrapped = Object.assign(new Error('fetch failed'), { cause: fail('ECONNRESET') })
        assert.deepEqual([networkError(wrapped, 's').kind, networkError(wrapped, 's').code], ['unreachable', 'ECONNRESET'])
        const bare = networkError(fail(undefined), 's')
        assert.deepEqual([bare.kind, bare.code], ['unreachable', undefined])
        assert.equal(networkError(fail(undefined, 'self-signed certificate'), 's').kind, 'tls')
    })
})

describe('GMTerminal asset tree (DARI-01)', () => {
    it('reads assets leniently and drops ones without an id', () => {
        assert.equal(parseAsset({ name: 'x' }), undefined)
        assert.equal(parseAsset(null), undefined)
        const a = parseAsset({ id: 'a1', address: '10.0.0.1', groups: [[{ id: 'g', name: 'G' }], [], 'bad'], accounts: [{ id: 'c', username: 'root' }, { name: 'no id' }] })
        assert.deepEqual(a, { id: 'a1', name: '10.0.0.1', address: '10.0.0.1', groups: [[{ id: 'g', name: 'G' }]], protocols: [], actions: [], accounts: [{ id: 'c', name: 'root', username: 'root' }] })
    })

    it('puts an asset under every group path, sorted, and ungrouped ones at the top', () => {
        const web = asset({ id: 'w', name: 'web01', groups: [[{ id: 'p', name: 'Prod' }, { id: 'pw', name: 'Web' }], [{ id: 't', name: 'Team' }]] })
        const db = asset({ id: 'd', name: 'db01', groups: [[{ id: 'p', name: 'Prod' }]] })
        const api = asset({ id: 'a', name: 'api01', groups: [[{ id: 'p', name: 'Prod' }, { id: 'pw', name: 'Web' }]] })
        const lab = asset({ id: 'l', name: 'lab', groups: [] })
        const root = buildAssetTree([web, db, api, lab])
        assert.deepEqual(root.assets.map(a => a.name), ['lab'])
        assert.deepEqual(root.groups.map(g => g.name), ['Prod', 'Team'])
        const prod = root.groups[0]
        assert.equal(prod.key, 'p')
        assert.deepEqual(prod.assets.map(a => a.name), ['db01'])
        assert.deepEqual(prod.groups.map(g => [g.key, g.name]), [['p/pw', 'Web']])
        assert.deepEqual(prod.groups[0].assets.map(a => a.name), ['api01', 'web01'])
        assert.deepEqual(root.groups[1].assets.map(a => a.name), ['web01'])
    })

    it('lists an asset once per group even when a path repeats', () => {
        const a = asset({ id: 'x', name: 'x', groups: [[{ id: 'g', name: 'G' }], [{ id: 'g', name: 'G' }]] })
        assert.equal(buildAssetTree([a]).groups[0].assets.length, 1)
    })

    it('offers files and forwards only when the rules grant them (everything when the server lists none)', () => {
        assert.deepEqual(assetAllows(asset({ id: 'a', name: 'a', actions: ['connect'] })), { terminal: true, files: false, forward: false, remoteForward: false })
        assert.deepEqual(assetAllows(asset({ id: 'a', name: 'a', actions: ['connect', 'download', 'port_forward'] })), { terminal: true, files: true, forward: true, remoteForward: false })
        assert.deepEqual(assetAllows(asset({ id: 'a', name: 'a', actions: [] })), { terminal: true, files: true, forward: true, remoteForward: true })
    })
})

describe('GMTerminal selectors and hosts (DARI-02)', () => {
    it('names the account in the selector, or its id when the name cannot go there', () => {
        assert.equal(buildSelector('alice', { id: 'acc-1', name: 'ops', username: 'ubuntu' }, 'asset-1'), 'alice#ops#asset-1')
        assert.equal(buildSelector('alice', { id: 'acc-1', name: 'ops team', username: 'ubuntu' }, 'asset-1'), 'alice#acc-1#asset-1')
        assert.equal(buildSelector('alice', { id: 'acc-1', name: 'a#b', username: 'ubuntu' }, 'asset-1'), 'alice#acc-1#asset-1')
        for (const bad of ['', 'a:b', 'a@b', 'a"b', 'a\'b', 'a\\b', 'a\tb', 'x'.repeat(129)]) {
            assert.equal(selectorSafe(bad), false, bad)
        }
        assert.equal(selectorSafe('\uC6B4\uC601'), true)
    })

    it('builds a transient host for the bastion: token first when allowed, else the usual order', () => {
        const spec = {
            server: { id: 'srv1', label: 'gmt.example.com', url: 'https://gmt.example.com' },
            asset: { id: 'Asset-1', name: 'web01' },
            account: { id: 'acc-1', name: 'ops', username: 'ubuntu' },
            user: 'alice', host: 'bastion.example.com', port: 2222, useToken: true,
        }
        const p = buildGmtProfile(spec)
        assert.equal(p.id, gmtProfileId('srv1', 'Asset-1', 'acc-1'))
        assert.equal(p.id, 'gmt-srv1-asset-1-acc-1')
        assert.equal(p.host, 'bastion.example.com')
        assert.equal(p.port, 2222)
        assert.equal(p.user, 'alice#ops#Asset-1')
        assert.equal(p.auth, 'password')
        assert.equal(p.source, 'quick')
        assert.deepEqual(p.jumpHosts, [])
        assert.equal(p.name, 'ops@web01 (gmt.example.com)')
        assert.equal(buildGmtProfile({ ...spec, useToken: false }).auth, 'auto')
        // The key the connection reads its "saved password" from
        assert.equal(hostPasswordKey(p, p.user!), 'dari:password:alice#ops#Asset-1@bastion.example.com:2222')
    })

    it('finds assets by id or unique name and accounts by id, name or login', () => {
        const all = [asset({ id: 'A-1', name: 'web01' }), asset({ id: 'A-2', name: 'WEB02' }), asset({ id: 'A-3', name: 'web02' })]
        assert.equal((findAsset(all, 'a-1') as GmtAsset).id, 'A-1')
        assert.equal((findAsset(all, 'WEB01') as GmtAsset).id, 'A-1')
        assert.match((findAsset(all, 'web02') as { error: string }).error, /Several/)
        assert.match((findAsset(all, 'nope') as { error: string }).error, /No asset/)
        const two = asset({ id: 'x', name: 'x', accounts: [{ id: 'c1', name: 'Ops', username: 'ubuntu' }, { id: 'c2', name: 'Deploy', username: 'deploy' }] })
        assert.equal(findAccount(two), undefined)
        assert.equal(findAccount(two, 'Ops')?.id, 'c1')
        assert.equal(findAccount(two, 'C2')?.id, 'c2')
        assert.equal(findAccount(two, 'deploy')?.id, 'c2')
        assert.equal(findAccount(two, 'root'), undefined)
        assert.equal(findAccount(asset({ id: 'y', name: 'y' }))?.id, 'acc-1')
    })
})

describe('vscode://kopensource.dari-ssh/connect links (DARI-04)', () => {
    it('reads server, asset and account', () => {
        assert.deepEqual(parseConnectQuery('server=https%3A%2F%2Fgmt.example.com%2F&asset=web01&account=ops'),
            { server: 'https://gmt.example.com', asset: 'web01', account: 'ops' })
        assert.deepEqual(parseConnectQuery('server=https://gmt.example.com&asset=0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'),
            { server: 'https://gmt.example.com', asset: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' })
    })

    it('refuses a link that carries a secret, whatever it is called', () => {
        for (const q of ['token=GMT-abc', 'password=x', 'api_key=x', 'otp=123456', 'secret=x', 'connection_token=x', 'Authorization=Bearer']) {
            const r = parseConnectQuery(`server=https://gmt.example.com&asset=web01&${q}`)
            assert.ok('error' in r, q)
            assert.doesNotMatch((r as { error: string }).error, /GMT-abc|123456/, 'the secret is not repeated')
        }
    })

    it('refuses links without a valid server or asset, repeated or control characters', () => {
        for (const q of ['asset=web01', 'server=javascript:alert(1)&asset=x', 'server=https://u:p@gmt.example.com&asset=x',
            'server=https://gmt.example.com', 'server=https://gmt.example.com&asset=a&asset=b', 'server=https://gmt.example.com&asset=a%0Ab',
            'server=https://gmt.example.com&asset=a&account=', `server=https://gmt.example.com&asset=${'a'.repeat(600)}`]) {
            assert.ok('error' in parseConnectQuery(q), q)
        }
    })
})

describe('GMTerminal server registry (DARI-01)', () => {
    it('keeps the token in the secret store only, and replaces it for the same address', async () => {
        const state = new MemoryState()
        const secrets = new MemorySecretStore()
        const store = new GmtServerStore(state, secrets)
        let changes = 0
        store.onDidChange(() => changes++)
        const s = await store.add('https://GMT.example.com/', 'tok-1')
        assert.equal(s.url, 'https://gmt.example.com')
        assert.equal(s.label, 'gmt.example.com')
        assert.equal(await store.token(s.id), 'tok-1')
        assert.equal(secrets.values.get(gmtTokenKey(s.id)), 'tok-1')
        assert.doesNotMatch(JSON.stringify([...state.values]), /tok-1/)
        const again = await store.add('https://gmt.example.com', 'tok-2', 'Prod GMT')
        assert.equal(again.id, s.id)
        assert.equal(store.list().length, 1)
        assert.equal(store.list()[0].label, 'Prod GMT')
        assert.equal(await store.token(s.id), 'tok-2')
        assert.equal(store.byUrl('https://gmt.example.com/')?.id, s.id)
        await store.remove(s.id)
        assert.deepEqual(store.list(), [])
        assert.equal(secrets.values.size, 0)
        assert.ok(changes >= 3)
        await assert.rejects(store.add('ftp://x', 't'))
    })

    it('keeps a server it just registered when the state hands back an older copy', async () => {
        const state = new MemoryState()
        const store = new GmtServerStore(state, new MemorySecretStore())
        const s = await store.add('https://gmt.example.com', 'tok')
        // VS Code replaces the global state with the echo of an earlier write
        state.values.set('dari.gmt.servers', [])
        assert.equal(store.get(s.id)?.url, 'https://gmt.example.com')
        assert.equal(store.byUrl('https://gmt.example.com')?.id, s.id)
        // A store made later (the next window) reads what was written
        state.values.set('dari.gmt.servers', [s])
        assert.deepEqual(new GmtServerStore(state, new MemorySecretStore()).list(), [s])
    })
})
