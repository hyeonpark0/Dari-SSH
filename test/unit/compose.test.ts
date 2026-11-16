import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { composeCommand, composeListScript, INSPECT_FORMAT, isProjectName, needsFiles, parseComposeList } from '../../src/ssh/compose'
import { NO_TOOL, V1_OPS, V2_OPS, V2_SUDO } from './compose.data'

const ID = (c: string): string => c.repeat(64)

describe('docker compose projects', () => {
    it('groups real containers by project (docker compose v2, scenario 36)', () => {
        const { tool, projects } = parseComposeList(V2_OPS)
        assert.equal(tool, 'docker compose')
        assert.deepEqual(projects.map(p => p.name), ['compose36demo', 'compose36legacy'])
        const demo = projects[0]
        assert.equal(demo.workingDir, '/srv/my demo')
        assert.deepEqual(demo.configFiles, ['/srv/my demo/compose.yaml', '/srv/my demo/compose.override.yaml'])
        assert.deepEqual(demo.envFiles, [])
        assert.deepEqual(demo.services, ['once', 'web', 'worker'])
        assert.deepEqual(demo.containers.map(c => [c.name, c.state, c.health]), [
            ['compose36demo-once-1', 'exited', ''],
            ['compose36demo-web-1', 'running', 'unhealthy'],
            ['compose36demo-worker-1', 'running', ''],
            ['compose36demo-worker-2', 'running', ''],
        ])
        assert.equal(demo.containers[0].exitCode, 0)
        assert.equal(demo.containers[1].exitCode, undefined)
        assert.match(demo.containers[1].id, /^[0-9a-f]{64}$/)
        assert.equal(demo.containers[1].image, 'alpine:3.20')
        assert.deepEqual([demo.running, demo.containers.length, demo.unhealthy], [3, 4, 1])
    })

    it('the same through sudo, with docker-compose, and without any compose command', () => {
        assert.deepEqual(parseComposeList(V2_SUDO).projects.find(p => p.name === 'compose36demo')?.containers.length, 4)
        const v1 = parseComposeList(V1_OPS)
        assert.equal(v1.tool, 'docker-compose')
        assert.deepEqual(v1.projects.find(p => p.name === 'compose36legacy')?.configFiles, ['/home/ops/legacy/docker-compose.yml'])
        const none = parseComposeList(NO_TOOL)
        assert.equal(none.tool, undefined)
        assert.deepEqual(none.projects.map(p => p.name), ['compose36demo'])
    })

    it('relative v1 file labels, env files, one-off and broken lines', () => {
        const line = (id: string, labels: Record<string, string>, state: object = { Status: 'running', Running: true }): string =>
            JSON.stringify({ id, name: `/${labels['com.docker.compose.service'] ?? 'x'}`, image: 'img', state, labels })
        const base = { 'com.docker.compose.project': 'legacy', 'com.docker.compose.project.working_dir': '/opt/app', 'com.docker.compose.project.config_files': 'docker-compose.yml,/etc/extra.yml', 'com.docker.compose.project.environment_file': '/opt/app/.env.prod' }
        const out = [
            '@@tool docker-compose',
            line(ID('a'), { ...base, 'com.docker.compose.service': 'db', 'com.docker.compose.container-number': '1' }, { Status: 'exited', ExitCode: 137, Health: { Status: 'unhealthy' } }),
            line(ID('b'), { ...base, 'com.docker.compose.service': 'web', 'com.docker.compose.oneoff': 'True' }),
            line(ID('c'), { 'com.docker.compose.service': 'nolabel' }),
            line('short', { ...base, 'com.docker.compose.service': 'bad' }),
            '{"id": broken',
            line(ID('d'), { 'com.docker.compose.project': 'bare' }, {}),
        ].join('\n')
        const { tool, projects } = parseComposeList(out)
        assert.equal(tool, 'docker-compose')
        assert.deepEqual(projects.map(p => p.name), ['bare', 'legacy'])
        const legacy = projects[1]
        assert.deepEqual(legacy.configFiles, ['/opt/app/docker-compose.yml', '/etc/extra.yml'])
        assert.deepEqual(legacy.envFiles, ['/opt/app/.env.prod'])
        assert.deepEqual(legacy.containers.map(c => [c.service, c.state, c.exitCode, c.health]), [['db', 'exited', 137, 'unhealthy']])
        assert.deepEqual([legacy.running, legacy.unhealthy], [0, 1])
        assert.deepEqual([projects[0].workingDir, projects[0].configFiles, projects[0].containers[0].state], ['', [], 'exited'])
    })

    it('the list script asks docker for compose labels and the compose command', () => {
        const script = composeListScript('sudo -n docker')
        assert.match(script, /^D='sudo -n docker'$/m)
        assert.match(script, /if \$D compose version >\/dev\/null 2>&1; then echo "@@tool docker compose"/)
        assert.match(script, /command -v docker-compose/)
        assert.match(script, /ps -a -q --no-trunc --filter label=com\.docker\.compose\.project\) \|\| exit \$\?/)
        assert.ok(script.includes(`inspect --format '${INSPECT_FORMAT}' $ids`))
    })

    it('builds compose commands with quoted paths and a checked project name', () => {
        const p = { name: 'my_app-1', workingDir: "/srv/it's here", configFiles: ["/srv/it's here/compose.yaml", '/srv/o.yml'], envFiles: ['/srv/.env'] }
        assert.equal(composeCommand('docker', 'docker compose', p, 'up'),
            `cd '/srv/it'\\''s here' && docker compose --project-directory '/srv/it'\\''s here' -f '/srv/it'\\''s here/compose.yaml' -f '/srv/o.yml' --env-file '/srv/.env' -p 'my_app-1' up -d 2>&1`)
        assert.match(composeCommand('sudo -n docker', 'docker-compose', p, 'downVolumes'), /&& sudo -n docker-compose .* -p 'my_app-1' down -v 2>&1$/)
        assert.match(composeCommand('docker', 'docker compose', p, 'ps'), / ps -a 2>&1$/)
        assert.match(composeCommand('docker', 'docker-compose', p, 'ps'), / ps 2>&1$/)
        assert.match(composeCommand('docker', 'docker compose', p, 'logs'), / logs -f --tail 200 2>&1$/)
        assert.match(composeCommand('sudo -n docker', 'docker compose', p, 'restart'), /&& sudo -n docker compose .* restart 2>&1$/)
        const bare = { name: 'bare', workingDir: '', configFiles: [], envFiles: [] }
        assert.equal(composeCommand('docker', 'docker compose', bare, 'down'), "docker compose -p 'bare' down 2>&1")
        assert.throws(() => composeCommand('docker', 'docker compose', bare, 'up'), /no compose file/)
        assert.throws(() => composeCommand('docker', 'docker compose', { ...bare, name: 'x; rm -rf /' }, 'down'), /not a compose project name/)
        assert.deepEqual(['up', 'pull', 'down', 'restart'].map(a => needsFiles(a as 'up')), [true, true, false, false])
    })

    it('project names compose would make', () => {
        assert.ok(isProjectName('compose36demo'))
        assert.ok(isProjectName('53_hospital'))
        assert.ok(!isProjectName('-p'))
        assert.ok(!isProjectName('My App'))
        assert.ok(!isProjectName(''))
        assert.ok(!isProjectName('a'.repeat(256)))
    })
})
