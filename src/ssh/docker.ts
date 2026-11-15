/**
 * Docker containers on a server through its own `docker` command (nothing is installed): listing,
 * logs, start / stop / restart, inspect. Accounts that may not use the Docker socket can go through
 * passwordless `sudo -n`. No `vscode` import (unit tested).
 */

export interface Container {
    /** Full id (64 hex); commands use it, so names never reach the shell */
    id: string
    name: string
    image: string
    /** running, exited, paused, restarting, created, dead… */
    state: string
    /** "Up 3 hours", "Exited (0) 2 days ago" */
    status: string
    ports: string
}

/** How to call docker on this server */
export type DockerCommand = 'docker' | 'sudo -n docker'

/** One JSON object per line; `--no-trunc` for full ids */
export const PS_ARGS = "ps -a --no-trunc --format '{{json .}}'"

const ID = /^[0-9a-f]{12,64}$/

function str (v: unknown): string {
    return typeof v === 'string' ? v : ''
}

/** Running containers first, then by name */
export function parseContainers (stdout: string): Container[] {
    const list: Container[] = []
    for (const line of stdout.split('\n')) {
        const text = line.trim()
        if (!text.startsWith('{')) {
            continue
        }
        let o: Record<string, unknown>
        try {
            o = JSON.parse(text) as Record<string, unknown>
        } catch {
            continue
        }
        const id = str(o.ID)
        if (!ID.test(id)) {
            continue
        }
        const status = str(o.Status)
        // Docker before 20.10 has no State: tell it from the status text
        const state = str(o.State) || (/^Up\b/.test(status) ? (/\(Paused\)/.test(status) ? 'paused' : 'running') : /^Restarting\b/.test(status) ? 'restarting' : /^Created\b/.test(status) ? 'created' : 'exited')
        list.push({ id, name: str(o.Names).split(',')[0] || id.slice(0, 12), image: str(o.Image), state: state.toLowerCase(), status, ports: str(o.Ports) })
    }
    const running = (c: Container): number => (c.state === 'running' ? 0 : 1)
    return list.sort((a, b) => running(a) - running(b) || a.name.localeCompare(b.name))
}

export type DockerProblem = 'missing' | 'permission' | 'daemon' | 'other'

/** Why `docker ps` failed, from its exit code and error text */
export function classifyDockerError (code: number | null, stderr: string): DockerProblem {
    if (code === 127 || /docker: (command )?not found|No such file or directory/i.test(stderr)) {
        return 'missing'
    }
    if (/permission denied/i.test(stderr)) {
        return 'permission'
    }
    if (/Cannot connect to the Docker daemon|Is the docker daemon running/i.test(stderr)) {
        return 'daemon'
    }
    return 'other'
}

function checkId (id: string): string {
    if (!ID.test(id)) {
        throw new Error(`not a container id: ${id}`)
    }
    return id
}

export function listCommand (docker: DockerCommand): string {
    return `${docker} ${PS_ARGS}`
}

/** Last `lines` lines, then follow; stderr of the container too */
export function logsCommand (docker: DockerCommand, id: string, lines = 200): string {
    return `${docker} logs -f --tail ${Math.max(0, Math.floor(lines))} ${checkId(id)} 2>&1`
}

export type ContainerAction = 'start' | 'stop' | 'restart'

export function actionCommand (docker: DockerCommand, action: ContainerAction, id: string): string {
    return `${docker} ${action} ${checkId(id)}`
}

export function inspectCommand (docker: DockerCommand, id: string): string {
    return `${docker} inspect ${checkId(id)}`
}

/**
 * Typed into an SSH terminal: a shell in the container, bash when it has one. Interactive, so
 * `sudo` (not `sudo -n`) may ask for the password there.
 */
export function shellCommand (docker: DockerCommand, id: string): string {
    const prefix = docker === 'sudo -n docker' ? 'sudo docker' : 'docker'
    return `${prefix} exec -it ${checkId(id)} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`
}
