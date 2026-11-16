/**
 * Docker Compose projects on a server, from the labels compose puts on its containers
 * (`com.docker.compose.project`, `…project.working_dir`, `…project.config_files`, `…service`), so the
 * list works even without the compose command. Actions run the server's own `docker compose` (v2
 * plugin) or else `docker-compose` (standalone / v1) in the project's folder with its files; with
 * neither, projects are read-only (nothing is installed). No `vscode` import (unit tested).
 */
import { posix as posixPath } from 'path'
import { shellQuote } from '../core/util'
import type { DockerCommand } from './docker'

export const LABEL_PROJECT = 'com.docker.compose.project'
export const LABEL_WORKING_DIR = 'com.docker.compose.project.working_dir'
export const LABEL_CONFIG_FILES = 'com.docker.compose.project.config_files'
export const LABEL_ENV_FILE = 'com.docker.compose.project.environment_file'
export const LABEL_SERVICE = 'com.docker.compose.service'
export const LABEL_ONEOFF = 'com.docker.compose.oneoff'
export const LABEL_NUMBER = 'com.docker.compose.container-number'

/** The compose command found on the server */
export type ComposeTool = 'docker compose' | 'docker-compose'

export interface ComposeContainer {
    id: string
    /** Without the leading slash of `docker inspect` */
    name: string
    service: string
    image: string
    /** running, exited, paused, restarting, created, dead… */
    state: string
    /** healthy, unhealthy, starting, or '' without a healthcheck */
    health: string
    /** "Exited (1)" for stopped containers with an exit code */
    exitCode?: number
}

export interface ComposeProject {
    name: string
    /** '' when the label is missing */
    workingDir: string
    /** Absolute paths (v1 wrote them relative to the working dir) */
    configFiles: string[]
    envFiles: string[]
    /** Service names, sorted */
    services: string[]
    containers: ComposeContainer[]
    running: number
    unhealthy: number
}

export interface ComposeList {
    /** undefined: neither `docker compose` nor `docker-compose` on the server */
    tool?: ComposeTool
    projects: ComposeProject[]
}

const ID = /^[0-9a-f]{64}$/
/** What compose itself accepts (v2: lowercase letters, digits, dashes and underscores, not first) */
const PROJECT = /^[a-z0-9][a-z0-9_-]*$/

export function isProjectName (name: string): boolean {
    return PROJECT.test(name) && name.length <= 255
}

/**
 * One JSON object per container. `.State` whole: `.State.Health` is an error (not empty) on
 * Docker 29 for containers without a healthcheck.
 */
export const INSPECT_FORMAT = '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Config.Image}},"state":{{json .State}},"labels":{{json .Config.Labels}}}'

/**
 * Which compose command there is, then the compose containers. Exits with docker's code when
 * `docker ps` fails (permission, daemon down) so the caller can tell why.
 */
export function composeListScript (docker: DockerCommand): string {
    return [
        `D=${shellQuote(docker)}`,
        'if $D compose version >/dev/null 2>&1; then echo "@@tool docker compose"',
        'elif command -v docker-compose >/dev/null 2>&1; then echo "@@tool docker-compose"',
        'else echo "@@tool none"; fi',
        `ids=$($D ps -a -q --no-trunc --filter label=${LABEL_PROJECT}) || exit $?`,
        'echo "@@containers"',
        `[ -z "$ids" ] || $D inspect --format ${shellQuote(INSPECT_FORMAT)} $ids`,
        '',
    ].join('\n')
}

function str (v: unknown): string {
    return typeof v === 'string' ? v : ''
}

function splitFiles (value: string, dir: string): string[] {
    return value.split(',').map(f => f.trim()).filter(Boolean).map(f => (dir && !f.startsWith('/') ? posixPath.join(dir, f) : f))
}

/** Projects by name; services sorted, containers by service and number */
export function parseComposeList (stdout: string): ComposeList {
    let tool: ComposeTool | undefined
    const projects = new Map<string, ComposeProject>()
    const numbers = new Map<string, number>()
    for (const line of stdout.split('\n')) {
        const text = line.trim()
        const marker = /^@@tool (.+)$/.exec(text)
        if (marker) {
            tool = marker[1] === 'docker compose' || marker[1] === 'docker-compose' ? marker[1] : undefined
            continue
        }
        if (!text.startsWith('{')) {
            continue
        }
        let o: Record<string, unknown>
        try {
            o = JSON.parse(text) as Record<string, unknown>
        } catch {
            continue
        }
        const id = str(o.id)
        const labels = (o.labels && typeof o.labels === 'object' ? o.labels : {}) as Record<string, unknown>
        const name = str(labels[LABEL_PROJECT])
        // one-off containers (`compose run`) are not part of the services
        if (!ID.test(id) || !name || str(labels[LABEL_ONEOFF]).toLowerCase() === 'true') {
            continue
        }
        const state = (o.state && typeof o.state === 'object' ? o.state : {}) as Record<string, unknown>
        const health = (state.Health && typeof state.Health === 'object' ? state.Health : {}) as Record<string, unknown>
        const status = str(state.Status).toLowerCase() || (state.Running === true ? 'running' : 'exited')
        const c: ComposeContainer = {
            id,
            name: str(o.name).replace(/^\//, '') || id.slice(0, 12),
            service: str(labels[LABEL_SERVICE]),
            image: str(o.image),
            state: status,
            health: str(health.Status).toLowerCase(),
        }
        if (status === 'exited' && typeof state.ExitCode === 'number') {
            c.exitCode = state.ExitCode
        }
        numbers.set(id, Number(str(labels[LABEL_NUMBER])) || 0)
        let p = projects.get(name)
        if (!p) {
            const workingDir = str(labels[LABEL_WORKING_DIR])
            p = {
                name,
                workingDir,
                configFiles: splitFiles(str(labels[LABEL_CONFIG_FILES]), workingDir),
                envFiles: splitFiles(str(labels[LABEL_ENV_FILE]), workingDir),
                services: [],
                containers: [],
                running: 0,
                unhealthy: 0,
            }
            projects.set(name, p)
        }
        p.containers.push(c)
    }
    for (const p of projects.values()) {
        p.containers.sort((a, b) => a.service.localeCompare(b.service) || (numbers.get(a.id) ?? 0) - (numbers.get(b.id) ?? 0) || a.name.localeCompare(b.name))
        p.services = [...new Set(p.containers.map(c => c.service).filter(Boolean))].sort((a, b) => a.localeCompare(b))
        p.running = p.containers.filter(c => c.state === 'running').length
        p.unhealthy = p.containers.filter(c => c.health === 'unhealthy').length
    }
    return { tool, projects: [...projects.values()].sort((a, b) => a.name.localeCompare(b.name)) }
}

export type ComposeAction = 'up' | 'down' | 'downVolumes' | 'restart' | 'pull' | 'ps' | 'logs'

/** Actions that need the compose files (the others work from the labels with `-p` alone) */
export function needsFiles (action: ComposeAction): boolean {
    return action === 'up' || action === 'pull'
}

const ARGS: Record<ComposeAction, string> = {
    up: 'up -d',
    down: 'down',
    downVolumes: 'down -v',
    restart: 'restart',
    pull: 'pull',
    // v1 lists stopped containers without -a (and older v1 has no -a)
    ps: 'ps',
    logs: 'logs -f --tail 200',
}

/**
 * `cd` to the project folder, then compose with its files and name; output and errors together.
 * Through sudo when docker needs it. Throws for names compose would not have made.
 */
export function composeCommand (docker: DockerCommand, tool: ComposeTool, project: Pick<ComposeProject, 'name' | 'workingDir' | 'configFiles' | 'envFiles'>, action: ComposeAction): string {
    if (!isProjectName(project.name)) {
        throw new Error(`not a compose project name: ${project.name}`)
    }
    if (needsFiles(action) && !project.configFiles.length) {
        throw new Error(`no compose file for ${project.name}`)
    }
    const parts: string[] = [docker === 'sudo -n docker' ? `sudo -n ${tool}` : tool]
    const dir = project.workingDir
    if (dir) {
        parts.push('--project-directory', shellQuote(dir))
    }
    for (const f of project.configFiles) {
        parts.push('-f', shellQuote(f))
    }
    for (const f of project.envFiles) {
        parts.push('--env-file', shellQuote(f))
    }
    parts.push('-p', shellQuote(project.name), action === 'ps' && tool === 'docker compose' ? 'ps -a' : ARGS[action], '2>&1')
    return dir ? `cd ${shellQuote(dir)} && ${parts.join(' ')}` : parts.join(' ')
}

