import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
    detectCsvDelimiter, detectInventoryFormat, expandHostPattern, formatImportSummary, hostFields, InventoryHost, joinGroup,
    parseCsvInventory, parseCsvRows, parseIniInventory, parseInventory, parseSshArgs, parseYamlInventory, planImport, shellSplit,
} from '../../src/config/inventoryImport'

const byName = (hosts: InventoryHost[]) => Object.fromEntries(hosts.map(h => [h.name, h]))

describe('inventory import: host ranges (DATA-27)', () => {
    it('expands numeric ranges and keeps leading zeros', () => {
        assert.deepEqual(expandHostPattern('web[01:03].example.com'), ['web01.example.com', 'web02.example.com', 'web03.example.com'])
        assert.deepEqual(expandHostPattern('db[8:10]'), ['db8', 'db9', 'db10'])
        assert.deepEqual(expandHostPattern('n[001:003]'), ['n001', 'n002', 'n003'])
        assert.deepEqual(expandHostPattern('x[:2]'), ['x0', 'x1', 'x2'])
    })
    it('expands letters, strides and several ranges', () => {
        assert.deepEqual(expandHostPattern('db-[a:c]'), ['db-a', 'db-b', 'db-c'])
        assert.deepEqual(expandHostPattern('h[1:9:4]'), ['h1', 'h5', 'h9'])
        assert.deepEqual(expandHostPattern('r[1:2]-[a:b]'), ['r1-a', 'r1-b', 'r2-a', 'r2-b'])
        assert.deepEqual(expandHostPattern('plain.example.com'), ['plain.example.com'])
    })
    it('rejects malformed ranges', () => {
        for (const bad of ['w[1-3]', 'w[3:1]', 'w[01:3]', 'w[1:3', 'w[a:3]', 'w[1:3:0]', 'w[0:99999]']) {
            assert.equal(typeof expandHostPattern(bad), 'string', bad)
        }
    })
})

describe('inventory import: ssh arguments', () => {
    it('splits like shlex', () => {
        assert.deepEqual(shellSplit('a "b c" d\'e f\' # comment'), ['a', 'b c', 'de f'])
        assert.deepEqual(shellSplit('k="x \\" y" a#b'), ['k=x " y', 'a#b'])
        assert.equal(typeof shellSplit('a "b'), 'string')
    })
    it('takes ProxyJump, ProxyCommand, keys and reports other options', () => {
        const f = { privateKeys: [] as string[], jumpHosts: [] as string[], skipped: [] as { name: string, reason: string }[] } as Parameters<typeof parseSshArgs>[1]
        parseSshArgs('-o ProxyJump=admin@bastion:2222,inner -o StrictHostKeyChecking=no -i ~/.ssh/k -A -p 2200 -o "ProxyCommand=ssh -W %h:%p gw" -C', f, 'ansible_ssh_common_args')
        assert.deepEqual(f.jumpHosts, ['admin@bastion:2222', 'inner'])
        assert.equal(f.proxyCommand, 'ssh -W %h:%p gw')
        assert.deepEqual(f.privateKeys, ['~/.ssh/k'])
        assert.equal(f.port, 2200)
        assert.equal(f.agentForward, true)
        assert.deepEqual(f.skipped.map(s => s.name), ['ansible_ssh_common_args: -o StrictHostKeyChecking', 'ansible_ssh_common_args: -C'])
        const g = { privateKeys: [] as string[], jumpHosts: [] as string[], skipped: [] } as Parameters<typeof parseSshArgs>[1]
        parseSshArgs('-J jump1 -o ProxyCommand none -o User deploy', g, 'x')
        assert.deepEqual([g.jumpHosts, g.proxyCommand, g.user], [['jump1'], undefined, 'deploy'])
    })
})

describe('inventory import: INI', () => {
    const ini = [
        '# comment',
        'mail.example.com',
        '',
        '[web]',
        'web[01:02].example.com ansible_user=deploy',
        'web03.example.com:2201 ansible_host=10.0.0.3   # comment',
        '',
        '[db]',
        'db1 ansible_host=10.0.1.1 ansible_port=5522 ansible_ssh_private_key_file=~/.ssh/db ansible_password=hunter2 http_port=8080',
        'db2 ansible_host=10.0.1.2 ansible_ssh_common_args=\'-o ProxyCommand="ssh -W %h:%p -q admin@gw"\'',
        'localhost ansible_connection=local',
        '',
        '[prod:children]',
        'web',
        'db',
        '',
        '[prod:vars]',
        'ansible_user = produser',
        'ansible_ssh_common_args=\'-o ProxyJump=bastion\'',
        'ntp_server=ntp.example.com',
        '',
        '[all:vars]',
        'ansible_user=root',
        'ansible_port=2222',
        'ansible_become_pass="{{ vault_become }}"',
        '',
        '[db:vars]',
        'ansible_user=dba',
    ].join('\n')

    it('reads groups, children, ranges and host:port', () => {
        const r = parseIniInventory(ini)
        assert.deepEqual(r.problems, [])
        const h = byName(r.hosts)
        assert.deepEqual(Object.keys(h).sort(), ['db1', 'db2', 'mail.example.com', 'web01.example.com', 'web02.example.com', 'web03.example.com'])
        assert.equal(h['mail.example.com'].group, undefined)
        assert.equal(h['web01.example.com'].group, 'prod/web')
        assert.equal(h.db1.group, 'prod/db')
        assert.equal(h['web03.example.com'].host, '10.0.0.3')
        assert.equal(h['web03.example.com'].port, 2201)
        assert.equal(h['web03.example.com'].line, 6)
        assert.deepEqual(r.excluded, [{ name: 'localhost', reason: 'ansible_connection=local (not SSH)' }])
    })

    it('host vars win over child group vars, over parent group vars, over all:vars', () => {
        const h = byName(parseIniInventory(ini).hosts)
        assert.equal(h['mail.example.com'].user, 'root', 'all:vars')
        assert.equal(h['mail.example.com'].port, 2222, 'all:vars port')
        assert.equal(h['web02.example.com'].user, 'deploy', 'host var over prod:vars')
        assert.equal(h.db2.user, 'dba', 'db:vars (depth 2) over prod:vars (depth 1)')
        assert.equal(h.db1.port, 5522, 'host var over all:vars')
        assert.equal(h['web03.example.com'].port, 2201, 'host:port over all:vars ansible_port')
        assert.equal(h.db1.user, 'dba')
    })

    it('maps keys, jump hosts and proxy commands; host args win over group args', () => {
        const h = byName(parseIniInventory(ini).hosts)
        assert.deepEqual(h.db1.privateKeys, ['~/.ssh/db'])
        assert.deepEqual(h.db1.jumpHosts, ['bastion'], 'from prod:vars')
        assert.equal(h.db2.proxyCommand, 'ssh -W %h:%p -q admin@gw')
        assert.deepEqual(h.db2.jumpHosts, [], 'the host\'s own ssh args replace the group\'s')
        assert.deepEqual(h['mail.example.com'].jumpHosts, [])
    })

    it('never keeps secrets and lists what was left out', () => {
        const h = byName(parseIniInventory(ini).hosts)
        const skipped = h.db1.skipped.map(s => `${s.name}:${s.reason}`).sort()
        assert.deepEqual(skipped, ['ansible_become_pass:secret', 'ansible_password:secret', 'http_port:other', 'ntp_server:other'])
        assert.ok(!JSON.stringify(h).includes('hunter2'))
    })

    it('reports malformed lines with their numbers', () => {
        const r = parseIniInventory([
            '[web',                    // 1
            'ignored-host',            // 2 (section could not be read)
            '[web:bogus]',             // 3
            '[db]',                    // 4
            'db1 ansible_port',        // 5
            'db2 "unclosed',           // 6
            'db[3:1]',                 // 7
            '[db:vars]',               // 8
            'novalue',                 // 9
            '[db:children]',           // 10
            'a b',                     // 11
            'db4',                     // 12 (ok: a child group)
        ].join('\r\n'))
        assert.deepEqual(r.problems.map(p => p.line), [1, 3, 5, 6, 7, 9, 11])
        assert.match(r.problems[0].message, /section header/)
        assert.deepEqual(r.hosts, [])
    })

    it('reports children cycles once and still imports the hosts', () => {
        const r = parseIniInventory('[a:children]\nb\n[b:children]\nc\n[c:children]\na\n[c]\nh1\n')
        assert.equal(r.problems.length, 1)
        assert.match(r.problems[0].message, /cycle \(a → b → c → a\)/)
        assert.equal(r.hosts.length, 1)
        assert.equal(r.hosts[0].group, 'a/b/c')
    })

    it('flags vault blobs and templates', () => {
        const r = parseIniInventory('h1 ansible_host="{{ lookup(\'env\', \'IP\') }}" token=$ANSIBLE_VAULT;1.1;AES256\n')
        const h = r.hosts[0]
        assert.equal(h.host, 'h1')
        assert.deepEqual(h.skipped.map(s => `${s.name}:${s.reason}`), ['ansible_host:template', 'token:secret'])
    })
})

describe('inventory import: YAML', () => {
    const yaml = `
all:
  vars:
    ansible_user: root
    ansible_port: 2222
  hosts:
    mail.example.com:
  children:
    prod:
      vars:
        ansible_user: produser
        ansible_ssh_common_args: -J bastion
      children:
        web:
          hosts:
            web[01:02].example.com:
              ansible_user: deploy
            web03.example.com:
              ansible_host: 10.0.0.3
              ansible_port: 2201
        db:
          vars: { ansible_user: dba }
          hosts:
            db1:
              ansible_password: !vault |
                $ANSIBLE_VAULT;1.1;AES256
                3061
              ansible_ssh_private_key_file: ~/.ssh/db
    staging:
      hosts:
        web01.example.com:
        stage1: ~
other_top:
  hosts:
    lonely:
`

    it('reads all / children / hosts / vars with Ansible precedence', () => {
        const r = parseYamlInventory(yaml)
        assert.deepEqual(r.problems, [])
        const h = byName(r.hosts)
        assert.deepEqual(Object.keys(h).sort(), ['db1', 'lonely', 'mail.example.com', 'stage1', 'web01.example.com', 'web02.example.com', 'web03.example.com'])
        assert.equal(h['mail.example.com'].user, 'root')
        assert.equal(h['web02.example.com'].user, 'deploy')
        assert.equal(h['web03.example.com'].port, 2201)
        assert.equal(h['web03.example.com'].host, '10.0.0.3')
        assert.equal(h.db1.user, 'dba')
        assert.equal(h.stage1.user, 'root')
        assert.deepEqual(h.db1.jumpHosts, ['bastion'])
        assert.deepEqual(h.db1.privateKeys, ['~/.ssh/db'])
        assert.deepEqual(h.db1.skipped, [{ name: 'ansible_password', reason: 'secret' }])
        assert.ok(!JSON.stringify(r).includes('3061'))
    })

    it('groups by the deepest group the host is listed in', () => {
        const h = byName(parseYamlInventory(yaml).hosts)
        assert.equal(h['web01.example.com'].group, 'prod/web')
        assert.deepEqual(h['web01.example.com'].groups, ['web', 'staging'])
        assert.equal(h.stage1.group, 'staging')
        assert.equal(h.lonely.group, 'other_top')
        assert.equal(h['mail.example.com'].group, undefined)
    })

    it('reports syntax errors with the line and structural problems by path', () => {
        const bad = parseYamlInventory('all:\n  hosts:\n    a: [1\n')
        assert.equal(bad.hosts.length, 0)
        assert.ok(bad.problems[0].line && bad.problems[0].line >= 3, JSON.stringify(bad.problems))
        const odd = parseYamlInventory('all:\n  hosts: [a, b]\n  children:\n    web:\n      hostz: {}\n      hosts:\n        w1: 5\n')
        assert.deepEqual(odd.problems.map(p => p.message), [
            'all: hosts must be a mapping of host names',
            'all › web: unknown key hostz (expected hosts, children or vars)',
            'all › web: the variables of host w1 must be a mapping',
        ])
        assert.equal(parseYamlInventory('- a\n- b\n').problems.length, 1)
    })

    it('does not run custom tags', () => {
        assert.equal(parseYamlInventory('all:\n  hosts:\n    a: !!js/function "function(){}"\n').problems.length, 1)
    })
})

describe('inventory import: CSV', () => {
    it('reads quoted fields, BOM, aliases and ; delimiter', () => {
        const csv = '﻿Name;Hostname;Port;User;Group;Key;Jump Host;Password;Owner\r\n' +
            'web-1;10.0.0.1;;deploy;Prod/Web;~/.ssh/id;bastion;secret1;"Kim; Lee"\r\n' +
            '"db ""main""";10.0.0.2;2222;;"Prod\\DB";;;;\r\n' +
            '\r\n' +
            'bad;10.0.0.3;99999;;;;;;\r\n' +
            ';;;;;;;;\r\n' +
            'x;10.0.0.4;;;;;;;;extra\r\n'
        const r = parseCsvInventory(csv)
        assert.equal(r.format, 'csv')
        assert.deepEqual(r.hosts.map(h => [h.name, h.host, h.port, h.user, h.group, h.privateKeys, h.jumpHosts, h.line]), [
            ['web-1', '10.0.0.1', 22, 'deploy', 'Prod/Web', ['~/.ssh/id'], ['bastion'], 2],
            ['db "main"', '10.0.0.2', 2222, undefined, 'Prod/DB', [], [], 3],
        ])
        assert.deepEqual(r.hosts[0].skipped, [{ name: 'Password', reason: 'secret' }, { name: 'Owner', reason: 'other' }])
        assert.deepEqual(r.hosts[1].skipped, [])
        assert.deepEqual(r.problems.map(p => p.line), [5, 7])
        assert.ok(!JSON.stringify(r).includes('secret1'))
    })

    it('detects the delimiter and handles tabs, commas and line breaks in quotes', () => {
        assert.equal(detectCsvDelimiter('host\tport\tuser'), '\t')
        assert.equal(detectCsvDelimiter('"a;b",host,port'), ',')
        assert.equal(detectCsvDelimiter('host'), ',')
        const rows = parseCsvRows('host,note\na,"x\ny"\nb,z', ',')
        assert.ok(Array.isArray(rows))
        assert.deepEqual(rows.map(r => [r.cells, r.line]), [[['host', 'note'], 1], [['a', 'x\ny'], 2], [['b', 'z'], 4]])
        const tsv = parseCsvInventory('host\tuser\n10.1.1.1\tadmin\n')
        assert.deepEqual(tsv.hosts.map(h => [h.name, h.user]), [['10.1.1.1', 'admin']])
    })

    it('needs a host column and closed quotes', () => {
        assert.match(parseCsvInventory('foo,bar\n1,2\n').problems[0].message, /host/)
        assert.equal(parseCsvInventory('host\n"abc\n').problems[0].line, 2)
    })
})

describe('inventory import: format detection and planning', () => {
    it('detects the format from the file name, then the text', () => {
        assert.equal(detectInventoryFormat('', 'hosts.yml'), 'yaml')
        assert.equal(detectInventoryFormat('', 'list.CSV'), 'csv')
        assert.equal(detectInventoryFormat('---\nall:\n'), 'yaml')
        assert.equal(detectInventoryFormat('# x\nall:\n  hosts:\n'), 'yaml')
        assert.equal(detectInventoryFormat('[web]\na\n'), 'ini')
        assert.equal(detectInventoryFormat('name,host,port\n'), 'csv')
        assert.equal(detectInventoryFormat('web1\nweb2 ansible_port=22\n'), 'ini')
        assert.throws(() => parseInventory('$ANSIBLE_VAULT;1.1;AES256\n6162'), /ansible-vault/)
    })

    it('builds entries under the chosen group, skips or updates duplicates', () => {
        const hosts = parseIniInventory('[web]\nw1 ansible_user=a ansible_ssh_common_args="-J gw -A"\nw2 ansible_host=10.0.0.2 ansible_user=b ansible_ssh_private_key_file=k\nw2b ansible_host=10.0.0.2 ansible_user=b\nw3 ansible_host=cfg.example.com\n').hosts
        assert.deepEqual(hostFields(hosts[0], 'Imported'), { name: 'w1', host: 'w1', user: 'a', group: 'Imported/web', jumpHost: 'gw', agentForward: true })
        assert.equal(joinGroup(' A / ', '/b/'), 'A/b')
        assert.equal(joinGroup(undefined, undefined), undefined)
        const existing = [
            { id: 'old', host: '10.0.0.2', port: 22, user: 'b', editable: true },
            { id: 'cfg', host: 'CFG.example.com', port: 22, editable: false },
        ]
        let n = 0
        const random = () => `r${++n}`
        const skip = planImport(hosts, undefined, existing, 'skip', random)
        assert.deepEqual(skip.add.map(e => [e.id, e.name, e.group]), [['w1-r1', 'w1', 'web']])
        assert.deepEqual(skip.skipped, [
            { name: 'w2', reason: 'already in the host list' },
            { name: 'w2b', reason: 'listed twice in the inventory' },
            { name: 'w3', reason: 'already in ~/.ssh/config' },
        ])
        const update = planImport(hosts, undefined, existing, 'update', random)
        assert.deepEqual([...update.update], [['old', { privateKeys: ['k'], jumpHost: undefined, proxyCommand: undefined, agentForward: undefined, user: 'b' }]])
        assert.equal(update.skipped.length, 2)
    })

    it('summarises without values', () => {
        const parsed = parseIniInventory('[db]\ndb1 ansible_password=pw1 ansible_become=yes ansible_ssh_common_args="-o Compression=yes" app="{{ x }}"\nlocal ansible_connection=local\n[db:vars]\nansible_ssh_pass=pw2\n[web]\nbad[1:\n')
        const text = formatImportSummary({
            source: 'hosts.ini', parsed, chosen: parsed.hosts, added: [{ name: 'db1', group: 'db' }], updated: [], skipped: [],
        })
        assert.ok(!text.includes('pw1') && !text.includes('pw2'), text)
        assert.match(text, /Added: 1 · Updated: 0 · Skipped: 1/)
        assert.match(text, /local: ansible_connection=local/)
        assert.match(text, /ansible_password {2}\(db1\)/)
        assert.match(text, /ansible_ssh_pass {2}\(db1\)/)
        assert.match(text, /ansible_ssh_common_args: -o Compression {2}\(db1\)/)
        assert.match(text, /ansible_become {2}\(db1\)/)
        assert.match(text, /app {2}\(db1\)/)
        assert.match(text, /line 7: Unbalanced brackets/)
    })
})
