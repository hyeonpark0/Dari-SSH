/**
 * "Docker Containers…": the containers of a server in a list (running first), and per container:
 * follow the logs, open a shell inside, start / stop / restart, inspect, copy the id. Uses the
 * server's own docker command; accounts outside the docker group go through passwordless sudo.
 *
 * From keybindings or other extensions: `{ host | profileId, container: name or id, action }`
 * runs the action right away (no confirmation: the caller chose it).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { sh } from '../sftp/shellFs'
import {
    actionCommand, classifyDockerError, Container, ContainerAction, DockerCommand, DockerProblem, inspectCommand, listCommand, logsCommand,
    parseContainers, shellCommand,
} from '../ssh/docker'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { openStreamTerminal } from './followFile'
import { showOutput } from './outputDocument'

type Action = ContainerAction | 'logs' | 'shell' | 'inspect' | 'copyId'
const ACTIONS: Action[] = ['logs', 'shell', 'start', 'stop', 'restart', 'inspect', 'copyId']

/** How docker worked on each host (plain or through sudo), for this session */
const dockerCommands = new Map<string, DockerCommand>()

function problemMessage (profile: HostProfile, problem: DockerProblem, stderr: string): string {
    switch (problem) {
        case 'missing':
            return t('{0}: Docker is not installed (no docker command)', profile.name)
        case 'permission':
            return t('{0}: this account may not use Docker. Add it to the docker group (sudo usermod -aG docker $USER, then log in again) or allow sudo for docker without a password', profile.name)
        case 'daemon':
            return t('{0}: the Docker daemon is not running', profile.name)
        default:
            return t('{0}: docker failed: {1}', profile.name, stderr.trim() || t('no error message'))
    }
}

/**
 * Runs a docker script (under `sh -c`) built for plain docker or sudo; finds out on the first
 * call whether docker needs sudo on this host. Also used by the compose projects.
 */
export async function runDocker (ctx: CommandContext, profile: HostProfile, script: (docker: DockerCommand) => string): Promise<{ docker: DockerCommand, stdout: string }> {
    return withConnection(ctx, profile, async conn => {
        const known = dockerCommands.get(profile.id)
        const tries: DockerCommand[] = known ? [known] : ['docker', 'sudo -n docker']
        let first: { problem: DockerProblem, stderr: string } | undefined
        for (const docker of tries) {
            const r = await conn.exec(sh(script(docker)), { maxBytes: 8 * 1024 * 1024 })
            if (r.code === 0) {
                dockerCommands.set(profile.id, docker)
                return { docker, stdout: r.stdout.toString('utf8') }
            }
            first ??= { problem: classifyDockerError(r.code, r.stderr), stderr: r.stderr }
            // sudo only helps when the socket is the problem
            if (first.problem !== 'permission') {
                break
            }
        }
        dockerCommands.delete(profile.id)
        throw new Error(problemMessage(profile, first!.problem, first!.stderr))
    })
}

async function listContainers (ctx: CommandContext, profile: HostProfile): Promise<{ docker: DockerCommand, containers: Container[] }> {
    const { docker, stdout } = await runDocker(ctx, profile, listCommand)
    return { docker, containers: parseContainers(stdout) }
}

function actionLabel (action: Action): string {
    switch (action) {
        case 'logs': return `$(output) ${t('Follow logs')}`
        case 'shell': return `$(terminal) ${t('Open a shell in the container')}`
        case 'start': return `$(debug-start) ${t('Start')}`
        case 'stop': return `$(debug-stop) ${t('Stop')}`
        case 'restart': return `$(debug-restart) ${t('Restart')}`
        case 'inspect': return `$(json) ${t('Details (docker inspect)')}`
        case 'copyId': return `$(copy) ${t('Copy container id')}`
    }
}

function available (c: Container, action: Action): boolean {
    const running = c.state === 'running' || c.state === 'paused' || c.state === 'restarting'
    switch (action) {
        case 'shell': return c.state === 'running'
        case 'start': return !running
        case 'stop':
        case 'restart': return running
        default: return true
    }
}

async function runAction (ctx: CommandContext, profile: HostProfile, docker: DockerCommand, c: Container, action: Action, confirm: boolean): Promise<void> {
    switch (action) {
        case 'logs':
            openStreamTerminal(ctx, profile, {
                script: logsCommand(docker, c.id),
                label: c.name,
                name: t('docker logs {0} ({1})', c.name, profile.name),
            })
            return
        case 'shell': {
            const options = sshTerminalOptions(profile, ctx.manager, ctx.logger)
            const terminal = vscode.window.createTerminal({ ...options, name: t('{0} (container on {1})', c.name, profile.name), iconPath: new vscode.ThemeIcon('package') })
            terminal.show()
            // Queued until the shell is open; the leading space keeps it out of the shell history
            terminal.sendText(` ${shellCommand(docker, c.id)}`, true)
            return
        }
        case 'inspect': {
            const r = await withConnection(ctx, profile, conn => conn.exec(sh(inspectCommand(docker, c.id)), { maxBytes: 8 * 1024 * 1024 }))
            if (r.code !== 0) {
                throw new Error(r.stderr.trim() || t('docker inspect failed'))
            }
            await showOutput(t('{0} inspect ({1})', c.name, profile.name), r.stdout.toString('utf8'), 'json')
            return
        }
        case 'copyId':
            await vscode.env.clipboard.writeText(c.id)
            void vscode.window.setStatusBarMessage(t('Copied the id of {0}', c.name), 3000)
            return
        default: {
            if (confirm && action !== 'start') {
                const yes = action === 'stop' ? t('Stop') : t('Restart')
                const question = action === 'stop'
                    ? t('Stop the container {0} on {1}?', c.name, profile.name)
                    : t('Restart the container {0} on {1}?', c.name, profile.name)
                if (await vscode.window.showWarningMessage(question, { modal: true, detail: `${c.image} · ${c.status}` }, yes) !== yes) {
                    return
                }
            }
            const title = { start: t('Starting {0}…', c.name), stop: t('Stopping {0}…', c.name), restart: t('Restarting {0}…', c.name) }[action]
            const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () =>
                withConnection(ctx, profile, conn => conn.exec(sh(actionCommand(docker, action, c.id)))))
            if (r.code !== 0) {
                throw new Error(t('{0}: {1}', c.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
            }
            const done = { start: t('{0} started', c.name), stop: t('{0} stopped', c.name), restart: t('{0} restarted', c.name) }[action]
            void vscode.window.setStatusBarMessage(`$(check) ${done}`, 5000)
        }
    }
}

interface ActionPick extends vscode.QuickPickItem {
    action: Action
}

/** The actions of one container (also from a compose project) */
export async function pickAction (ctx: CommandContext, profile: HostProfile, docker: DockerCommand, c: Container): Promise<void> {
    const items: ActionPick[] = ACTIONS.filter(a => available(c, a)).map(a => ({ label: actionLabel(a), action: a }))
    const pick = await vscode.window.showQuickPick(items, { title: `${c.name} · ${c.image}`, placeHolder: c.status })
    if (pick) {
        await runAction(ctx, profile, docker, c, pick.action, true)
    }
}

interface ContainerPick extends vscode.QuickPickItem {
    container: Container
}

const logsButton: () => vscode.QuickInputButton = () => ({ iconPath: new vscode.ThemeIcon('output'), tooltip: t('Follow logs') })
const shellButton: () => vscode.QuickInputButton = () => ({ iconPath: new vscode.ThemeIcon('terminal'), tooltip: t('Open a shell in the container') })

async function showContainers (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<ContainerPick>()
    qp.title = t('Docker: {0}', profile.name)
    qp.placeholder = t('Pick a container')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const compose: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('layers'), tooltip: t('Docker Compose projects') }
    qp.buttons = [compose, refresh]
    let docker: DockerCommand = 'docker'
    const logs = logsButton()
    const shell = shellButton()
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            const r = await listContainers(ctx, profile)
            docker = r.docker
            qp.items = r.containers.map(c => ({
                label: `$(${c.state === 'running' ? 'vm-running' : 'vm-outline'}) ${c.name}`,
                description: c.image,
                detail: [c.status, c.ports].filter(Boolean).join(' · '),
                buttons: c.state === 'running' ? [logs, shell] : [logs],
                container: c,
            }))
            qp.placeholder = r.containers.length
                ? t('Pick a container ({0}, {1} running){2}', String(r.containers.length), String(r.containers.filter(c => c.state === 'running').length), docker === 'sudo -n docker' ? ' · sudo' : '')
                : t('No containers on {0}', profile.name)
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (c: Container, action: Action | undefined): void => {
        qp.hide()
        const job = action ? runAction(ctx, profile, docker, c, action, true) : pickAction(ctx, profile, docker, c)
        job.catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        } else if (b === compose) {
            qp.hide()
            void vscode.commands.executeCommand('dari.dockerCompose', { profileId: profile.id })
        }
    })
    qp.onDidTriggerItemButton(e => run(e.item.container, e.button === logs ? 'logs' : 'shell'))
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick) {
            run(pick.container, undefined)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

/** `{ container, action }` from a keybinding or another extension */
async function direct (ctx: CommandContext, profile: HostProfile, ref: string, action: unknown): Promise<void> {
    const { docker, containers } = await listContainers(ctx, profile)
    const c = containers.find(x => x.name === ref) ?? containers.find(x => ref.length >= 4 && x.id.startsWith(ref))
    if (!c) {
        throw new Error(t('{0}: no container {1}', profile.name, ref))
    }
    // SEC-26: a change runs straight away only in test mode; otherwise the action menu (and its confirmation)
    if (typeof action === 'string' && (ACTIONS as string[]).includes(action) && runsUnattended(ctx.testMode, action, ['logs', 'shell', 'inspect', 'copyId'])) {
        if (!available(c, action as Action)) {
            throw new Error(t('{0}: cannot {1} a container that is {2}', c.name, action, c.state))
        }
        await runAction(ctx, profile, docker, c, action as Action, false)
    } else {
        await pickAction(ctx, profile, docker, c)
    }
}

export function registerDockerCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('dockerContainers', t('Docker containers'), async (arg?: unknown) => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Docker containers'))
            if (!profile) {
                return
            }
            const { container, action } = (arg && typeof arg === 'object' ? arg : {}) as { container?: unknown, action?: unknown }
            if (typeof container === 'string' && container) {
                await direct(ctx, profile, container, action)
            } else {
                await showContainers(ctx, profile)
            }
        }),
    ]
}
