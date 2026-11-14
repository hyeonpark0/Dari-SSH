import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as path from 'path'
import { normalizeProfile } from '../../src/config/profile'
import { expandSshConfigIncludes, IncludeFs } from '../../src/config/sshConfigInclude'
import { parseSshConfigHosts } from '../../src/config/sshConfigImport'
import { CancelledError, Semaphore, TimeoutError, withTimeout } from '../../src/core/util'
import { httpConnectResponse, parseProxySetting, socks5ConnectRequest, socks5ReplyLength } from '../../src/ssh/proxy'
import { RECONNECT_DELAYS_MS, sessionEndAction } from '../../src/terminal/sessionEnd'

describe('proxy settings and protocol helpers (CONN-05/06)', () => {
    it('parses proxy settings with default ports', () => {
        assert.deepEqual(parseProxySetting({ type: 'socks5', host: 'gw' }), { type: 'socks5', host: 'gw', port: 1080 })
        assert.deepEqual(parseProxySetting({ type: 'HTTP', host: 'gw', port: 3128 }), { type: 'http', host: 'gw', port: 3128 })
        assert.equal(parseProxySetting(undefined), undefined)
        assert.match(parseProxySetting({ type: 'socks4', host: 'gw' }) as string, /socks5/)
        assert.match(parseProxySetting({ type: 'http' }) as string, /host/)
        assert.match(parseProxySetting({ type: 'http', host: 'gw', port: 0 }) as string, /port/)
    })

    it('builds SOCKS5 CONNECT requests for domain, IPv4 and IPv6 targets', () => {
        assert.deepEqual([...socks5ConnectRequest('ab', 22)], [5, 1, 0, 3, 2, 0x61, 0x62, 0, 22])
        assert.deepEqual([...socks5ConnectRequest('10.0.0.1', 2222)], [5, 1, 0, 1, 10, 0, 0, 1, 0x08, 0xae])
        const v6 = socks5ConnectRequest('fe80::1', 22)
        assert.equal(v6[3], 4)
        assert.deepEqual([...v6.subarray(4, 20)], [0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
    })

    it('measures SOCKS5 replies only when complete', () => {
        assert.equal(socks5ReplyLength(Buffer.from([5, 0, 0, 1, 1, 2])), 0)
        assert.equal(socks5ReplyLength(Buffer.from([5, 0, 0, 1, 1, 2, 3, 4, 0, 22])), 10)
        assert.equal(socks5ReplyLength(Buffer.from([5, 0, 0, 3, 2, 0x61, 0x62, 0, 22, 99])), 9)
        assert.throws(() => socks5ReplyLength(Buffer.from([5, 0, 0, 9, 0])), /Invalid proxy response format/)
    })

    it('parses HTTP CONNECT responses', () => {
        assert.equal(httpConnectResponse(Buffer.from('HTTP/1.1 200 Connection')), undefined)
        const ok = httpConnectResponse(Buffer.from('HTTP/1.1 200 Connection established\r\nX: y\r\n\r\nSSH-2.0'))!
        assert.equal(ok.status, 200)
        assert.equal(ok.headerLength, 'HTTP/1.1 200 Connection established\r\nX: y\r\n\r\n'.length)
        assert.equal(httpConnectResponse(Buffer.from('HTTP/1.0 407 Proxy Authentication Required\r\n\r\n'))!.status, 407)
        assert.throws(() => httpConnectResponse(Buffer.from('garbage\r\n\r\n')), /Invalid HTTP proxy response/)
    })

    it('profile accepts proxy, agentForward, onSessionEnd', () => {
        const p = normalizeProfile({ id: 'a', host: 'h', proxy: { type: 'socks5', host: 'gw', port: 1081 }, agentForward: true, onSessionEnd: 'reconnect' }, 'settings').profile!
        assert.deepEqual(p.proxy, { type: 'socks5', host: 'gw', port: 1081 })
        assert.equal(p.agentForward, true)
        assert.equal(p.onSessionEnd, 'reconnect')
        assert.deepEqual(p.unsupported, [])
        assert.match(normalizeProfile({ id: 'a', host: 'h', onSessionEnd: 'explode' }, 'settings').errors.join(), /onSessionEnd/)
        assert.match(normalizeProfile({ id: 'a', host: 'h', proxy: { type: 'ftp', host: 'x' } }, 'settings').errors.join(), /proxy/)
    })

    it('reads ForwardAgent from ~/.ssh/config', () => {
        assert.equal(parseSshConfigHosts('Host a\n  ForwardAgent yes\nHost b\n  HostName b\n')[0].agentForward, true)
        assert.equal(parseSshConfigHosts('Host b\n  HostName b\n')[0].agentForward, false)
    })
})

describe('session end policy (TERM-10, CONN-33)', () => {
    const base = { userEnded: false, cancelled: false, wasOpen: true, attempts: 0 }

    it('exit / Ctrl+D closes the tab unless mode is keep', () => {
        assert.deepEqual(sessionEndAction('auto', { ...base, userEnded: true }), { kind: 'close' })
        assert.deepEqual(sessionEndAction('reconnect', { ...base, userEnded: true }), { kind: 'close' })
        assert.deepEqual(sessionEndAction('keep', { ...base, userEnded: true }), { kind: 'prompt' })
    })

    it('a first connect failure or a cancel always keeps the tab', () => {
        assert.deepEqual(sessionEndAction('close', { ...base, wasOpen: false }), { kind: 'prompt' })
        assert.deepEqual(sessionEndAction('reconnect', { ...base, wasOpen: false }), { kind: 'prompt' })
        assert.deepEqual(sessionEndAction('reconnect', { ...base, cancelled: true }), { kind: 'prompt' })
    })

    it('lost connection: auto/keep prompt, close closes, reconnect retries with backoff then gives up', () => {
        assert.deepEqual(sessionEndAction('auto', base), { kind: 'prompt' })
        assert.deepEqual(sessionEndAction('keep', base), { kind: 'prompt' })
        assert.deepEqual(sessionEndAction('close', base), { kind: 'close' })
        const delays: number[] = []
        for (let attempts = 0; ; attempts++) {
            const a = sessionEndAction('reconnect', { ...base, attempts })
            if (a.kind !== 'reconnect') {
                assert.equal(a.kind, 'prompt')
                break
            }
            assert.equal(a.attempt, attempts + 1)
            delays.push(a.delayMs)
        }
        assert.deepEqual(delays, RECONNECT_DELAYS_MS)
    })
})

describe('ssh config Include (DATA-23)', () => {
    const home = path.resolve('/home/me')
    const ssh = (...p: string[]) => path.join(home, '.ssh', ...p)
    const files: Record<string, string> = {
        [ssh('config')]: 'Include config.d/*\nHost main\n  HostName main.example\n  Include extra\n  User mainuser\nInclude ~/other.conf\nInclude config\n',
        [ssh('config.d', 'b.conf')]: 'Host b\n  HostName b.example\n',
        [ssh('config.d', 'a.conf')]: 'Host a\n  HostName a.example\n  Include ../config.d/a.conf\n',
        [ssh('config.d', 'skip.txt.bak')]: 'Host bak\n',
        [ssh('extra')]: 'Port 2200\n',
        [path.join(home, 'other.conf')]: 'Host other\n  HostName other.example\n',
    }
    const fsx: IncludeFs = {
        readFile: f => files[path.resolve(f)],
        listDir: d => Object.keys(files).filter(f => path.dirname(f) === path.resolve(d)).map(f => path.basename(f)),
    }

    it('inlines includes in order, with globs, ~ paths, and without cycles', () => {
        const { text, files: used } = expandSshConfigIncludes(files[ssh('config')], ssh('config'), fsx, home)
        const hosts = parseSshConfigHosts(text)
        assert.deepEqual(hosts.map(h => h.name), ['a', 'b', 'bak', 'main', 'other'])
        assert.equal(hosts.find(h => h.name === 'main')!.port, 2200, 'Include inside a Host block applies to it')
        assert.ok(used.includes(path.resolve(ssh('extra'))))
        assert.ok(used.includes(path.resolve(path.join(home, 'other.conf'))))
    })

    it('keeps the rest of a Host block attached after an Include that starts other blocks', () => {
        const fs2: IncludeFs = { readFile: f => (path.basename(f) === 'inc' ? 'Host z\n  HostName z.example\n' : undefined), listDir: () => [] }
        const { text } = expandSshConfigIncludes('Host web\n  Include inc\n  User webuser\n', ssh('config'), fs2, home)
        const web = parseSshConfigHosts(text).find(h => h.name === 'web')!
        assert.equal(web.user, 'webuser')
    })
})

describe('Semaphore and withTimeout', () => {
    it('Semaphore caps concurrency and keeps order', async () => {
        const sem = new Semaphore(2)
        let peak = 0
        const order: number[] = []
        await Promise.all([1, 2, 3, 4, 5].map(n => sem.run(async () => {
            peak = Math.max(peak, sem.running)
            await new Promise(r => setTimeout(r, 5))
            order.push(n)
        })))
        assert.equal(peak, 2)
        assert.deepEqual(order, [1, 2, 3, 4, 5])
    })

    it('withTimeout times out, cancels, and discards late results', async () => {
        let discarded: string | undefined
        const late = new Promise<string>(r => setTimeout(() => r('late'), 30))
        await assert.rejects(withTimeout(late, 5, undefined, v => {
            discarded = v
        }), (e: unknown) => e instanceof TimeoutError)
        await late
        assert.equal(discarded, 'late')

        const abort = new AbortController()
        const p = withTimeout(new Promise(() => undefined), 0, abort.signal)
        abort.abort()
        await assert.rejects(p, (e: unknown) => e instanceof CancelledError)
        assert.equal(await withTimeout(Promise.resolve(1), 1000), 1)
    })
})
