/**
 * "Listening Ports…": the TCP ports programs listen on at the server, with the program behind each,
 * and a forward to this PC in one step (same port number when it is free here). Ports already
 * forwarded are marked and open in the browser; their forward can be stopped from the list.
 *
 * From keybindings or other extensions: `{ host | profileId, port, action: "forward" | "open" }`
 * forwards right away and returns the port on this PC.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { ActiveForward, findFreePort } from '../forward/forwarder'
import { SshConnection } from '../ssh/connection'
import { forwardTarget, isAnyAddress, isLoopback, ListeningPort, parsePorts, PORTS_SCRIPT } from '../ssh/listeningPorts'
import { CommandContext, connectWithProgress, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'

async function listPorts (ctx: CommandContext, profile: HostProfile): Promise<{ uid: number, ports: ListeningPort[] }> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 8 * 1024 * 1024, stdin: Buffer.from(PORTS_SCRIPT) })
        try {
            return parsePorts(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the listening ports: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

/** The active local forward to this server port, if any */
function forwardOf (conn: SshConnection | undefined, port: number): ActiveForward | undefined {
    return conn?.forwards.list().find(f => f.spec.type === 'local' && f.spec.targetPort === port && f.state === 'active')
}

function localPort (f: ActiveForward): number {
    return f.actualPort ?? f.spec.bindPort
}

/** Who can reach the port on the server */
function reach (p: ListeningPort): string {
    if (p.addresses.some(isAnyAddress)) {
        return t('all networks ({0})', p.addresses.join(', '))
    }
    if (p.addresses.every(isLoopback)) {
        return t('only the server itself ({0})', p.addresses.join(', '))
    }
    return p.addresses.join(', ')
}

function who (p: ListeningPort): string {
    return p.program ? `${p.program}${p.pid !== undefined ? ` (${p.pid})` : ''}` : t('owner: {0}', p.user)
}

async function openInBrowser (port: number): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${port}/`))
}

/** Forwards the server port to this PC (same number when free); the connection stays while forwarded */
async function forward (ctx: CommandContext, profile: HostProfile, p: ListeningPort): Promise<number> {
    const conn = ctx.holds.acquire(profile)
    await connectWithProgress(conn)
    const existing = forwardOf(conn, p.port)
    if (existing) {
        return localPort(existing)
    }
    const local = await findFreePort('127.0.0.1', p.port) ?? 0
    const started = await conn.forwards.start({
        type: 'local', bindHost: '127.0.0.1', bindPort: local, targetHost: forwardTarget(p), targetPort: p.port,
        description: p.program ?? t('listening port'),
    })
    return started.actualPort ?? local
}

async function forwardAndTell (ctx: CommandContext, profile: HostProfile, p: ListeningPort): Promise<void> {
    const local = await forward(ctx, profile, p)
    const open = t('Open in browser')
    const copy = t('Copy address')
    const pick = await vscode.window.showInformationMessage(t('SSH {0}: server port {1} is now 127.0.0.1:{2} on this PC.', profile.name, p.port, local), open, copy)
    if (pick === open) {
        await openInBrowser(local)
    } else if (pick === copy) {
        await vscode.env.clipboard.writeText(`127.0.0.1:${local}`)
    }
}

async function stopForward (ctx: CommandContext, profile: HostProfile, port: number): Promise<void> {
    const conn = ctx.manager.get(profile.id)
    const f = forwardOf(conn, port)
    if (!conn || !f) {
        return
    }
    await conn.forwards.stop(f.id)
    if (!conn.forwards.list().length) {
        ctx.holds.release(profile.id) // a forwards-only connection closes with its last forward
    }
}

interface PortPick extends vscode.QuickPickItem {
    port: ListeningPort
}

async function showPorts (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<PortPick>()
    qp.title = t('Listening ports: {0}', profile.name)
    qp.placeholder = t('Pick a port to forward it to this PC')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    qp.buttons = [refresh]
    const browser: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('globe'), tooltip: t('Forward and open in browser') }
    const stop: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('debug-disconnect'), tooltip: t('Stop forwarding') }
    let ports: ListeningPort[] = []
    let uid = -1
    const render = (): void => {
        const conn = ctx.manager.get(profile.id)
        qp.items = ports.map(p => {
            const f = forwardOf(conn, p.port)
            return {
                label: `$(${f ? 'arrow-swap' : 'plug'}) ${p.port}`,
                description: [who(p), f ? t('→ 127.0.0.1:{0} on this PC', String(localPort(f))) : ''].filter(Boolean).join('  '),
                detail: [reach(p), p.command && p.command !== p.program ? p.command : ''].filter(Boolean).join(' · '),
                buttons: f ? [browser, stop] : [browser],
                port: p,
            }
        })
        const hidden = ports.filter(p => !p.program).length
        qp.placeholder = ports.length
            ? t('Pick a port to forward it to this PC ({0} ports){1}', String(ports.length),
                hidden && uid !== 0 ? t(' · programs of other accounts show their owner only') : '')
            : t('No program listens on a TCP port on {0}', profile.name)
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            ({ uid, ports } = await listPorts(ctx, profile))
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const job = (fn: () => Promise<void>): void => {
        fn().catch(e => void vscode.window.showErrorMessage(t('SSH {0}: could not forward: {1}', profile.name, errorMessage(e))))
    }
    qp.onDidTriggerButton(b => b === refresh && void load())
    qp.onDidTriggerItemButton(e => {
        const p = e.item.port
        if (e.button === stop) {
            job(async () => {
                await stopForward(ctx, profile, p.port)
                render()
            })
        } else {
            qp.hide()
            job(async () => openInBrowser(await forward(ctx, profile, p)))
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (!pick) {
            return
        }
        qp.hide()
        const f = forwardOf(ctx.manager.get(profile.id), pick.port.port)
        job(() => f ? openInBrowser(localPort(f)) : forwardAndTell(ctx, profile, pick.port))
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

/** `{ port, action }` from a keybinding or another extension; returns the port on this PC */
async function direct (ctx: CommandContext, profile: HostProfile, port: number, action: unknown): Promise<number> {
    const { ports } = await listPorts(ctx, profile)
    const p = ports.find(x => x.port === port)
    if (!p) {
        throw new Error(t('{0}: nothing listens on port {1}', profile.name, String(port)))
    }
    const local = await forward(ctx, profile, p)
    if (action === 'open') {
        await openInBrowser(local)
    }
    return local
}

export function registerPortCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('serverPorts', t('Listening ports'), async (arg?: unknown): Promise<number | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Listening ports'))
            if (!profile) {
                return undefined
            }
            const { port, action } = (arg && typeof arg === 'object' ? arg : {}) as { port?: unknown, action?: unknown }
            const n = typeof port === 'string' ? Number(port) : port
            // SEC-26: a forward opened silently only in test mode; otherwise the list, where the user picks
            if (typeof n === 'number' && Number.isInteger(n) && n > 0 && n < 65536 && runsUnattended(ctx.testMode, action, [])) {
                return direct(ctx, profile, n, action)
            }
            await showPorts(ctx, profile)
            return undefined
        }),
    ]
}
