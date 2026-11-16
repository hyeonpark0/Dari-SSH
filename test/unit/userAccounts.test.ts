import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    Account, ACCOUNTS_MARKER, ACCOUNTS_SCRIPT, AccountList, addUserCommand, changeCommand, isAdmin, isLocked, parseAccounts, parseLastlog,
    parseShadow, parseSudoers, parseSudoList, summarize, validAccountName,
} from '../../src/ssh/userAccounts'
import { ALPINE_BOB, ALPINE_ROOT, DEBIAN_ADMIN2, DEBIAN_OPS, DEBIAN_ROOT, DEBIAN_SUBROOT } from './userAccountsFixtures'

const utc = (s: string) => Date.parse(s)
const DAY = 86400000

function get (list: AccountList, name: string): Account {
    const a = list.accounts.find(x => x.name === name)
    assert.ok(a, name)
    return a
}

const names = (list: AccountList, pick: (a: Account) => boolean) => list.accounts.filter(pick).map(a => a.name)

describe('user accounts: script', () => {
    it('is plain sh, starts with the marker, never prints password hashes', () => {
        assert.ok(ACCOUNTS_SCRIPT.includes(`echo '${ACCOUNTS_MARKER}'`))
        assert.ok(ACCOUNTS_SCRIPT.includes('sudo -n true'))
        assert.ok(!/\bsudo +(?!-n)[a-z]/.test(ACCOUNTS_SCRIPT), 'every sudo is sudo -n')
        // /etc/shadow only through the awk that prints the state instead of field 2
        assert.match(ACCOUNTS_SCRIPT, /cat \/etc\/shadow 2>\/dev\/null \| awk -F: '\{ p = \$2/)
        assert.ok(!/print \$2|\$2 ":"/.test(ACCOUNTS_SCRIPT))
        assert.ok(!/install|apt-get|apk add|dnf |yum /.test(ACCOUNTS_SCRIPT))
    })
})

describe('user accounts: Debian 12', () => {
    it('as ops (no root, sudo -n only for systemctl): people, groups, last logins, own sudo rules, keys where readable', () => {
        const r = parseAccounts(DEBIAN_OPS)
        assert.deepEqual([r.uid, r.user, r.uidMin, r.uidMax, r.source, r.access, r.truncated], [1001, 'ops', 1000, 60000, 'getent', 'self', false])
        assert.equal(r.sudoError, 'sudo: a password is required')
        assert.deepEqual([r.shadowRead, r.sudoersRead, r.keysAsRoot, r.lastLogSource], [false, false, false, 'lastlog'])
        assert.deepEqual(names(r, a => a.person), ['root', 'subroot', 'ops', 'alice', 'locked', 'keyed', 'expired', 'gone', 'admin2'])
        assert.deepEqual(names(r, a => !a.person && a.loginShell), ['postgres'])
        assert.deepEqual(summarize(r), { people: 9, admins: 3, system: 21, systemWithShell: 1 })
        assert.deepEqual(r.adminGroups, ['sudo'])
        assert.deepEqual(r.tools, ['useradd', 'usermod', 'chage', 'gpasswd', 'passwd', 'adduser', 'addgroup', 'delgroup'])

        const ops = get(r, 'ops')
        assert.deepEqual([ops.uid, ops.gid, ops.home, ops.shell, ops.current, ops.directory, ops.primaryGroup], [1001, 1001, '/home/ops', '/bin/bash', true, false, 'ops'])
        assert.deepEqual(ops.groups, ['ops', 'devs'])
        assert.deepEqual(ops.lastLogin, { time: utc('2026-11-16T01:26:07Z'), port: 'pts/0', from: '172.17.0.1', source: 'lastlog' })
        assert.deepEqual(ops.keys, { count: 1, fingerprints: ['256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)'] })
        // from `sudo -n -l`
        assert.deepEqual(ops.sudo, {
            known: true, groups: [], all: false, nopasswd: true,
            rules: [{ file: 'sudo -l', line: '(root) NOPASSWD: /usr/bin/systemctl, /usr/bin/journalctl', nopasswd: true, all: false }],
        })
        assert.equal(ops.password, undefined)

        // the sudo group without the rules: assumed
        assert.deepEqual(get(r, 'alice').sudo, { known: false, groups: ['sudo'], rules: [], all: true, nopasswd: false })
        assert.deepEqual(get(r, 'alice').groups, ['alice', 'sudo', 'devs'])
        assert.equal(get(r, 'subroot').sudo, undefined)
        assert.ok(isAdmin(get(r, 'root')))
        // homes of others: /home/keyed/.ssh is 700, root's home too; subroot has no .ssh
        assert.equal(get(r, 'keyed').keys, 'denied')
        assert.equal(get(r, 'root').keys, 'denied')
        assert.deepEqual(get(r, 'subroot').keys, { count: 0, fingerprints: [] })
        assert.equal(get(r, 'daemon').keys, undefined)
        // never logged in with a terminal
        assert.equal(get(r, 'subroot').lastLogin, undefined)
    })

    it('as subroot (sudo wants a password): nothing root-only, no own rules', () => {
        const r = parseAccounts(DEBIAN_SUBROOT)
        assert.deepEqual([r.user, r.access, r.shadowRead, r.sudoersRead], ['subroot', 'self', false, false])
        assert.deepEqual(r.mySudo, ['sudo: a password is required'])
        assert.equal(get(r, 'subroot').sudo, undefined)
        assert.ok(get(r, 'subroot').current)
        assert.ok(!get(r, 'ops').current)
    })

    it('as admin2 (NOPASSWD: ALL): /etc/shadow states, the sudoers rules with a User_Alias, every key through sudo -n', () => {
        const r = parseAccounts(DEBIAN_ADMIN2)
        assert.deepEqual([r.access, r.shadowRead, r.sudoersRead, r.keysAsRoot, r.sudoError], ['sudo', true, true, true, undefined])
        assert.deepEqual(names(r, isAdmin), ['root', 'subroot', 'ops', 'alice', 'locked', 'keyed', 'admin2'])
        assert.deepEqual(summarize(r), { people: 9, admins: 7, system: 21, systemWithShell: 1 })
        assert.deepEqual(r.adminGroups, ['sudo'])

        const alice = get(r, 'alice').sudo
        assert.deepEqual(alice, {
            known: true, groups: ['sudo'], all: true, nopasswd: false,
            rules: [{ file: '/etc/sudoers', line: '%sudo\tALL=(ALL:ALL) ALL', group: 'sudo', nopasswd: false, all: true }],
        })
        assert.deepEqual(get(r, 'admin2').sudo?.rules.map(x => [x.file, x.nopasswd, x.all]), [['/etc/sudoers.d/admin2', true, true]])
        assert.deepEqual(get(r, 'ops').sudo?.rules.map(x => [x.file, x.nopasswd, x.all]), [['/etc/sudoers.d/ops', true, false]])
        // User_Alias TEAM = keyed, \ locked → apt only, with a password; old.bak is skipped by sudo
        assert.deepEqual(get(r, 'keyed').sudo?.rules.map(x => [x.file, x.line, x.all]), [['/etc/sudoers.d/team', 'TEAM ALL=(root) /usr/bin/apt  # updates only', false]])
        assert.deepEqual(get(r, 'locked').sudo?.rules.length, 1)
        assert.equal(get(r, 'expired').sudo, undefined)

        const now = r.now
        assert.equal(now, 1794792650000)
        assert.deepEqual(get(r, 'alice').password, {
            state: 'set', lastChange: 20773 * DAY, mustChange: false, expires: undefined, passwordExpired: false, accountExpires: undefined, accountExpired: false,
        })
        assert.equal(get(r, 'locked').password?.state, 'locked')
        assert.ok(isLocked(get(r, 'locked')))
        // no password (key login still works): not locked
        assert.equal(get(r, 'keyed').password?.state, 'nopassword')
        assert.ok(!isLocked(get(r, 'keyed')))
        assert.deepEqual([get(r, 'expired').password?.mustChange, get(r, 'expired').password?.passwordExpired], [true, true])
        assert.deepEqual([get(r, 'gone').password?.accountExpires, get(r, 'gone').password?.accountExpired], [DAY, true])
        assert.ok(isLocked(get(r, 'gone')))
        assert.equal(get(r, 'root').password?.state, 'nopassword')

        assert.deepEqual(get(r, 'keyed').keys, {
            count: 2, fingerprints: [
                '256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)',
                '2048 SHA256:w5ciZSkWJ9b1VPu6ZdPjEMm4fCad2NoKhDKJs2yyWMk ci-deploy (RSA)',
            ],
        })
        assert.deepEqual(get(r, 'root').keys, { count: 0, fingerprints: [] })
        assert.ok(get(r, 'admin2').current)
    })

    it('as root: no sudo needed, same rules', () => {
        const r = parseAccounts(DEBIAN_ROOT)
        assert.deepEqual([r.uid, r.user, r.access, r.shadowRead, r.sudoersRead, r.keysAsRoot, r.sudoError], [0, 'root', 'root', true, true, true, undefined])
        assert.deepEqual(r.mySudo, [])
        assert.ok(get(r, 'root').current)
        assert.deepEqual(get(r, 'root').sudo?.rules.map(x => x.line), ['root\tALL=(ALL:ALL) ALL'])
        assert.deepEqual(get(r, 'keyed').keys, get(parseAccounts(DEBIAN_ADMIN2), 'keyed').keys)
    })
})

describe('user accounts: Alpine (BusyBox)', () => {
    it('as bob: no login.defs (UID_MIN 1000), no lastlog, no wtmp, wheel assumed, BusyBox tools', () => {
        const r = parseAccounts(ALPINE_BOB)
        assert.deepEqual([r.user, r.uidMin, r.access, r.lastLogSource, r.shadowRead, r.sudoersRead], ['bob', 1000, 'self', undefined, false, false])
        assert.deepEqual(names(r, a => a.person), ['root', 'subroot', 'bob', 'carol'])
        // /bin/sync, /sbin/shutdown, /sbin/halt are not login shells
        assert.deepEqual(names(r, a => !a.person && a.loginShell), [])
        assert.deepEqual(r.adminGroups, ['wheel'])
        assert.deepEqual(get(r, 'bob').sudo, { known: false, groups: ['wheel'], rules: [], all: true, nopasswd: false })
        assert.deepEqual(get(r, 'bob').groups, ['bob', 'wheel'])
        assert.equal(get(r, 'bob').lastLogin, undefined)
        assert.equal(get(r, 'subroot').keys, 'denied')
        assert.deepEqual(r.tools, ['passwd', 'adduser', 'addgroup', 'delgroup'])
    })

    it('as root: shadow (passwd -l → locked), the %wheel rule', () => {
        const r = parseAccounts(ALPINE_ROOT)
        assert.deepEqual([r.access, r.shadowRead, r.sudoersRead], ['root', true, true])
        assert.equal(get(r, 'carol').password?.state, 'locked')
        assert.equal(get(r, 'bob').password?.state, 'set')
        assert.equal(get(r, 'root').password?.state, 'nopassword')
        assert.deepEqual(get(r, 'bob').sudo?.rules.map(x => [x.file, x.group, x.all]), [['/etc/sudoers.d/wheel', 'wheel', true]])
        assert.deepEqual(names(r, isAdmin), ['root', 'subroot', 'bob'])
        assert.deepEqual(get(r, 'subroot').keys, { count: 1, fingerprints: ['256 SHA256:UYlqh/M3g8bTqvO39IgFYmr21MvvGj6X8F9uTVRSQ0o subroot@pc (ED25519)'] })
    })
})

describe('user accounts: parts', () => {
    it('lastlog2 (util-linux, Arch) and lastlog lines, local logins without an address', () => {
        const m = parseLastlog([
            'Username         Port     From                                       Latest ',
            'alice            pts/0    172.17.0.1                                 Mon Nov 16 01:26:05 +0000 2026',
            'bob              tty1                                                Sun Nov 15 22:10:00 +0900 2026',
            'carol                                                                **Never logged in**',
        ], 'lastlog2')
        assert.deepEqual([...m], [
            ['alice', { time: utc('2026-11-16T01:26:05Z'), port: 'pts/0', from: '172.17.0.1', source: 'lastlog2' }],
            ['bob', { time: utc('2026-11-15T13:10:00Z'), port: 'tty1', from: undefined, source: 'lastlog2' }],
        ])
    })

    it('falls back to wtmp (`last`) for the last login when there is no lastlog', () => {
        const out = [
            'x', ACCOUNTS_MARKER, '@@uid 1000', '@@user dev', '@@now 1794792650', '@@tz +0000', '@@source file',
            '@@passwd', 'dev:x:1000:1000:Dev User,,,:/home/dev:/bin/zsh', '@@group', 'dev:x:1000:', '@@access self',
            '@@last', 'dev      pts/1        10.0.0.5         Mon Nov 16 00:10:00 2026 - Mon Nov 16 00:20:00 2026  (00:10)',
            'dev      pts/0        10.0.0.4         Sun Nov 15 23:00:00 2026 - Sun Nov 15 23:05:00 2026  (00:05)',
            '@@keys', 'dev\t0', '@@tools', '@@end',
        ].join('\n')
        const r = parseAccounts(out)
        const dev = get(r, 'dev')
        assert.deepEqual(dev.lastLogin, { time: utc('2026-11-16T00:10:00Z'), port: 'pts/1', from: '10.0.0.5', source: 'wtmp' })
        assert.deepEqual([dev.gecos, dev.person, dev.current, dev.directory], ['Dev User', true, true, false])
        assert.deepEqual(r.tools, [])
    })

    it('marks accounts that are not in /etc/passwd (LDAP / SSSD) and cuts at the limit', () => {
        const passwd = Array.from({ length: 5001 }, (_, i) => `u${i}:x:${10000 + i}:100::/home/u${i}:/bin/bash`)
        const r = parseAccounts([ACCOUNTS_MARKER, '@@source getent', '@@user u1', '@@passwd', ...passwd, '@@local', 'root', 'u0', '@@end'].join('\n'))
        assert.equal(r.truncated, true)
        assert.equal(r.accounts.length, 5000)
        assert.deepEqual([get(r, 'u0').directory, get(r, 'u1').directory], [false, true])
    })

    it('rejects output without the marker', () => {
        assert.throws(() => parseAccounts('sh: syntax error'))
    })

    it('shadow: password expiry with maximum days, inactive days, account expiry', () => {
        const now = 20000 * DAY
        const m = parseShadow(['a:set:19900:0:90:7:::', 'b:set:19900:0:90:7:30::', 'c:empty:19990:0:99999:7::20001', 'd:set:19990:0:99999:7::19999', 'x:weird:1'], now)
        assert.deepEqual([m.get('a')?.expires, m.get('a')?.passwordExpired], [19990 * DAY, true])
        assert.equal(m.get('b')?.passwordExpired, false)
        assert.deepEqual([m.get('c')?.state, m.get('c')?.accountExpired], ['empty', false])
        assert.equal(m.get('d')?.accountExpired, true)
        assert.equal(m.has('x'), false)
    })

    it('sudoers: user lists, #uid, %:group, negation, aliases in aliases, tags', () => {
        const specs = parseSudoers([
            '/etc/sudoers\tUser_Alias OPS = alice, %devs : WEB = OPS, bob',
            '/etc/sudoers\tWEB web1 = (www-data) NOPASSWD:SETENV: /usr/bin/systemctl reload nginx',
            '/etc/sudoers\talice, #1005, !carol ALL = (ALL) ALL',
            '/etc/sudoers\t%:admins ALL=(ALL:ALL) NOPASSWD: ALL',
            '/etc/sudoers\tDefaults:alice !requiretty',
            '/etc/sudoers\tCmnd_Alias PKG = /usr/bin/apt',
            '/etc/sudoers\t#includedir /etc/sudoers.d',
        ])
        assert.deepEqual(specs.map(s => [s.who, s.nopasswd, s.all]), [
            [['alice', '%devs', 'bob'], true, false],
            [['alice', '#1005'], false, true],
            [['%:admins'], true, true],
        ])
    })

    it('sudo -l of this account', () => {
        assert.deepEqual(parseSudoList([
            'Matching Defaults entries for ops on web:', '    env_reset', '', 'User ops may run the following commands on web:',
            '    (root) NOPASSWD: /usr/bin/systemctl, /usr/bin/journalctl', '    (ALL : ALL) ALL',
        ]).map(r => [r.nopasswd, r.all]), [[true, false], [false, true]])
        assert.deepEqual(parseSudoList(['Sorry, user bob may not run sudo on web.']), [])
    })

    it('commands for a terminal: shadow-utils, BusyBox, root without sudo, quoted names', () => {
        const debian = { root: false, tools: ['useradd', 'usermod', 'chage', 'gpasswd', 'passwd', 'adduser'], group: 'sudo' }
        assert.equal(changeCommand('lock', 'alice', debian), "sudo usermod -L 'alice'")
        assert.equal(changeCommand('unlock', 'alice', debian), "sudo usermod -U 'alice'")
        assert.equal(changeCommand('expire', 'alice', debian), "sudo usermod -e 1 'alice'")
        assert.equal(changeCommand('unexpire', 'alice', debian), "sudo usermod -e '' 'alice'")
        assert.equal(changeCommand('mustChange', 'alice', debian), "sudo chage -d 0 'alice'")
        assert.equal(changeCommand('addAdmin', 'alice', debian), "sudo usermod -aG 'sudo' 'alice'")
        assert.equal(changeCommand('removeAdmin', 'alice', debian), "sudo gpasswd -d 'alice' 'sudo'")
        assert.equal(changeCommand('password', 'alice', { ...debian, root: true }), "passwd 'alice'")
        assert.equal(changeCommand('addAdmin', 'alice', { ...debian, group: undefined }), undefined)
        const busybox = { root: false, tools: ['passwd', 'adduser', 'addgroup', 'delgroup'], group: 'wheel' }
        assert.equal(changeCommand('lock', 'bob', busybox), "sudo passwd -l 'bob'")
        assert.equal(changeCommand('expire', 'bob', busybox), undefined)
        assert.equal(changeCommand('mustChange', 'bob', busybox), undefined)
        assert.equal(changeCommand('addAdmin', 'bob', busybox), "sudo addgroup 'bob' 'wheel'")
        assert.equal(changeCommand('removeAdmin', 'bob', busybox), "sudo delgroup 'bob' 'wheel'")
        assert.equal(addUserCommand('dev', debian), "sudo useradd -m 'dev' && sudo passwd 'dev'")
        assert.equal(addUserCommand('dev', busybox), "sudo adduser 'dev'")
        assert.equal(addUserCommand('dev', { root: true, tools: [] }), undefined)
        assert.ok(validAccountName('svc-backup.2'))
        assert.ok(!validAccountName('9lives') && !validAccountName("a'b") && !validAccountName('-rf'))
    })
})
