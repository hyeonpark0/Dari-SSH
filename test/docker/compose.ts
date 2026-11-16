/**
 * Docker Compose projects on real servers (scenario 36): two sshd containers with the docker CLI
 * talking to this PC's Docker daemon through the mounted socket (image compose36-sshd:test from
 * Dockerfile.compose, host ports 2460-2461, names compose36-*, removed at the end):
 *   - compose36-v2: the compose v2 plugin (`docker compose`)
 *   - compose36-v1: the plugin moved to /usr/local/bin/docker-compose (the standalone command);
 *     later moved away too, for the read-only case
 * Accounts: ops (group of the socket: plain docker), subroot (no socket access, passwordless sudo for
 * /usr/bin/docker only). root starts the projects compose36demo (in "/srv/my demo", two compose
 * files, an unhealthy service, a one-shot service, two replicas, a named volume) and
 * compose36legacy (with docker-compose). Then, with the extension's script, parser and commands
 * over SSH: list, ps, restart through sudo, logs -f on a PTY (and nothing left after closing),
 * down (volume kept), up again from the old labels, pull, down -v (volume gone), the sudo denial
 * for docker-compose, and the read-only case. Other compose projects of this Docker are listed
 * but never touched. Needs Docker; builds the images when missing:
 *   npm run test:compose
 * DARI_COMPOSE_DUMP=1 prints the raw list output (for test/unit/compose.data.ts).
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import type { ClientChannel } from 'ssh2'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { sh } from '../../src/sftp/shellFs'
import { ComposeList, ComposeProject, ComposeTool, composeCommand, composeListScript, parseComposeList } from '../../src/ssh/compose'
import { classifyDockerError, DockerCommand } from '../../src/ssh/docker'
import { classifySudoError } from '../../src/ssh/systemd'
import { ConnectionUi, SshConnection } from '../../src/ssh/connection'
import { ConnectionManager } from '../../src/ssh/connectionManager'
import { KnownHostsStore } from '../../src/ssh/knownHosts'

const IMAGE = 'compose36-sshd:test'
const V2 = { name: 'compose36-v2', port: 2460 }
const V1 = { name: 'compose36-v1', port: 2461 }
const DEMO = 'compose36demo'
const LEGACY = 'compose36legacy'
const DEMO_DIR = '/srv/my demo'
const PASSWORD = 'testpass'
const DUMP = process.env.DARI_COMPOSE_DUMP === '1'
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }
const here = path.resolve(__dirname, '../../../test/docker')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-compose-'))

const DEMO_YAML = `services:
  web:
    image: alpine:3.20
    command: ["sh", "-c", "echo web started; while :; do echo tick; sleep 1; done"]
    healthcheck:
      test: ["CMD", "false"]
      interval: 2s
      retries: 1
  worker:
    image: alpine:3.20
    command: ["sleep", "3600"]
    volumes: ["data:/data"]
  once:
    image: alpine:3.20
    command: ["true"]
volumes:
  data: {}
`
const DEMO_OVERRIDE = `services:
  worker:
    deploy:
      replicas: 2
`
const LEGACY_YAML = `services:
  app:
    image: alpine:3.20
    command: ["sleep", "3600"]
    volumes: ["cache:/cache"]
volumes:
  cache: {}
`

function docker (args: string[], input?: string): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env, input })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

const hasImage = (image: string): boolean => spawnSync('docker', ['image', 'inspect', image], { env }).status === 0
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const rootSh = (box: { name: string }, script: string): string => docker(['exec', '-i', box.name, 'sh', '-s'], script)
/** Container names of a project, from this PC (not through the extension) */
const projectContainers = (project: string): string[] => docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Names}}']).split('\n').filter(Boolean).sort()
const volumeCreated = (volume: string): string => spawnSync('docker', ['volume', 'inspect', '--format', '{{.CreatedAt}}', volume], { encoding: 'utf8', env }).stdout.trim()

function profile (box: { name: string, port: number }, user: string): HostProfile {
    return {
        ...PROFILE_DEFAULTS, id: `${box.name}-${user}`, name: `${box.name}-${user}`, host: '127.0.0.1', port: box.port, user, auth: 'password',
        privateKeys: [], readyTimeout: 8000, source: 'settings', unsupported: [],
    }
}

const ui: ConnectionUi = {
    askUsername: async () => undefined,
    askPassword: async () => ({ value: PASSWORD, remember: false }),
    askPassphrase: async () => undefined,
    askKeyboardInteractive: async () => undefined,
    confirmHostKey: async () => 'once',
    offerToSave: async () => false,
    confirmProxyCommand: async () => true,
    showError: () => undefined,
}

const manager = new ConnectionManager({
    ui,
    secrets: new MemorySecretStore(),
    knownHosts: new KnownHostsStore(path.join(tmp, 'known_hosts')),
    verifyHostKeys: () => true,
    homedir: tmp,
    env: {},
    platform: 'linux',
    agentPath: () => undefined,
    x11Display: () => '',
    x11Cookie: async () => undefined,
    resolveJumpChain: () => [],
}, nullLogger)

async function connect (p: HostProfile): Promise<SshConnection> {
    for (let i = 0; ; i++) {
        const conn = manager.acquire(p, { shared: true })
        try {
            if (conn.state !== 'connected') {
                await conn.connect()
            }
            return conn
        } catch (e) {
            conn.unref()
            if (i >= 60) {
                throw e
            }
            await sleep(500)
        }
    }
}

/** Like the extension's runDocker: plain docker first, `sudo -n docker` when the socket refuses */
async function list (p: HostProfile): Promise<{ docker: DockerCommand, raw: string } & ComposeList> {
    const conn = await connect(p)
    let firstErr = ''
    for (const d of ['docker', 'sudo -n docker'] as DockerCommand[]) {
        const r = await conn.exec(sh(composeListScript(d)), { maxBytes: 8 * 1024 * 1024 })
        if (r.code === 0) {
            const raw = r.stdout.toString('utf8')
            if (DUMP) {
                console.log(`\n--- raw list (${p.name}, ${d}) ---\n${raw}--- end ---`)
            }
            return { docker: d, raw, ...parseComposeList(raw) }
        }
        firstErr ||= r.stderr
        if (classifyDockerError(r.code, r.stderr) !== 'permission') {
            break
        }
    }
    throw new Error(`${p.name}: ${firstErr}`)
}

async function compose (p: HostProfile, d: DockerCommand, tool: ComposeTool, project: ComposeProject, action: Parameters<typeof composeCommand>[3]): Promise<{ code: number | null, out: string }> {
    const conn = await connect(p)
    const r = await conn.exec(sh(composeCommand(d, tool, project, action)), { maxBytes: 8 * 1024 * 1024 })
    return { code: r.code, out: r.stdout.toString('utf8') + r.stderr }
}

let failed = 0
function check (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

const describeProject = (p: ComposeProject | undefined): string => (p
    ? `${p.name}: ${p.running}/${p.containers.length} 실행, unhealthy ${p.unhealthy}, 서비스 [${p.services.join(', ')}], 파일 [${p.configFiles.join(', ')}], 폴더 ${p.workingDir}`
    : '없음')

async function waitFor (what: string, test: () => boolean | Promise<boolean>, ms = 30000): Promise<void> {
    const end = Date.now() + ms
    while (!await test()) {
        if (Date.now() > end) {
            throw new Error(`timed out: ${what}`)
        }
        await sleep(500)
    }
}

async function main (): Promise<void> {
    if (!hasImage('dari-openssh:test')) {
        docker(['build', '-q', '-t', 'dari-openssh:test', here])
    }
    docker(['build', '-q', '-t', IMAGE, '-f', path.join(here, 'Dockerfile.compose'), here])
    const cleanup = (): void => {
        for (const p of [DEMO, LEGACY]) {
            const ids = docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${p}`]).split('\n').filter(Boolean)
            if (ids.length) {
                spawnSync('docker', ['rm', '-f', ...ids], { env })
            }
        }
        spawnSync('docker', ['volume', 'rm', `${DEMO}_data`, `${LEGACY}_cache`], { env })
        spawnSync('docker', ['network', 'rm', `${DEMO}_default`, `${LEGACY}_default`], { env })
        spawnSync('docker', ['rm', '-f', V2.name, V1.name], { env })
    }
    cleanup()
    try {
        docker(['run', '-d', '--name', V2.name, '-p', `127.0.0.1:${V2.port}:22`, '-v', '/var/run/docker.sock:/var/run/docker.sock', IMAGE])
        docker(['run', '-d', '--name', V1.name, '-p', `127.0.0.1:${V1.port}:22`, '-v', '/var/run/docker.sock:/var/run/docker.sock', '-e', 'COMPOSE_MODE=v1', IMAGE])
        const opsV2 = profile(V2, 'ops')
        const subV2 = profile(V2, 'subroot')
        const opsV1 = profile(V1, 'ops')
        const subV1 = profile(V1, 'subroot')
        await connect(opsV2)
        await connect(opsV1)
        const installedBefore = rootSh(V2, 'apk info | sort | md5sum; ls /usr/local/bin /usr/libexec/docker/cli-plugins\n')

        rootSh(V2, `mkdir -p '${DEMO_DIR}' && cd '${DEMO_DIR}' && cat > compose.yaml <<'EOF'\n${DEMO_YAML}EOF\ncat > compose.override.yaml <<'EOF'\n${DEMO_OVERRIDE}EOF\ndocker compose -p ${DEMO} up -d 2>&1\n`)
        rootSh(V1, `mkdir -p /home/ops/legacy && cd /home/ops/legacy && cat > docker-compose.yml <<'EOF'\n${LEGACY_YAML}EOF\ndocker-compose -p ${LEGACY} up -d 2>&1\n`)

        // 1. ops, docker compose v2
        let demo: ComposeProject | undefined
        let l = await list(opsV2)
        await waitFor('web unhealthy', async () => {
            l = await list(opsV2)
            demo = l.projects.find(p => p.name === DEMO)
            return demo?.unhealthy === 1
        })
        demo = l.projects.find(p => p.name === DEMO)!
        const others = l.projects.filter(p => p.name !== DEMO && p.name !== LEGACY).map(p => p.name)
        check('36. 목록: ops (소켓 그룹), docker compose v2', [
            l.docker !== 'docker' && `docker ${l.docker}`,
            l.tool !== 'docker compose' && `tool ${l.tool}`,
            demo.services.join(',') !== 'once,web,worker' && `서비스 ${demo.services}`,
            demo.containers.length !== 4 && `컨테이너 ${demo.containers.length}`,
            demo.running !== 3 && `실행 ${demo.running}`,
            demo.configFiles.join('|') !== `${DEMO_DIR}/compose.yaml|${DEMO_DIR}/compose.override.yaml` && `파일 ${demo.configFiles}`,
            demo.workingDir !== DEMO_DIR && `폴더 ${demo.workingDir}`,
            demo.containers.find(c => c.service === 'once')?.exitCode !== 0 && 'once 종료 코드 없음',
            !l.projects.some(p => p.name === LEGACY) && 'docker-compose 로 만든 프로젝트 없음',
        ], `${describeProject(demo)}; ${describeProject(l.projects.find(p => p.name === LEGACY))}; 이 Docker 의 다른 프로젝트 [${others.join(', ')}] (건드리지 않음)`)

        // 2. subroot: the socket refuses, sudo -n docker works
        const ls = await list(subV2)
        const subDemo = ls.projects.find(p => p.name === DEMO)
        check('36. 목록: subroot (소켓 권한 없음) → sudo -n docker', [
            ls.docker !== 'sudo -n docker' && `docker ${ls.docker}`,
            ls.tool !== 'docker compose' && `tool ${ls.tool}`,
            subDemo?.containers.length !== 4 && `컨테이너 ${subDemo?.containers.length}`,
        ], describeProject(subDemo))

        // 3. ps (ops)
        const ps = await compose(opsV2, 'docker', 'docker compose', demo, 'ps')
        check('36. ps (따옴표 친 "/srv/my demo" 에서 -f 두 개, -p)', [
            ps.code !== 0 && `종료 ${ps.code}: ${ps.out}`,
            !ps.out.includes(`${DEMO}-web-1`) && 'web 없음',
            !ps.out.includes(`${DEMO}-once-1`) && '끝난 once 없음 (ps -a)',
        ], `${composeCommand('docker', 'docker compose', demo, 'ps')}\n${ps.out.trim().split('\n').slice(0, 6).join('\n')}`)

        // 4. restart through sudo (subroot)
        const startedAt = (): string => docker(['inspect', '--format', '{{.State.StartedAt}}', `${DEMO}-web-1`]).trim()
        const before = startedAt()
        const rs = await compose(subV2, 'sudo -n docker', 'docker compose', subDemo!, 'restart')
        check('36. restart: subroot, sudo -n docker compose', [
            rs.code !== 0 && `종료 ${rs.code}: ${rs.out}`,
            startedAt() === before && 'StartedAt 그대로',
        ], `web StartedAt ${before} → ${startedAt()}`)

        // 5. logs -f on a PTY, then close the channel: nothing left on the server
        const conn = await connect(opsV2)
        const channel: ClientChannel = await conn.openExec(sh(composeCommand('docker', 'docker compose', demo, 'logs')), { pty: { cols: 200, rows: 30 } })
        let got = ''
        channel.on('data', (d: Buffer) => {
            got += d.toString('utf8')
        })
        await waitFor('ticks in the logs', () => /tick[\s\S]*tick/.test(got), 15000)
        const procs = (): string => docker(['exec', V2.name, 'ps', '-o', 'args'])
        const during = procs().split('\n').filter(x => x.includes('logs -f')).length
        channel.close()
        await sleep(1500)
        const after = procs().split('\n').filter(x => x.includes('logs -f'))
        check('36. logs -f --tail 200 (PTY), 채널을 닫으면 서버에 남지 않음', [
            !got.includes('web started') && '처음 줄 없음',
            during === 0 && '실행 중 logs 프로세스 없음',
            after.length > 0 && `남은 프로세스 ${after.join(' / ')}`,
        ], `${got.length} 바이트, 실행 중 ${during}개 → 닫은 뒤 ${after.length}개`)

        // 6. down: containers and network gone, the volume kept; the project leaves the list
        const vol = volumeCreated(`${DEMO}_data`)
        const down = await compose(opsV2, 'docker', 'docker compose', demo, 'down')
        const afterDown = await list(opsV2)
        check('36. down: 컨테이너·네트워크 삭제, 볼륨 유지', [
            down.code !== 0 && `종료 ${down.code}: ${down.out}`,
            projectContainers(DEMO).length !== 0 && `남은 컨테이너 ${projectContainers(DEMO)}`,
            volumeCreated(`${DEMO}_data`) !== vol && '볼륨이 없어지거나 바뀜',
            afterDown.projects.some(p => p.name === DEMO) && '목록에 남음',
        ], `볼륨 ${DEMO}_data ${vol || '없음'} → ${volumeCreated(`${DEMO}_data`) || '없음'}`)

        // 7. up -d again from what the labels said (the project is not listed any more)
        const up = await compose(opsV2, 'docker', 'docker compose', demo, 'up')
        check('36. up -d: 내린 프로젝트를 라벨의 파일로 다시 (같은 볼륨)', [
            up.code !== 0 && `종료 ${up.code}: ${up.out}`,
            projectContainers(DEMO).length !== 4 && `컨테이너 ${projectContainers(DEMO)}`,
            volumeCreated(`${DEMO}_data`) !== vol && '볼륨이 새로 생김',
        ], projectContainers(DEMO).join(', '))

        // 8. pull
        const pull = await compose(opsV2, 'docker', 'docker compose', demo, 'pull')
        check('36. pull', [pull.code !== 0 && `종료 ${pull.code}: ${pull.out}`], pull.out.trim().split('\n').slice(-3).join(' / '))

        // 9. docker-compose (standalone) as ops; subroot: sudo allows only docker
        const l1 = await list(opsV1)
        const legacy = l1.projects.find(p => p.name === LEGACY)
        const ps1 = legacy && await compose(opsV1, 'docker', 'docker-compose', legacy, 'ps')
        check('36. docker-compose (플러그인 없음): ops', [
            l1.tool !== 'docker-compose' && `tool ${l1.tool}`,
            !legacy && '프로젝트 없음',
            legacy?.configFiles.join() !== '/home/ops/legacy/docker-compose.yml' && `파일 ${legacy?.configFiles}`,
            ps1?.code !== 0 && `ps 종료 ${ps1?.code}: ${ps1?.out}`,
            !ps1?.out.includes(`${LEGACY}-app-1`) && 'ps 에 app 없음',
        ], `${describeProject(legacy)}\n${legacy && composeCommand('docker', 'docker-compose', legacy, 'ps')}`)
        const ls1 = await list(subV1)
        const denied = await compose(subV1, ls1.docker, ls1.tool!, ls1.projects.find(p => p.name === LEGACY)!, 'ps')
        // sudo -n answers "a password is required" also for a command no rule allows
        check('36. docker-compose: subroot (sudo 는 /usr/bin/docker 만) → 거부', [
            ls1.docker !== 'sudo -n docker' && `docker ${ls1.docker}`,
            ls1.tool !== 'docker-compose' && `tool ${ls1.tool}`,
            denied.code === 0 && '실행됨',
            classifySudoError(denied.code, denied.out) !== 'password' && `분류 ${classifySudoError(denied.code, denied.out)}`,
        ], `종료 ${denied.code}: ${denied.out.trim()}`)

        // 10. down -v with docker-compose: the volume is gone
        const legacyVol = volumeCreated(`${LEGACY}_cache`)
        const dv1 = await compose(opsV1, 'docker', 'docker-compose', legacy!, 'downVolumes')
        check('36. down -v (docker-compose): 볼륨까지 삭제', [
            dv1.code !== 0 && `종료 ${dv1.code}: ${dv1.out}`,
            !legacyVol && '처음부터 볼륨 없음',
            volumeCreated(`${LEGACY}_cache`) !== '' && '볼륨 남음',
            projectContainers(LEGACY).length !== 0 && '컨테이너 남음',
        ], `${LEGACY}_cache ${legacyVol} → 없음`)

        // 11. neither command: read-only, the projects still listed
        rootSh(V1, 'mv /usr/local/bin/docker-compose /root/docker-compose.off\n')
        const l0 = await list(opsV1)
        check('36. compose 명령 없음 → 읽기 전용 (설치하지 않음)', [
            l0.tool !== undefined && `tool ${l0.tool}`,
            !l0.projects.some(p => p.name === DEMO) && '프로젝트가 목록에서 빠짐',
        ], `tool 없음, 목록 [${l0.projects.map(p => p.name).join(', ')}]`)

        // 12. invalid names never reach the shell
        let threw = false
        try {
            composeCommand('docker', 'docker compose', { ...demo, name: 'x; rm -rf /' }, 'down')
        } catch {
            threw = true
        }
        const dv = await compose(opsV2, 'docker', 'docker compose', demo, 'downVolumes')
        const installedAfter = rootSh(V2, 'apk info | sort | md5sum; ls /usr/local/bin /usr/libexec/docker/cli-plugins\n')
        check('36. 이름 검사, down -v (v2), 설치한 것 없음', [
            !threw && '잘못된 이름이 통과',
            dv.code !== 0 && `down -v 종료 ${dv.code}: ${dv.out}`,
            volumeCreated(`${DEMO}_data`) !== '' && '볼륨 남음',
            installedBefore !== installedAfter && '패키지나 명령이 바뀜',
        ], `${DEMO}_data 삭제, apk 목록·명령 폴더 그대로`)
    } finally {
        manager.disconnectAll()
        cleanup()
        fs.rmSync(tmp, { recursive: true, force: true })
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
