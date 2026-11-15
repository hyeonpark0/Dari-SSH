import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    allowCommands, crossCheck, enableUfwCommands, FIREWALL_MARKER, FIREWALL_SCRIPT, FirewallChain, FirewallReport, parseFirewall, parseNftRule,
    parsePortSpec, parseUfwRule, portVerdict, readCommand, touchesSsh, withSudo,
} from '../../src/ssh/firewall'
import { PORTS_MARKER } from '../../src/ssh/listeningPorts'
import {
    FIREWALLD_PASSWORD, FIREWALLD_SUDO, IPTABLES_SUDO, NFT_ROOT, NFT_SUDO, NONE_PASSWORD, NONE_SUDO, UFW_PASSWORD, UFW_SUDO,
} from './firewallFixtures'

const verdicts = (r: FirewallReport, ports: number[]): string => ports.map(p => `${p}:${portVerdict(r, p)}`).join(' ')
const findings = (r: FirewallReport): string[] => crossCheck(r).map(f => `${f.kind} ${f.port}${f.from ? ` from ${f.from.join(', ')}` : ''}${f.localOnly ? ' local' : ''}`)

describe('firewall', () => {
    it('the script reads the listening ports in the same run and never asks for a password', () => {
        assert.ok(FIREWALL_SCRIPT.includes(FIREWALL_MARKER))
        assert.ok(FIREWALL_SCRIPT.indexOf("echo '@@end'") < FIREWALL_SCRIPT.indexOf(PORTS_MARKER))
        assert.ok(FIREWALL_SCRIPT.includes('sudo -n "$@"'))
        assert.ok(!/sudo (?!-n)[a-z]/.test(FIREWALL_SCRIPT.replace(/sudo:/g, '')), 'every sudo is sudo -n')
        assert.doesNotMatch(FIREWALL_SCRIPT, /\b(ufw|firewall-cmd|nft|iptables) (allow|deny|delete|enable|disable|--add|--remove|add|insert|flush|-A|-I|-D)\b/)
    })

    it('ufw through passwordless sudo: defaults, numbered rules, application ports, sources, comments', () => {
        const r = parseFirewall(UFW_SUDO)
        assert.deepEqual([r.kind, r.active, r.via, r.needsRoot, r.uid, r.sshPort], ['ufw', true, 'sudo', false, 1000, 22])
        assert.deepEqual(r.defaults, { incoming: 'deny', outgoing: 'allow', routed: 'deny' })
        assert.equal(r.rules.length, 21)
        assert.deepEqual(r.rules[0], { action: 'allow', direction: 'in', ports: '22', protocol: 'tcp', id: '1', text: '22/tcp  ALLOW IN  Anywhere', remove: ['ufw delete 1'] })
        // the numbered list names the profile only; its port comes from the verbose list
        assert.deepEqual([r.rules[6].service, r.rules[6].ports, r.rules[6].protocol, r.rules[6].id], ['OpenSSH', '22', 'tcp', '7'])
        assert.deepEqual([r.rules[7].direction, r.rules[7].ports, r.rules[7].protocol], ['out', '53', 'udp'])
        assert.deepEqual([r.rules[8].iface, r.rules[9].from, r.rules[9].ports], ['eth0', '192.168.1.0/24', undefined])
        assert.deepEqual([r.rules[10].to, r.rules[10].comment, r.rules[11].action], ['172.17.0.2', 'db', 'reject'])
        assert.deepEqual(r.rules.filter(x => x.v6).map(x => x.id), ['13', '14', '15', '16', '17', '18', '19', '20', '21'])
        assert.ok(r.raw.startsWith('# sudo ufw status verbose\nStatus: active'))
        assert.ok(r.raw.includes('# sudo ufw status numbered\n'))
        assert.deepEqual(r.ports.map(p => p.port), [22, 8080])
        // 8080: nothing for it, so the default (deny) — except the rule for all ports from 192.168.1.0/24
        assert.equal(verdicts(r, [22, 23, 443, 2222, 5432, 8080, 9000]), '22:open 23:blocked 443:open 2222:open 5432:partial 8080:partial 9000:open')
        assert.deepEqual(findings(r), ['limited 8080 from 192.168.1.0/24', 'unused 443', 'unused 2222', 'unused 3306', 'unused 9000'])
    })

    it('ufw when sudo wants a password: needs root, active per ufw.conf, read in a terminal', () => {
        const r = parseFirewall(UFW_PASSWORD)
        assert.deepEqual([r.kind, r.active, r.via, r.needsRoot, r.sudoProblem], ['ufw', true, undefined, true, 'password'])
        assert.deepEqual([r.rules, crossCheck(r), portVerdict(r, 22)], [[], [], 'unknown'])
        assert.equal(readCommand(r.kind), 'ufw status verbose')
        assert.ok(r.raw.includes('ERROR: You need to be root to run this script'))
        // no sudo at all
        const none = parseFirewall(UFW_PASSWORD.replace('@@sudo ufw 1 sudo: a password is required', '@@sudo ufw 127 sudo: not found'))
        assert.equal(none.sudoProblem, 'missing')
    })

    it('firewalld through sudo: zones, services with their ports, rich rules, a trusted source zone', () => {
        const r = parseFirewall(FIREWALLD_SUDO)
        assert.deepEqual([r.kind, r.active, r.via, r.needsRoot], ['firewalld', true, 'sudo', false])
        assert.deepEqual(r.zones.map(z => [z.name, z.isDefault, z.target, z.sources]), [['public', true, 'default', []], ['trusted', false, 'ACCEPT', ['192.168.1.0/24']]])
        assert.deepEqual(r.defaults, { incoming: 'reject', outgoing: 'allow' })
        assert.deepEqual(r.rules.map(x => [x.service ?? '', x.ports ?? '', x.protocol ?? '', x.from ?? '', x.action]), [
            ['cockpit', '9090', 'tcp', '', 'allow'],
            ['dhcpv6-client', '546', 'udp', '', 'allow'],
            ['http', '80', 'tcp', '', 'allow'],
            ['ssh', '22', 'tcp', '', 'allow'],
            ['', '443', 'tcp', '', 'allow'],
            ['', '60000:61000', 'udp', '', 'allow'],
            ['', '', '', '203.0.113.9', 'reject'],
            ['', '5432', 'tcp', '10.0.0.0/8', 'allow'],
            ['', '', '', '192.168.1.0/24', 'allow'],
        ])
        assert.deepEqual(r.rules[5].remove, ['firewall-cmd --permanent --zone=public --remove-port=60000-61000/udp', 'firewall-cmd --reload'])
        assert.deepEqual(r.rules[7].remove, [
            'firewall-cmd --permanent --zone=public --remove-rich-rule=\'rule family="ipv4" source address="10.0.0.0/8" port port="5432" protocol="tcp" accept\'',
            'firewall-cmd --reload',
        ])
        assert.equal(r.rules[8].remove, undefined, 'a zone target is not a rule to delete')
        assert.ok(r.raw.includes('# sudo firewall-cmd --zone=trusted --list-all\ntrusted (active)'))
        assert.equal(verdicts(r, [22, 80, 5432, 8080]), '22:open 80:open 5432:partial 8080:partial')
        assert.deepEqual(findings(r), ['limited 8080 from 192.168.1.0/24', 'unused 80', 'unused 443', 'unused 9090'])
        assert.deepEqual(allowCommands(r, '8080', 'tcp'), ['firewall-cmd --permanent --zone=public --add-port=8080/tcp', 'firewall-cmd --reload'])
    })

    it('firewalld without polkit and with sudo wanting a password: needs root', () => {
        const r = parseFirewall(FIREWALLD_PASSWORD)
        assert.deepEqual([r.kind, r.active, r.needsRoot, r.sudoProblem, r.variant], ['firewalld', undefined, true, 'password', 'nf_tables'])
        assert.deepEqual(r.installed, ['firewalld', 'nftables', 'iptables'])
        assert.equal(readCommand(r.kind), 'firewall-cmd --list-all')
    })

    it('nftables through sudo: policies, sets of ports, sources, IPv6-only rules, handles to delete', () => {
        const r = parseFirewall(NFT_SUDO)
        assert.deepEqual([r.kind, r.active, r.via], ['nftables', true, 'sudo'])
        assert.deepEqual(r.installed, ['ufw', 'nftables', 'iptables'])
        assert.deepEqual(r.defaults, { incoming: 'drop', outgoing: 'accept', routed: 'drop' })
        assert.deepEqual(r.chains.map(c => `${c.family} ${c.table} ${c.name} ${c.hook} ${c.policy} ${c.rules.length}`), [
            'inet filter input input drop 9', 'inet filter forward forward drop 0', 'inet filter output output accept 0',
        ])
        const byId = (id: string) => r.rules.find(x => x.id === id)!
        assert.deepEqual([byId('4').established, byId('5').iface, byId('6').protocol], [true, 'lo', 'icmp'])
        assert.deepEqual([byId('9').ports, byId('9').protocol], ['80,443', 'tcp'])
        assert.deepEqual([byId('10').from, byId('11').ports, byId('11').protocol, byId('12').action], ['10.0.0.0/8', '60000:61000', 'udp', 'deny'])
        assert.deepEqual([byId('13').v6, byId('13').from, byId('13').text], [true, '2001:db8::/32', 'ip6 saddr 2001:db8::/32 tcp dport 3000 counter packets 0 bytes 0 accept'])
        assert.deepEqual(byId('7').remove, ['nft delete rule inet filter input handle 7'])
        assert.equal(verdicts(r, [22, 23, 80, 443, 3000, 5432, 8080]), '22:open 23:blocked 80:open 443:open 3000:blocked 5432:partial 8080:blocked')
        assert.deepEqual(findings(r), ['blocked 8080', 'unused 80', 'unused 443'])
        assert.deepEqual(allowCommands(r, '8080', 'tcp'), ['nft insert rule inet filter input tcp dport 8080 accept'])
        assert.deepEqual(allowCommands(r, '60000:61000', 'udp'), ['nft insert rule inet filter input udp dport 60000-61000 accept'])
    })

    it('nftables as root: read as is', () => {
        const r = parseFirewall(NFT_ROOT)
        assert.deepEqual([r.kind, r.via, r.uid, r.sshPort], ['nftables', 'root', 0, undefined])
        assert.ok(r.raw.startsWith('# ufw status verbose\nStatus: inactive'))
        assert.equal(withSudo(allowCommands(r, '8080', 'tcp')!, r.uid === 0), 'nft insert rule inet filter input tcp dport 8080 accept')
    })

    it('iptables (nf_tables): the iptables-nft tables in nft do not count as nftables; iptables -S rules', () => {
        const r = parseFirewall(IPTABLES_SUDO)
        assert.deepEqual([r.kind, r.variant, r.via], ['iptables', 'nf_tables', 'sudo'])
        assert.deepEqual(r.defaults, { incoming: 'drop', outgoing: 'accept', routed: 'accept' })
        const input = r.rules.filter(x => x.chain === 'INPUT' && !x.v6)
        assert.deepEqual(input.map(x => [x.action, x.ports ?? '', x.protocol ?? '', x.from ?? '', x.established ?? false, x.iface ?? '']), [
            ['allow', '', '', '', true, ''],
            ['allow', '', '', '', false, 'lo'],
            ['allow', '22', 'tcp', '', false, ''],
            ['allow', '80,443', 'tcp', '', false, ''],
            ['allow', '5432', 'tcp', '10.0.0.0/8', false, ''],
            ['allow', '60000:61000', 'udp', '', false, ''],
            ['reject', '23', 'tcp', '', false, ''],
        ])
        assert.deepEqual(input[2].remove, ['iptables -D INPUT -p tcp -m tcp --dport 22 -j ACCEPT'])
        assert.deepEqual(r.rules.filter(x => x.v6).map(x => x.remove), [['ip6tables -D INPUT -p tcp -m tcp --dport 22 -j ACCEPT']])
        assert.equal(verdicts(r, [22, 23, 443, 8080]), '22:open 23:blocked 443:open 8080:blocked')
        assert.deepEqual(findings(r), ['blocked 8080', 'unused 80', 'unused 443'])
        assert.deepEqual(allowCommands(r, '8080', 'tcp'), ['iptables -I INPUT -p tcp --dport 8080 -j ACCEPT'])
    })

    it('nothing configured: no active firewall, every port open; unreadable without sudo', () => {
        const r = parseFirewall(NONE_SUDO)
        assert.deepEqual([r.kind, r.active, r.needsRoot, r.error], [undefined, false, false, undefined])
        assert.deepEqual([r.rules, crossCheck(r), portVerdict(r, 8080)], [[], [], 'open'])
        assert.equal(allowCommands(r, '80', 'tcp'), undefined)
        const p = parseFirewall(NONE_PASSWORD)
        // ufw.conf says off: the guess is the next one that could not be read
        assert.deepEqual([p.kind, p.active, p.needsRoot, p.sudoProblem], ['nftables', undefined, true, 'password'])
        assert.throws(() => parseFirewall('Permission denied'), /unexpected output/)
    })

    it('a server without any firewall tool', () => {
        const r = parseFirewall([FIREWALL_MARKER, '@@uid 1000', '@@ssh 10.0.0.9 50000 10.0.0.5 2222', '@@end'].join('\n'))
        assert.deepEqual([r.kind, r.active, r.installed, r.sshPort, r.ports], [undefined, false, [], 2222, []])
    })

    it('ufw rule lines', () => {
        assert.deepEqual(parseUfwRule('[ 3] 80,443/tcp (v6)           DENY IN     2001:db8::/32 (v6)'), {
            action: 'deny', direction: 'in', ports: '80,443', protocol: 'tcp', from: '2001:db8::/32', v6: true, id: '3',
            text: '80,443/tcp (v6)  DENY IN  2001:db8::/32 (v6)', remove: ['ufw delete 3'],
        })
        assert.deepEqual(parseUfwRule('WWW Full                   ALLOW IN    Anywhere'), { action: 'allow', direction: 'in', service: 'WWW Full', text: 'WWW Full  ALLOW IN  Anywhere' })
        assert.equal(parseUfwRule('Anywhere                   ALLOW IN    10.0.0.0/8 22/tcp')?.unknown, true)
        assert.equal(parseUfwRule('[19] 53/udp (v6)               ALLOW OUT   Anywhere (v6)              (out)')?.from, undefined)
        assert.equal(parseUfwRule('To                         Action      From'), undefined)
    })

    it('nftables rule lines', () => {
        const chain: FirewallChain = { family: 'inet', table: 'filter', name: 'input', hook: 'input', policy: 'drop', managed: false, rules: [] }
        assert.equal(parseNftRule('counter packets 3 bytes 180 # handle 9', chain), undefined)
        assert.equal(parseNftRule('jump my_chain # handle 9', chain)?.unknown, true)
        assert.equal(parseNftRule('tcp dport 22 ct state new limit rate 5/minute accept', chain)?.unknown, true)
        assert.deepEqual(parseNftRule('ip saddr { 10.0.0.1, 10.0.0.2 } tcp dport ssh accept comment "admins" # handle 4', chain), {
            action: 'allow', direction: 'in', ports: 'ssh', protocol: 'tcp', from: '10.0.0.1, 10.0.0.2', comment: 'admins', unknown: true,
            chain: 'inet filter input', id: '4', text: 'ip saddr { 10.0.0.1, 10.0.0.2 } tcp dport ssh accept comment "admins"',
            remove: ['nft delete rule inet filter input handle 4'],
        })
        assert.equal(parseNftRule('tcp dport 23 reject with tcp reset', chain)?.action, 'reject')
    })

    it('a rule the module cannot read makes the verdict unknown, not blocked', () => {
        const r = parseFirewall(NFT_SUDO)
        r.chains[0].rules.splice(3, 0, { action: 'allow', direction: 'in', unknown: true, text: 'jump custom' })
        assert.equal(portVerdict(r, 8080), 'unknown')
        assert.deepEqual(findings(r), ['unused 80', 'unused 443'])
    })

    it('port specs, sudo, turning ufw on, rules that could cut off SSH', () => {
        assert.deepEqual(parsePortSpec('8080'), { port: '8080', protocol: 'tcp' })
        assert.deepEqual(parsePortSpec(' 60000-61000/UDP '), { port: '60000:61000', protocol: 'udp' })
        for (const bad of ['', '0', '70000', '80/icmp', '90:80', '22; rm -rf /', 'http']) {
            assert.equal(parsePortSpec(bad), undefined, bad)
        }
        assert.equal(withSudo(['ufw allow 22/tcp', 'ufw enable'], false), 'sudo ufw allow 22/tcp && sudo ufw enable')
        assert.deepEqual(enableUfwCommands(2222), ['ufw allow 2222/tcp', 'ufw enable'])
        const ufw = parseFirewall(UFW_SUDO)
        assert.deepEqual(ufw.rules.filter(x => touchesSsh(x, 22)).map(x => x.id), ['1', '7', '10', '13', '18'], 'port 22, OpenSSH, everything from 192.168.1.0/24')
        assert.deepEqual(ufw.rules.filter(x => touchesSsh(x, 2222)).map(x => x.id), ['5', '10', '16'])
        const nft = parseFirewall(NFT_SUDO)
        assert.deepEqual(nft.rules.filter(x => touchesSsh(x, 22)).map(x => x.id), ['4', '7'], 'established connections, port 22')
        const fwd = parseFirewall(FIREWALLD_SUDO)
        assert.deepEqual(fwd.rules.filter(x => touchesSsh(x, 22)).map(x => x.text), ['public: service ssh', 'trusted: target ACCEPT'])
    })
})
