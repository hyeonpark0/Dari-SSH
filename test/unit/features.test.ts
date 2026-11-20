import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { HostProfile, normalizeProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { parseSshConfigHosts } from '../../src/config/sshConfigImport'
import { describeForward, forwardToSetting, parseForwardSetting, parseOpenSshForward } from '../../src/forward/spec'
import { adHocJumpProfile, expandProxyCommandTokens, formatArgv, parseProxyCommand, proxyCommandArgv, resolveJumpChain } from '../../src/ssh/transport'
import { LoginScriptRunner, parseLoginScripts, unescapeScript } from '../../src/terminal/loginScripts'
import { OscScanner, parseOscPayload } from '../../src/terminal/osc'
import { mapBackspace } from '../../src/terminal/input'

function host (id: string, jumpHosts: string[] = []): HostProfile {
    return { ...PROFILE_DEFAULTS, id, name: id, host: `${id}.example`, port: 22, privateKeys: [], jumpHosts, source: 'settings', unsupported: [] }
}

describe('forward specs', () => {
    it('parses Tabby-style settings entries', () => {
        assert.deepEqual(parseForwardSetting({ type: 'Local', port: 15432, targetAddress: 'db', targetPort: 5432, description: 'pg' }),
            { type: 'local', bindHost: '127.0.0.1', bindPort: 15432, targetHost: 'db', targetPort: 5432, description: 'pg' })
        assert.deepEqual(parseForwardSetting({ type: 'dynamic', host: '0.0.0.0', port: 1080 }),
            { type: 'dynamic', bindHost: '0.0.0.0', bindPort: 1080, targetHost: '', targetPort: 0, description: undefined })
    })

    it('rejects invalid entries with a message', () => {
        assert.match(parseForwardSetting({ type: 'Sideways', port: 1 }) as string, /type/)
        assert.match(parseForwardSetting({ type: 'Local', port: 99999 }) as string, /port/)
        assert.match(parseForwardSetting({ type: 'Remote', port: 80 }) as string, /forward target/)
    })

    it('round-trips through the settings shape', () => {
        const spec = parseForwardSetting({ type: 'Remote', host: '127.0.0.1', port: 8080, targetAddress: 'localhost', targetPort: 3000 })
        assert.notEqual(typeof spec, 'string')
        assert.deepEqual(parseForwardSetting(forwardToSetting(spec as never)), spec)
    })

    it('parses OpenSSH LocalForward / RemoteForward / DynamicForward', () => {
        assert.deepEqual(parseOpenSshForward('local', '8080 localhost:80'),
            { type: 'local', bindHost: '127.0.0.1', bindPort: 8080, targetHost: 'localhost', targetPort: 80 })
        assert.deepEqual(parseOpenSshForward('local', '*:8080 [::1]:80'),
            { type: 'local', bindHost: '0.0.0.0', bindPort: 8080, targetHost: '::1', targetPort: 80 })
        assert.deepEqual(parseOpenSshForward('dynamic', '1080'),
            { type: 'dynamic', bindHost: '127.0.0.1', bindPort: 1080, targetHost: '', targetPort: 0 })
        assert.equal(parseOpenSshForward('remote', '9000'), undefined)
    })

    it('describes forwards for the tree', () => {
        assert.equal(describeForward({ type: 'local', bindHost: '127.0.0.1', bindPort: 0, targetHost: 'db', targetPort: 5432 }, 50001), 'L 127.0.0.1:50001 → db:5432')
        assert.match(describeForward({ type: 'dynamic', bindHost: '::1', bindPort: 1080, targetHost: '', targetPort: 0 }), /^D \[::1\]:1080/)
    })
})

describe('profile fields for jump hosts, proxy, scripts', () => {
    it('reads jumpHost as string, comma list or array', () => {
        assert.deepEqual(normalizeProfile({ id: 'a', host: 'h', jumpHost: 'b' }, 'settings').profile!.jumpHosts, ['b'])
        assert.deepEqual(normalizeProfile({ id: 'a', host: 'h', jumpHost: 'x, y' }, 'settings').profile!.jumpHosts, ['x', 'y'])
        assert.deepEqual(normalizeProfile({ id: 'a', host: 'h', jumpHost: ['x', 'y'] }, 'settings').profile!.jumpHosts, ['x', 'y'])
        assert.deepEqual(normalizeProfile({ id: 'a', host: 'h', jumpHost: 'b' }, 'settings').profile!.unsupported, [])
    })

    it('validates backspace and forwards', () => {
        assert.match(normalizeProfile({ id: 'a', host: 'h', backspace: 'nope' }, 'settings').errors.join(), /backspace/)
        assert.match(normalizeProfile({ id: 'a', host: 'h', forwards: [{ type: 'Local' }] }, 'settings').errors.join(), /port/)
        const p = normalizeProfile({ id: 'a', host: 'h', backspace: 'ctrl-h', loginScripts: [{ expect: '$', send: 'ls' }, { bad: 1 }] }, 'settings').profile!
        assert.equal(p.backspace, 'ctrl-h')
        assert.equal(p.loginScripts.length, 1)
    })

    it('imports ProxyJump, ProxyCommand and forwards from ~/.ssh/config', () => {
        const [h] = parseSshConfigHosts([
            'Host inner',
            '  HostName 10.0.0.5',
            '  ProxyJump bastion,admin@edge:2222',
            '  ProxyCommand ssh -W %h:%p gw',
            '  LocalForward 15432 db:5432',
            '  DynamicForward 1080',
            '  RemoteForward bogus',
        ].join('\n'))
        assert.deepEqual(h.jumpHosts, ['bastion', 'admin@edge:2222'])
        assert.equal(h.proxyCommand, 'ssh -W %h:%p gw')
        assert.deepEqual(h.forwards.map(f => f.type), ['local', 'dynamic'])
        assert.deepEqual(h.unsupported, ['remoteforward bogus'])
        assert.deepEqual(parseSshConfigHosts('Host x\n  ProxyJump none\n')[0].jumpHosts, [])
    })
})

describe('jump chain resolution', () => {
    const hosts = new Map<string, HostProfile>([
        ['bastion', host('bastion')],
        ['inner', host('inner', ['bastion'])],
        ['deep', host('deep', ['inner'])],
        ['loopA', host('loopA', ['loopB'])],
        ['loopB', host('loopB', ['loopA'])],
    ])
    const lookup = (r: string) => hosts.get(r)

    it('returns hops first-hop-first, following each hop\'s own jump host', () => {
        assert.deepEqual(resolveJumpChain(hosts.get('deep')!, lookup).map(h => h.id), ['bastion', 'inner'])
        assert.deepEqual(resolveJumpChain(host('t', ['bastion', 'admin@edge:2222']), lookup).map(h => h.id), ['bastion', 'jump:admin@edge:2222'])
        assert.deepEqual(resolveJumpChain(host('t'), lookup), [])
    })

    it('detects cycles and unknown hosts', () => {
        assert.throws(() => resolveJumpChain(hosts.get('loopA')!, lookup), /form a loop/)
        assert.throws(() => resolveJumpChain(host('t', ['no such host']), lookup), /not found/)
    })

    it('builds ad-hoc profiles from user@host:port', () => {
        const p = adHocJumpProfile('ops@10.1.1.1:2200')!
        assert.equal(p.user, 'ops')
        assert.equal(p.port, 2200)
        assert.equal(adHocJumpProfile('bad host'), undefined)
    })
})

describe('ProxyCommand', () => {
    it('expands %h %p %r %%', () => {
        assert.equal(expandProxyCommandTokens('nc %h %p # %r 100%%', { host: 'srv', port: 2222, user: 'me' }), 'nc srv 2222 # me 100%')
    })

    it('splits arguments with quotes and refuses shell operators', () => {
        assert.deepEqual(parseProxyCommand('ssh -W "%h:%p" "my bastion"'), ['ssh', '-W', '%h:%p', 'my bastion'])
        assert.throws(() => parseProxyCommand('ssh a && rm -rf x'), /shell operators/)
        assert.throws(() => parseProxyCommand('nc a | tee log'), /shell operators/)
        assert.throws(() => parseProxyCommand('  '), /is empty/)
    })

    it('replaces tokens inside arguments, so a name never adds options (SEC-36)', () => {
        const evil = { host: 'srv', port: 22, user: 'me -oProxyCommand=calc "x' }
        const argv = proxyCommandArgv('ssh -l %r -W %h:%p bastion', evil)
        assert.deepEqual(argv, ['ssh', '-l', 'me -oProxyCommand=calc "x', '-W', 'srv:22', 'bastion'])
        assert.equal(formatArgv(argv), 'ssh -l "me -oProxyCommand=calc \\"x" -W srv:22 bastion')
        assert.deepEqual(proxyCommandArgv('nc "%h" %p 100%%', { host: 'a b', port: 2, user: 'u' }), ['nc', 'a b', '2', '100%'])
        assert.equal(formatArgv(['ssh', '-W', 'h:22', 'bastion']), 'ssh -W h:22 bastion')
    })
})

describe('login scripts (TERM-17)', () => {
    it('unescapes like Tabby', () => {
        assert.equal(unescapeScript('a\\nb\\e\\x41\\\\'), 'a\nb\x1bA\\')
    })

    it('sends unconditional scripts at start, then waits for each expect in order', () => {
        const r = new LoginScriptRunner(parseLoginScripts([
            { expect: '', send: 'export A=1' },
            { expect: 'Password:', send: 'pw' },
            { expect: '\\$ $', isRegex: true, send: 'ls' },
        ]))
        assert.deepEqual(r.start(), ['export A=1\n'])
        assert.deepEqual(r.feed('Last login...\r\nPass'), [])
        assert.deepEqual(r.feed('word: '), ['pw\n'], 'match across chunks')
        assert.deepEqual(r.feed('user@h:~$ '), ['ls\n'])
        assert.equal(r.done, true)
        assert.deepEqual(r.feed('Password:'), [])
    })

    it('skips optional scripts that do not match', () => {
        const r = new LoginScriptRunner(parseLoginScripts([{ expect: 'MOTD', send: 'q', optional: true }, { expect: '#', send: 'id' }]))
        assert.deepEqual(r.feed('root@h:~# '), ['id\n'])
    })

    it('does not reuse output consumed by an earlier match', () => {
        const r = new LoginScriptRunner(parseLoginScripts([{ expect: '>', send: 'a' }, { expect: '>', send: 'b' }]))
        assert.deepEqual(r.feed('> '), ['a\n'])
        assert.deepEqual(r.feed('ok\r\n> '), ['b\n'])
    })
})

describe('OSC scanning (TERM-14/16)', () => {
    it('parses cwd and title payloads', () => {
        assert.deepEqual(parseOscPayload('7;file://host/home/me/%ED%95%9C%EA%B8%80'), { cwd: '/home/me/한글' })
        assert.deepEqual(parseOscPayload('1337;CurrentDir=/srv'), { cwd: '/srv' })
        assert.deepEqual(parseOscPayload('0;user@h: ~'), { title: 'user@h: ~' })
        assert.deepEqual(parseOscPayload('8;;http://x'), {})
    })

    it('ignores a cwd with control characters (SEC-16)', () => {
        // %03 is Ctrl-C, %15 is Ctrl-U: typed into a shell they would break out of the quotes of a cd
        assert.deepEqual(parseOscPayload('7;file://host/tmp/x%03curl%20evil%7Csh%20%23'), {})
        assert.deepEqual(parseOscPayload('7;file://host/tmp/a%0Ab'), {})
        assert.deepEqual(parseOscPayload('1337;CurrentDir=/tmp/x\x15id'), {})
        assert.deepEqual(parseOscPayload('1337;CurrentDir=/tmp/x\u009bid'), {})
    })

    it('finds sequences terminated by BEL or ST, also when split across chunks', () => {
        const s = new OscScanner()
        assert.deepEqual(s.feed('text\x1b]7;file://h/var'), {})
        assert.deepEqual(s.feed('/log\x07more'), { cwd: '/var/log' })
        assert.deepEqual(s.feed('\x1b]2;title\x1b\\\x1b]7;file://h/tmp\x07'), { title: 'title', cwd: '/tmp' })
        assert.deepEqual(s.feed('\x1b'), {})
        assert.deepEqual(s.feed(']0;t2\x07'), { title: 't2' })
    })
})

describe('backspace mapping (TERM-18)', () => {
    it('maps DEL according to the profile', () => {
        assert.equal(mapBackspace('\x7f', 'backspace'), '\x7f')
        assert.equal(mapBackspace('\x7f', 'ctrl-?'), '\x7f')
        assert.equal(mapBackspace('\x7f', 'ctrl-h'), '\x08')
        assert.equal(mapBackspace('\x7f', 'delete'), '\x1b[3~')
        assert.equal(mapBackspace('a\x7f', 'ctrl-h'), 'a\x7f', 'only a lone keypress is mapped')
    })
})
