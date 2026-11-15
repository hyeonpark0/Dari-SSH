/**
 * Package updates on real distributions (scenario 23): the update script runs as a normal account
 * in old releases with pending updates, after root refreshed the package lists, and its output is
 * parsed. Needs Docker and network; pulls the images on first use:
 *   npm run test:compile && node out/test/docker/packageUpdates.js
 */
import { spawnSync } from 'child_process'
import { parseUpdates, UPDATES_SCRIPT } from '../../src/ssh/packageUpdates'

interface Case {
    image: string
    /** As root before the check: refresh the lists, make a normal account */
    prep: string
    user: string
    manager: string
    security?: boolean
    current?: boolean
    reboot?: boolean
}

const CASES: Case[] = [
    {
        image: 'debian:12.0', manager: 'apt', security: true, current: true, reboot: true, user: 'nobody',
        prep: 'apt-get update -qq >/dev/null 2>&1; touch /var/run/reboot-required; echo linux-image-6.1.0-99-amd64 > /var/run/reboot-required.pkgs',
    },
    { image: 'alpine:3.20.0', manager: 'apk', current: true, user: 'u', prep: 'apk update -q >/dev/null 2>&1; adduser -D u' },
    { image: 'rockylinux:9.0', manager: 'dnf', security: true, current: true, user: 'u', prep: 'dnf -q makecache >/dev/null 2>&1; useradd u' },
    { image: 'opensuse/tumbleweed', manager: 'zypper', current: true, user: 'u', prep: 'zypper -q --non-interactive refresh >/dev/null 2>&1; useradd -m u' },
    { image: 'archlinux:latest', manager: 'pacman', current: true, user: 'u', prep: 'pacman -Sy >/dev/null 2>&1; useradd -m u' },
]

let failed = 0
for (const c of CASES) {
    const started = Date.now()
    const r = spawnSync('docker', ['run', '--rm', '-i', c.image, 'sh', '-c', `${c.prep}; su ${c.user} -s /bin/sh -c 'sh -s'`], { input: UPDATES_SCRIPT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    let line: string
    try {
        const rep = parseUpdates(r.stdout)
        const sec = rep.updates.filter(u => u.security).length
        const problems = [
            rep.manager !== c.manager && `manager ${rep.manager}`,
            rep.uid === 0 && 'ran as root',
            !rep.updates.length && 'no updates found',
            c.security && !sec && 'no security updates marked',
            c.current && rep.updates.some(u => !u.current) && 'a current version is missing',
            c.reboot !== undefined && rep.rebootRequired !== c.reboot && `reboot ${rep.rebootRequired}`,
            rep.error && `error ${rep.error}`,
        ].filter(Boolean)
        const first = rep.updates[0]
        line = `${problems.length ? '실패' : '성공'} — ${rep.manager}, 업데이트 ${rep.updates.length}개 (보안 ${sec}), 예: ${first?.name} ${first?.current ?? '?'} → ${first?.available}` +
            `${rep.listsAgeSeconds !== undefined ? `, 목록 ${rep.listsAgeSeconds}초 전` : ''}${rep.rebootRequired ? `, 재부팅 필요 (${rep.rebootReasons.join(', ')})` : ''}` +
            (problems.length ? ` / 문제: ${problems.join(', ')}` : '')
        if (problems.length) {
            failed++
        }
    } catch (e) {
        failed++
        line = `실패 — ${(e as Error).message}: ${r.stdout.slice(0, 300)} ${r.stderr.slice(-300)}`
    }
    console.log(`\n### 23. 패키지 업데이트, ${c.image} (일반 계정 ${c.user}, ${((Date.now() - started) / 1000).toFixed(1)}초)\n${line}`)
}
process.exit(failed ? 1 : 0)
