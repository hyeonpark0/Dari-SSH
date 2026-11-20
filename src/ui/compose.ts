/**
 * "Docker Compose Projects…": the compose projects of a server, found from the labels of their
 * containers (so the list works without the compose command), with services, running / total,
 * unhealthy containers and the compose files. Per project: open a compose file (an sftp:// editor),
 * up -d, restart, pull, ps, follow the logs, down, and — separately, with a strong warning — down -v.
 * Uses the server's own `docker compose` or `docker-compose`; with neither, the project is read-only.
 * Long actions run with a progress notification and show compose's output in a read-only tab.
 *
 * From keybindings or other extensions: `{ host | profileId, project, action }` runs the action right
 * away (no confirmation: the caller chose it), except `downVolumes`, which always asks.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { sh } from '../sftp/shellFs'
import { ComposeAction, composeCommand, ComposeContainer, composeListScript, ComposeProject, ComposeTool, needsFiles, parseComposeList } from '../ssh/compose'
import { Container, DockerCommand } from '../ssh/docker'
import { classifySudoError } from '../ssh/systemd'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { pickAction as pickContainerAction, runDocker } from './docker'
import { openStreamTerminal } from './followFile'
import { showOutput } from './outputDocument'

type Action = ComposeAction | 'open'
const ACTIONS: Action[] = ['open', 'up', 'restart', 'pull', 'ps', 'logs', 'down', 'downVolumes']

interface Found {
    docker: DockerCommand
    tool?: ComposeTool
    projects: ComposeProject[]
}

async function listProjects (ctx: CommandContext, profile: HostProfile): Promise<Found> {
    const { docker, stdout } = await runDocker(ctx, profile, composeListScript)
    return { docker, ...parseComposeList(stdout) }
}

function countsText (p: ComposeProject): string {
    const parts = [t('{0}/{1} running', String(p.running), String(p.containers.length))]
    if (p.unhealthy) {
        parts.push(t('{0} unhealthy', String(p.unhealthy)))
    }
    return parts.join(' · ')
}

function actionLabel (action: Action): string {
    switch (action) {
        case 'open': return `$(go-to-file) ${t('Open the compose file')}`
        case 'up': return `$(debug-start) ${t('Up (create and start, up -d)')}`
        case 'restart': return `$(debug-restart) ${t('Restart')}`
        case 'pull': return `$(cloud-download) ${t('Pull images')}`
        case 'ps': return `$(list-flat) ${t('Status (ps)')}`
        case 'logs': return `$(output) ${t('Follow logs')}`
        case 'down': return `$(debug-stop) ${t('Down (remove containers and networks, keep volumes)')}`
        case 'downVolumes': return `$(trash) ${t('Down and delete volumes (down -v)…')}`
    }
}

/** Why an action cannot run, or undefined when it can */
function unavailable (found: Found, p: ComposeProject, action: Action): string | undefined {
    if (action === 'open') {
        return p.configFiles.length ? undefined : t('the containers do not name their compose files')
    }
    if (!found.tool) {
        return t('neither docker compose nor docker-compose is on the server')
    }
    if (needsFiles(action) && !p.configFiles.length) {
        return t('the containers do not name their compose files')
    }
    return undefined
}

async function openComposeFile (profile: HostProfile, p: ComposeProject, file?: string): Promise<void> {
    let path = file
    if (!path) {
        path = p.configFiles.length > 1
            ? (await vscode.window.showQuickPick(p.configFiles, { title: t('{0}: compose files', p.name), placeHolder: t('Pick a file to open') }))
            : p.configFiles[0]
    }
    if (path) {
        await vscode.window.showTextDocument(vscode.Uri.from({ scheme: SFTP_SCHEME, authority: profile.id, path }), { preview: false })
    }
}

function actionTitle (p: ComposeProject, action: ComposeAction): string {
    switch (action) {
        case 'up': return t('{0}: up -d…', p.name)
        case 'down': return t('{0}: down…', p.name)
        case 'downVolumes': return t('{0}: down -v…', p.name)
        case 'restart': return t('{0}: restart…', p.name)
        case 'pull': return t('{0}: pulling images…', p.name)
        default: return t('{0}: ps…', p.name)
    }
}

function doneText (p: ComposeProject, action: ComposeAction): string {
    switch (action) {
        case 'up': return t('{0} is up', p.name)
        case 'down': return t('{0} is down', p.name)
        case 'downVolumes': return t('{0} is down, volumes deleted', p.name)
        case 'restart': return t('{0} restarted', p.name)
        default: return t('{0}: images pulled', p.name)
    }
}

/** The modal questions before down and down -v; true to go on */
async function confirmDown (profile: HostProfile, p: ComposeProject, volumes: boolean): Promise<boolean> {
    const files = p.configFiles.join('\n')
    if (!volumes) {
        const yes = t('Down')
        return await vscode.window.showWarningMessage(
            t('Stop and remove the containers and networks of {0} on {1}?', p.name, profile.name),
            { modal: true, detail: t('Volumes are kept. {0} container(s) of {1}.', String(p.containers.length), p.services.join(', ')) + (files ? `\n${files}` : '') },
            yes) === yes
    }
    const yes = t('Delete the volumes')
    const answer = await vscode.window.showWarningMessage(
        t('Delete the volumes of {0} on {1}? The data in them is lost for good.', p.name, profile.name),
        { modal: true, detail: t('down -v removes the containers, the networks and the named volumes of the project (databases, uploads…). There is no undo.') + (files ? `\n${files}` : '') },
        yes)
    if (answer !== yes) {
        return false
    }
    const typed = await vscode.window.showInputBox({
        title: t('Delete the volumes of {0}', p.name),
        prompt: t('Type the project name to delete its volumes'),
        placeHolder: p.name,
        ignoreFocusOut: true,
        validateInput: v => (v === '' || v === p.name ? undefined : t('Type {0} exactly', p.name)),
    })
    return typed === p.name
}

/**
 * compose's own message, or why sudo refused. sudo -n says "a password is required" also for
 * commands no rule allows (a rule for /usr/bin/docker does not cover docker-compose).
 */
function failure (profile: HostProfile, p: ComposeProject, docker: DockerCommand, tool: ComposeTool, code: number | null, output: string): string {
    if (docker === 'sudo -n docker') {
        switch (classifySudoError(code, output)) {
            case 'password':
                return t('{0}: sudo -n {1} needs a password on {2}. Allow {1} without a password (NOPASSWD) or add the account to the docker group', p.name, tool, profile.name)
            case 'denied':
                return t('{0}: sudo does not allow {1} on {2}', p.name, tool, profile.name)
        }
    }
    const last = output.trim().split('\n').slice(-3).join(' ').trim()
    return t('{0}: {1}', p.name, last || t('exit code {0}', String(code)))
}

async function runAction (ctx: CommandContext, profile: HostProfile, found: Found, p: ComposeProject, action: Action, confirm: boolean): Promise<void> {
    const why = unavailable(found, p, action)
    if (why) {
        throw new Error(t('{0}: {1}', p.name, why))
    }
    if (action === 'open') {
        await openComposeFile(profile, p)
        return
    }
    const tool = found.tool!
    if (action === 'logs') {
        openStreamTerminal(ctx, profile, {
            script: composeCommand(found.docker, tool, p, 'logs'),
            label: p.name,
            name: t('compose logs {0} ({1})', p.name, profile.name),
            icon: 'layers',
        })
        return
    }
    if ((action === 'down' && confirm) || action === 'downVolumes') {
        if (!await confirmDown(profile, p, action === 'downVolumes')) {
            return
        }
    }
    const command = composeCommand(found.docker, tool, p, action)
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: actionTitle(p, action) }, () =>
        withConnection(ctx, profile, conn => conn.exec(sh(command), { maxBytes: 8 * 1024 * 1024 })))
    // 2>&1: compose writes its progress to stderr
    const output = r.stdout.toString('utf8') + r.stderr
    const title = t('{0} {1} ({2})', p.name, action === 'downVolumes' ? 'down -v' : action, profile.name)
    if (r.code !== 0) {
        await showOutput(title, output, 'log')
        throw new Error(failure(profile, p, found.docker, tool, r.code, output))
    }
    if (action === 'ps' || action === 'up' || action === 'pull' || action === 'down' || action === 'downVolumes') {
        await showOutput(title, output, 'log')
    }
    if (action !== 'ps') {
        void vscode.window.setStatusBarMessage(`$(check) ${doneText(p, action)}`, 5000)
    }
}

function asContainer (c: ComposeContainer): Container {
    const status = [c.state + (c.exitCode !== undefined ? ` (${c.exitCode})` : ''), c.health].filter(Boolean).join(', ')
    return { id: c.id, name: c.name, image: c.image, state: c.state, status, ports: '' }
}

interface ProjectActionPick extends vscode.QuickPickItem {
    action?: Action
    container?: ComposeContainer
}

async function pickProjectAction (ctx: CommandContext, profile: HostProfile, found: Found, p: ComposeProject): Promise<void> {
    const items: ProjectActionPick[] = []
    if (!found.tool) {
        items.push({ label: `$(info) ${t('Read-only: neither docker compose nor docker-compose is on {0}', profile.name)}`, detail: t('Nothing is installed on the server. The containers below can still be managed one by one.') })
    }
    for (const a of ACTIONS) {
        if (!unavailable(found, p, a)) {
            items.push({ label: actionLabel(a), action: a })
        }
    }
    items.push({ label: t('Containers'), kind: vscode.QuickPickItemKind.Separator })
    for (const c of p.containers) {
        const icon = c.health === 'unhealthy' ? 'warning' : c.state === 'running' ? 'vm-running' : 'vm-outline'
        items.push({ label: `$(${icon}) ${c.name}`, description: c.service, detail: asContainer(c).status, container: c })
    }
    const pick = await vscode.window.showQuickPick(items, {
        title: `${p.name} · ${countsText(p)}`,
        placeHolder: [p.configFiles.join(', ') || p.workingDir, found.tool && (found.docker === 'sudo -n docker' ? `sudo ${found.tool}` : found.tool)].filter(Boolean).join(' · '),
        matchOnDescription: true,
    })
    if (pick?.action) {
        await runAction(ctx, profile, found, p, pick.action, true)
    } else if (pick?.container) {
        await pickContainerAction(ctx, profile, found.docker, asContainer(pick.container))
    }
}

interface ProjectPick extends vscode.QuickPickItem {
    project: ComposeProject
}

async function showProjects (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<ProjectPick>()
    qp.title = t('Docker Compose: {0}', profile.name)
    qp.placeholder = t('Pick a compose project')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    qp.buttons = [refresh]
    const open: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open the compose file') }
    const logs: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: t('Follow logs') }
    let found: Found = { docker: 'docker', projects: [] }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            found = await listProjects(ctx, profile)
            qp.items = found.projects.map(p => ({
                label: `$(${p.unhealthy ? 'warning' : p.running ? 'layers-active' : 'layers'}) ${p.name}`,
                description: countsText(p),
                detail: [p.services.join(', '), p.configFiles.join(', ') || p.workingDir].filter(Boolean).join(' · '),
                buttons: [...(p.configFiles.length ? [open] : []), ...(found.tool ? [logs] : [])],
                project: p,
            }))
            const toolText = found.tool
                ? (found.docker === 'sudo -n docker' ? `sudo ${found.tool}` : found.tool)
                : t('read-only: no docker compose or docker-compose')
            qp.placeholder = found.projects.length
                ? t('Pick a compose project ({0}) · {1}', String(found.projects.length), toolText)
                : t('No compose projects on {0}', profile.name)
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (p: ComposeProject, action: Action | undefined): void => {
        qp.hide()
        const job = action ? runAction(ctx, profile, found, p, action, true) : pickProjectAction(ctx, profile, found, p)
        job.catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => b === refresh && void load())
    qp.onDidTriggerItemButton(e => run(e.item.project, e.button === open ? 'open' : 'logs'))
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick) {
            run(pick.project, undefined)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

/** `{ project, action }` from a keybinding or another extension */
async function direct (ctx: CommandContext, profile: HostProfile, name: string, action: unknown): Promise<void> {
    const found = await listProjects(ctx, profile)
    const p = found.projects.find(x => x.name === name)
    if (!p) {
        throw new Error(t('{0}: no compose project {1}', profile.name, name))
    }
    // SEC-26: a change runs straight away only in test mode; otherwise the action menu (and its confirmation)
    if (typeof action === 'string' && (ACTIONS as string[]).includes(action) && runsUnattended(ctx.testMode, action, ['open', 'ps', 'logs'])) {
        await runAction(ctx, profile, found, p, action as Action, false)
    } else {
        await pickProjectAction(ctx, profile, found, p)
    }
}

export function registerComposeCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('dockerCompose', t('Docker Compose projects'), async (arg?: unknown) => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Docker Compose projects'))
            if (!profile) {
                return
            }
            const { project, action } = (arg && typeof arg === 'object' ? arg : {}) as { project?: unknown, action?: unknown }
            if (typeof project === 'string' && project) {
                await direct(ctx, profile, project, action)
            } else {
                await showProjects(ctx, profile)
            }
        }),
    ]
}
