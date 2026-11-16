/**
 * Compare across hosts on real servers (scenario 32): starts its own containers (hostdiff-*, host
 * ports 2360-2362), writes slightly different configuration trees as root and compares them over
 * SSH as normal accounts with the extension's scripts:
 *   - Debian 12 slim with systemd (sshtool-systemd): GNU findutils (`find -printf`), coreutils
 *     sha256sum / md5sum / cksum
 *   - Alpine (dari-openssh:test) twice: BusyBox find without -printf → `find -exec stat -c`,
 *     BusyBox sha256sum / md5sum / cksum
 * Checks: only on one side, size / content / link target changes, same size+time without hashing,
 * an unreadable file, `.git` excluded, the depth limit, the same hashes from GNU and BusyBox for
 * all three tools, and one file on three hosts grouped by hash. Needs Docker and the images:
 *   docker build -t sshtool-systemd -f test/docker/Dockerfile.systemd test/docker
 *   docker build -t dari-openssh:test test/docker
 *   npm run test:hostdiff
 */
import { spawnSync } from 'child_process'
import { Client } from 'ssh2'
import {
    finishFolderDiff, FolderDiff, groupByHash, hashScript, HashTool, listScript, parseHashes, parseListing, planFolderDiff, TreeListing,
} from '../../src/sftp/hostDiff'

interface Box { name: string, port: number, user: string, image: string, systemd: boolean }
const DEBIAN: Box = { name: 'hostdiff-debian', port: 2360, user: 'ops', image: 'sshtool-systemd', systemd: true }
const ALPINE: Box = { name: 'hostdiff-alpine', port: 2361, user: 'subroot', image: 'dari-openssh:test', systemd: false }
const ALPINE2: Box = { name: 'hostdiff-alpine2', port: 2362, user: 'subroot', image: 'dari-openssh:test', systemd: false }
const BOXES = [DEBIAN, ALPINE, ALPINE2]
const PASSWORD = 'testpass'
const ROOT = '/srv/app'
const env = { ...process.env, MSYS_NO_PATHCONV: '1' }

function docker (args: string[], input?: string): string {
    const r = spawnSync('docker', args, { encoding: 'utf8', env, input })
    if (r.status !== 0) {
        throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
    }
    return r.stdout
}

function connect (box: Box): Promise<Client> {
    return new Promise((resolve, reject) => {
        const c = new Client()
        c.on('ready', () => resolve(c))
        c.on('error', reject)
        c.connect({ host: '127.0.0.1', port: box.port, username: box.user, password: PASSWORD, tryKeyboard: false, readyTimeout: 20000 })
    })
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function waitForSsh (box: Box): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            (await connect(box)).end()
            return
        } catch {
            await sleep(500)
        }
    }
    throw new Error(`no SSH on port ${box.port}`)
}

/** Runs a script on stdin of `sh -s` as the box's normal account */
async function run (box: Box, script: string): Promise<string> {
    const c = await connect(box)
    try {
        return await new Promise<string>((resolve, reject) => c.exec('sh -s', (err, stream) => {
            if (err) {
                return reject(err)
            }
            let out = ''
            stream.on('data', (d: Buffer) => {
                out += d.toString('utf8')
            })
            stream.stderr.on('data', () => undefined)
            stream.on('close', () => resolve(out))
            stream.end(script)
        }))
    } finally {
        c.end()
    }
}

/** The tree written as root: shared files plus `extra` (a shell snippet) */
function setup (box: Box, extra: string): void {
    docker(['exec', '-i', box.name, 'sh', '-s'], [
        'set -e',
        `mkdir -p ${ROOT}/conf.d ${ROOT}/sites-available ${ROOT}/sites-enabled ${ROOT}/.git ${ROOT}/d1/d2/d3`,
        `cd ${ROOT}`,
        'printf "same\\n" > "conf.d/a b.conf"',
        'printf "touched\\n" > conf.d/touched.conf',
        'printf "server {}\\n" > sites-available/default',
        'printf "server { listen 81; }\\n" > sites-available/other',
        'printf "same everywhere\\n" > same.conf && touch -t 202601010000 same.conf',
        'printf "ref: refs/heads/main\\n" > .git/HEAD',
        'printf "deep\\n" > d1/d2/d3/deep.conf',
        'printf "x\\n" > secret.conf && chmod 600 secret.conf',
        extra,
        'chmod -R a+rX . && chmod 600 secret.conf',
        '',
    ].join('\n'))
}

let failed = 0
function check (title: string, problems: (string | false | undefined)[], line: string): void {
    const p = problems.filter(Boolean)
    if (p.length) {
        failed++
    }
    console.log(`\n### ${title}\n${p.length ? '실패' : '성공'} — ${line}${p.length ? ` / 문제: ${p.join(', ')}` : ''}`)
}

const paths = (list: { path: string, reason?: string, why?: string }[]): string => list.map(e => e.path + (e.reason ? `:${e.reason}` : e.why ? `:${e.why}` : '')).join(',')

function describe (d: FolderDiff): string {
    return `바뀜 [${paths(d.changed)}], A만 [${paths(d.onlyA)}], B만 [${paths(d.onlyB)}], 모름 [${paths(d.unknown)}], 같음 ${d.identical} (크기·시각 ${d.identicalBySizeTime}), 해시 ${d.hashed} (${d.tool})`
}

async function compare (a: Box, b: Box, opts: { maxDepth?: number, tool?: HashTool } = {}): Promise<{ la: TreeListing, lb: TreeListing, diff: FolderDiff }> {
    const [la, lb] = await Promise.all([run(a, listScript(ROOT, { maxDepth: opts.maxDepth })), run(b, listScript(ROOT, { maxDepth: opts.maxDepth }))])
        .then(([x, y]) => [parseListing(x), parseListing(y)])
    const plan = planFolderDiff(la, lb, { verifyAll: !!opts.tool })
    if (opts.tool) {
        plan.diff.tool = opts.tool
    }
    const tool = plan.diff.tool!
    const [ha, hb] = await Promise.all([run(a, hashScript(ROOT, plan.toHash, [tool])), run(b, hashScript(ROOT, plan.toHash, [tool]))])
        .then(([x, y]) => [parseHashes(x), parseHashes(y)])
    return { la, lb, diff: finishFolderDiff(plan, la, lb, ha, hb) }
}

async function main (): Promise<void> {
    const cleanup = (): void => {
        for (const b of BOXES) {
            spawnSync('docker', ['rm', '-f', b.name], { env })
        }
    }
    cleanup()
    try {
        for (const b of BOXES) {
            const systemd = b.systemd ? ['--privileged', '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw'] : []
            docker(['run', '-d', '--name', b.name, ...systemd, '-p', `127.0.0.1:${b.port}:22`, b.image])
        }
        for (const b of BOXES) {
            await waitForSsh(b)
        }
        // web1 (Debian) and web3 (Alpine) agree; web2 (Alpine) drifted
        const web1 = [
            'printf "worker_processes 2;\\n" > nginx.conf && touch -t 202601010000 nginx.conf',
            'printf "a\\n" > bigger.conf',
            'printf "1\\n" > only-debian.txt',
            'ln -s ../sites-available/default sites-enabled/default',
        ].join('\n')
        setup(DEBIAN, web1)
        setup(ALPINE2, web1)
        setup(ALPINE, [
            'printf "worker_processes 4;\\n" > nginx.conf && touch -t 202601020000 nginx.conf',
            'printf "a longer line\\n" > bigger.conf',
            'printf "2\\n" > only-alpine.txt',
            'ln -s ../sites-available/other sites-enabled/default',
            'sleep 1 && touch conf.d/touched.conf "conf.d/a b.conf" secret.conf',
        ].join('\n'))

        const { la, lb, diff } = await compare(DEBIAN, ALPINE)
        check('32. 폴더 비교, Debian 12 (GNU find -printf, coreutils) ↔ Alpine (BusyBox find -exec stat), ops / subroot', [
            la.method !== 'gnu' && `Debian 방식 ${la.method}`,
            lb.method !== 'stat' && `Alpine 방식 ${lb.method}`,
            paths(diff.changed) !== 'bigger.conf:size,nginx.conf:content,sites-enabled/default:link' && 'changed',
            paths(diff.onlyA) !== 'only-debian.txt' && 'onlyA',
            paths(diff.onlyB) !== 'only-alpine.txt' && 'onlyB',
            paths(diff.unknown) !== 'secret.conf:unreadable' && 'unknown (secret.conf 는 root 600)',
            [...la.entries.keys(), ...lb.entries.keys()].some(p => p.startsWith('.git/')) && '.git 제외 안 됨',
            !la.entries.has('d1/d2/d3/deep.conf') && 'deep.conf 없음 (깊이 10)',
            diff.tool !== 'sha256sum' && `도구 ${diff.tool}`,
            diff.identicalBySizeTime < 1 && 'same.conf 를 크기·시각으로 판단 안 함',
            diff.hashed < 2 && '해시 비교 부족',
        ], `${describe(diff)}; 도구 Debian [${la.tools.join(' ')}] Alpine [${lb.tools.join(' ')}]`)

        const shallow = await compare(DEBIAN, ALPINE, { maxDepth: 3 })
        check('32. 깊이 제한 3', [
            !shallow.la.deep && 'Debian deep 표시 없음',
            !shallow.lb.deep && 'Alpine deep 표시 없음',
            shallow.la.entries.has('d1/d2/d3/deep.conf') && 'deep.conf 가 나옴',
        ], `deep ${shallow.la.deep}/${shallow.lb.deep}, 항목 ${shallow.la.entries.size}/${shallow.lb.entries.size}`)

        // GNU and BusyBox agree on every tool: forcing it gives the same verdicts
        const lines: string[] = []
        const problems: (string | false)[] = []
        for (const tool of ['sha256sum', 'md5sum', 'cksum'] as HashTool[]) {
            const r = await compare(DEBIAN, ALPINE2, { tool })
            lines.push(`${tool}: ${describe(r.diff)}`)
            problems.push(r.diff.changed.length > 0 && `${tool}: 같은 트리인데 바뀜 ${paths(r.diff.changed)}`,
                r.diff.onlyA.length + r.diff.onlyB.length > 0 && `${tool}: 한쪽에만 있는 파일`,
                r.diff.hashed < 6 && `${tool}: 해시 ${r.diff.hashed}개`)
        }
        check('32. 같은 내용, GNU ↔ BusyBox 해시 일치 (sha256sum, md5sum, cksum; 모두 해시)', problems, lines.join('\n  '))

        // One file on three hosts
        const results = await Promise.all(BOXES.map(async b => {
            const out = parseHashes(await run(b, hashScript(ROOT, ['nginx.conf', 'missing.conf'])))
            return { b, out }
        }))
        const report = groupByHash(results.map(({ b, out }) => ({ host: b.name, hash: out.files.get('nginx.conf') })))
        const missing = groupByHash(results.map(({ b, out }) => ({ host: b.name, hash: out.files.get('missing.conf') })))
        check('32. 한 파일을 세 호스트에서 (해시로 묶기)', [
            report.tool !== 'sha256sum' && `도구 ${report.tool}`,
            JSON.stringify(report.groups.map(g => g.hosts)) !== JSON.stringify([['hostdiff-debian', 'hostdiff-alpine2'], ['hostdiff-alpine']]) && '묶음',
            missing.missing.length !== 3 && '없는 파일',
        ], `${report.groups.map(g => `${g.hash.slice(0, 22)}… ${g.size}B [${g.hosts.join(', ')}]`).join(' / ')}; 없는 파일 [${missing.missing.join(', ')}]`)
    } finally {
        cleanup()
    }
}

main().then(() => process.exit(failed ? 1 : 0), e => {
    console.error(e)
    process.exit(1)
})
