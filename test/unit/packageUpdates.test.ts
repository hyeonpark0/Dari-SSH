import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { parseUpdates, refreshCommand, UPDATES_MARKER, upgradeAllCommand, upgradeOneCommand } from '../../src/ssh/packageUpdates'

const head = (pm: string, extra: string[] = []) => ['motd', UPDATES_MARKER, '@@uid 1000', '@@now 1000000', '@@kernel 6.1.0-9-amd64', ...extra, `@@pm ${pm}`]
const out = (...lines: string[]) => [...lines, '@@end', ''].join('\n')

describe('package updates', () => {
    it('apt (Debian 12.0): security suites first, current versions, lists age, pending reboot', () => {
        const r = parseUpdates(out(
            ...head('apt', ['@@reboot', 'linux-image-6.1.0-99-amd64']), '@@age 999305', '@@list', 'Listing...',
            'base-files/oldstable 12.4+deb12u15 amd64 [upgradable from: 12.4]',
            'apt/oldstable-security 2.6.2 amd64 [upgradable from: 2.6.1]',
            'bsdutils/oldstable 1:2.38.1-5+deb12u3 amd64 [upgradable from: 1:2.38.1-5+b1]',
            'libgcrypt20/oldstable,oldstable-security 1.10.1-3+deb12u1 amd64 [upgradable from: 1.10.1-3]',
            'openssl/noble-updates,noble-security 3.0.13-0ubuntu3.4 amd64 [upgradable from: 3.0.13-0ubuntu3.1]',
        ))
        assert.equal(r.manager, 'apt')
        assert.deepEqual(r.updates.map(u => [u.name, u.security]), [
            ['apt', true], ['libgcrypt20', true], ['openssl', true], ['base-files', false], ['bsdutils', false],
        ])
        assert.deepEqual(r.updates[3], { name: 'base-files', repo: 'oldstable', available: '12.4+deb12u15', arch: 'amd64', current: '12.4', security: false })
        assert.equal(r.listsAgeSeconds, 695)
        assert.deepEqual([r.rebootRequired, r.rebootReasons, r.noLists], [true, ['linux-image-6.1.0-99-amd64'], false])
    })

    it('apt without any package lists', () => {
        const r = parseUpdates(out(...head('apt'), '@@age ', '@@list', 'Listing...'))
        assert.deepEqual([r.updates.length, r.noLists, r.listsAgeSeconds], [0, true, undefined])
    })

    it('dnf (Rocky 9.0): wrapped long names, installed versions, security advisories, a newer kernel', () => {
        const r = parseUpdates(out(
            ...head('dnf'), '@@list', '',
            'acl.x86_64                             2.4.0-1.el9_8                      baseos',
            'vim-minimal.x86_64                     2:8.2.2637-26.el9_8.23             baseos',
            'python3-a-very-long-package-name-that-wraps.noarch',
            '                                       1.2-3.el9                          appstream',
            'Obsoleting Packages',
            'grub2-tools.x86_64                     1:2.06-77.el9                      baseos',
            '@@rc 100', '@@security',
            'RLSA-2026:42736 Important/Sec. acl-2.4.0-1.el9_8.x86_64',
            '@@installed', 'acl.x86_64 2.3.1-3.el9', 'vim-minimal.x86_64 8.2.2637-16.el9_0.3',
            '@@newkernel 5.14.0-611.el9.x86_64',
        ))
        assert.deepEqual(r.updates.map(u => [u.name, u.arch, u.current, u.available, u.repo, u.security]), [
            ['acl', 'x86_64', '2.3.1-3.el9', '2.4.0-1.el9_8', 'baseos', true],
            ['python3-a-very-long-package-name-that-wraps', 'noarch', undefined, '1.2-3.el9', 'appstream', false],
            ['vim-minimal', 'x86_64', '8.2.2637-16.el9_0.3', '2:8.2.2637-26.el9_8.23', 'baseos', false],
        ])
        assert.deepEqual([r.rebootRequired, r.rebootReasons], [true, ['kernel 5.14.0-611.el9.x86_64']])
    })

    it('dnf with an empty cache, or failing', () => {
        assert.equal(parseUpdates(out(...head('dnf'), '@@list', "Error: Cache-only enabled but no cache for 'baseos'", '@@rc 1')).noLists, true)
        const failed = parseUpdates(out(...head('yum'), '@@list', 'Error: Failed to download metadata for repo', '@@rc 1'))
        assert.equal(failed.error, 'Error: Failed to download metadata for repo')
    })

    it('apk (Alpine 3.20.0), zypper (Tumbleweed), pacman (Arch)', () => {
        const apk = parseUpdates(out(...head('apk'), '@@age 999990', '@@list',
            'busybox-binsh-1.36.1-r31 x86_64 {busybox} (GPL-2.0-only) [upgradable from: busybox-binsh-1.36.1-r28]',
            'ca-certificates-bundle-20261020-r0 x86_64 {ca-certificates} (MPL-2.0 AND MIT) [upgradable from: ca-certificates-bundle-20240226-r0]'))
        assert.deepEqual(apk.updates.map(u => [u.name, u.current, u.available]), [
            ['busybox-binsh', '1.36.1-r28', '1.36.1-r31'], ['ca-certificates-bundle', '20240226-r0', '20261020-r0'],
        ])
        const noIndex = parseUpdates(out(...head('apk'), '@@age ', '@@list', 'WARNING: opening from cache https://dl-cdn.alpinelinux.org/alpine/v3.20/main: No such file or directory'))
        assert.equal(noIndex.noLists, true)
        const zypper = parseUpdates(out(...head('zypper'), '@@list',
            'S  | Repository                 | Name               | Current Version | Available Version | Arch',
            '---+----------------------------+--------------------+-----------------+-------------------+-------',
            'v  | openSUSE-Tumbleweed-Update | openSUSE-build-key | 1.0-68.1        | 1.0-69.1          | x86_64'))
        assert.deepEqual(zypper.updates, [{ name: 'openSUSE-build-key', repo: 'openSUSE-Tumbleweed-Update', current: '1.0-68.1', available: '1.0-69.1', arch: 'x86_64', security: false }])
        const pacman = parseUpdates(out(...head('pacman'), '@@age 999475', '@@list', 'coreutils 9.12-2 -> 9.12-3', 'dbus 1.16.2-2 -> 1.16.4-1', '@@newkernel installed'))
        assert.deepEqual(pacman.updates.map(u => `${u.name} ${u.current} ${u.available}`), ['coreutils 9.12-2 9.12-3', 'dbus 1.16.2-2 1.16.4-1'])
        assert.deepEqual(pacman.rebootReasons, ['linux'])
    })

    it('no package manager, and output without the marker', () => {
        assert.equal(parseUpdates(out(UPDATES_MARKER, '@@uid 0')).manager, undefined)
        assert.throws(() => parseUpdates('sh: syntax error'), /unexpected output/)
    })

    it('commands: refresh needs root for apt/apk/zypper, upgrades run with sudo unless root', () => {
        assert.deepEqual(refreshCommand('apt'), { command: 'apt-get update', needsRoot: true })
        assert.deepEqual(refreshCommand('dnf'), { command: 'dnf -q makecache', needsRoot: false })
        assert.equal(refreshCommand('pacman'), undefined)
        assert.equal(upgradeAllCommand('apt', false), 'sudo apt-get update && sudo apt-get upgrade')
        assert.equal(upgradeAllCommand('pacman', true), 'pacman -Syu')
        assert.equal(upgradeOneCommand('apt', false, 'libgcrypt20'), 'sudo apt-get install --only-upgrade libgcrypt20')
        assert.equal(upgradeOneCommand('dnf', true, 'vim-minimal'), 'dnf upgrade vim-minimal')
        assert.equal(upgradeOneCommand('pacman', false, 'dbus'), undefined, 'Arch: whole-system upgrades only')
        assert.throws(() => upgradeOneCommand('apt', false, 'x; rm -rf /'), /not a package name/)
    })
})
