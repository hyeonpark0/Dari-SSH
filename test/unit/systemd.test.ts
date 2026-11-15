import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    actionCommand, catCommand, classifySudoError, isAccessDenied, isNotable, isUnitName, journalScript, listScript, parseServiceList,
    SERVICES_MARKER, shortName, statusCommand, terminalActionCommand,
} from '../../src/ssh/systemd'

// Real output of systemd 252 (Debian 12), trimmed
const UNITS = `apt-daily.service                    loaded    inactive dead    Daily apt download activities
auditd.service                       not-found inactive dead    auditd.service
dari-broken.service                  loaded    failed   failed  Dari broken service
dari-demo.service                    loaded    active   running Dari demo ticker
getty@tty1.service                   loaded    active   running Getty on tty1
NetworkManager.service               not-found inactive dead    NetworkManager.service
ssh.service                          loaded    active   running OpenBSD Secure Shell server
systemd-journal-flush.service        loaded    active   exited  Flush Journal to Persistent Storage
systemd-networkd.service             loaded    inactive dead    Network Configuration`

const FILES = `apt-daily.service                      static          -
autovt@.service                        alias           -
cryptdisks.service                     masked          enabled
dari-broken.service                    enabled         enabled
dari-demo.service                      enabled         enabled
dari-off.service                       disabled        enabled
getty@.service                         enabled         enabled
ssh.service                            enabled         enabled
sshd.service                           alias           -
systemd-networkd.service               disabled        enabled`

function output (body: string): string {
    return ['Last login: banner noise', SERVICES_MARKER, '@@uid 1001', body, '@@end', ''].join('\n')
}

describe('systemd services', () => {
    it('reads list-units and list-unit-files (systemd 252): failed first, then active, then inactive', () => {
        const list = parseServiceList(output(`@@units\n${UNITS}\n@@units-exit 0\n@@files\n${FILES}`))
        assert.equal(list.uid, 1001)
        assert.equal(list.problem, undefined)
        assert.deepEqual(list.services.map(s => [s.unit, s.active, s.enabled]), [
            ['dari-broken.service', 'failed', 'enabled'],
            ['dari-demo.service', 'active', 'enabled'],
            ['getty@tty1.service', 'active', ''],
            ['ssh.service', 'active', 'enabled'],
            ['systemd-journal-flush.service', 'active', ''],
            ['apt-daily.service', 'inactive', 'static'],
            // never loaded, but installed: worth starting
            ['dari-off.service', 'inactive', 'disabled'],
            ['systemd-networkd.service', 'inactive', 'disabled'],
        ])
        assert.deepEqual(list.services[1], { unit: 'dari-demo.service', load: 'loaded', active: 'active', sub: 'running', description: 'Dari demo ticker', enabled: 'enabled' })
        // inactive static units of systemd itself are hidden by default
        assert.deepEqual(list.services.filter(s => !isNotable(s)).map(s => s.unit), ['apt-daily.service'])
    })

    it('older systemd: ● before not-found units, no preset column', () => {
        const list = parseServiceList(output('@@units\n● auditd.service not-found inactive dead auditd.service\nnginx.service loaded active running A high performance web server\n@@units-exit 0\n@@files\nnginx.service enabled\n'))
        assert.deepEqual(list.services.map(s => [s.unit, s.description, s.enabled]), [['nginx.service', 'A high performance web server', 'enabled']])
    })

    it('tells why there is no list', () => {
        assert.equal(parseServiceList(output('@@missing')).problem, 'missing')
        assert.equal(parseServiceList(output('@@notrunning')).problem, 'notrunning')
        const failed = parseServiceList(output('@@units\nFailed to connect to bus: No such file or directory\n@@units-exit 1\n@@files'))
        assert.deepEqual([failed.problem, failed.error], ['failed', 'Failed to connect to bus: No such file or directory'])
        assert.throws(() => parseServiceList('sh: syntax error'), /unexpected output/)
    })

    it('the list script works with plain or sudo systemctl', () => {
        assert.match(listScript('sudo -n systemctl'), /^sudo -n systemctl list-units --type=service --all --plain --no-legend --no-pager 2>&1$/m)
        assert.match(listScript('systemctl'), /^\[ -d \/run\/systemd\/system \]/m)
    })

    it('only real service names reach the shell, quoted', () => {
        assert.ok(isUnitName('getty@tty1.service'))
        assert.ok(isUnitName('dev-disk-by\\x2duuid.service'))
        assert.ok(!isUnitName('getty@.service'), 'templates cannot be started')
        assert.ok(!isUnitName('nginx'))
        assert.ok(!isUnitName("x'; rm -rf /; '.service"))
        assert.ok(!isUnitName('-h.service'))
        assert.equal(actionCommand('sudo -n systemctl', 'restart', 'nginx.service'), "sudo -n systemctl restart 'nginx.service'")
        assert.equal(terminalActionCommand('stop', 'nginx.service'), "sudo systemctl stop 'nginx.service'")
        assert.equal(statusCommand('nginx.service', 10), "systemctl status --no-pager --full -n 10 'nginx.service' 2>&1")
        assert.equal(catCommand('nginx.service'), "systemctl cat --no-pager 'nginx.service' 2>&1")
        assert.throws(() => actionCommand('systemctl', 'stop', 'a b.service'), /not a service name/)
        assert.equal(shortName('nginx.service'), 'nginx')
    })

    it('reads the journal directly when allowed, through sudo -n when that works', () => {
        const lines = journalScript('nginx.service', 50).split('\n')
        assert.match(lines[0], /adm\|systemd-journal\|wheel'; then exec journalctl -f -n 50 --no-pager -u 'nginx.service'; fi$/)
        assert.match(lines[1], /^if sudo -n journalctl --version >\/dev\/null 2>&1; then exec sudo -n journalctl -f/)
        assert.equal(lines[2], "exec journalctl -f -n 50 --no-pager -u 'nginx.service'")
    })

    it('tells why sudo -n failed', () => {
        assert.equal(classifySudoError(1, 'sudo: a password is required'), 'password')
        assert.equal(classifySudoError(1, 'Sorry, user ops is not allowed to execute \'/usr/bin/systemctl restart x\' as root on box.'), 'denied')
        assert.equal(classifySudoError(1, 'alice is not in the sudoers file.  This incident will be reported.'), 'denied')
        assert.equal(classifySudoError(127, 'sh: sudo: not found'), 'missing')
        assert.equal(classifySudoError(1, 'Job for x.service failed because the control process exited with error code.'), 'other')
        assert.ok(isAccessDenied('Failed to restart dari-demo.service: Access denied'))
    })
})
