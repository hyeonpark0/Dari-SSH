/**
 * Port forwarding commands (FWD-06…12). Replaces Tabby's SSHPortForwardingModal.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { DEFAULT_BIND_HOST, describeForward, ForwardSpec, ForwardType, forwardToSetting } from '../forward/spec'
import { HostProfile } from '../config/profile'
import { CommandContext, connectWithProgress, hostArg, parseTarget } from './common'
import type { Register } from './commands'
import { ForwardNode } from './hostTree'

function typePicks (): { label: string, detail: string, type: ForwardType }[] {
    return [
        { label: '$(arrow-right) Local (-L)', detail: t('Connections to a port on your PC → go from the server to the target (e.g. a database)'), type: 'local' },
        { label: '$(arrow-left) Remote (-R)', detail: t('Connections to a port on the server → go from your PC to the target (e.g. a dev server)'), type: 'remote' },
        { label: '$(globe) Dynamic (-D)', detail: t('Opens a SOCKS5 proxy on your PC to reach the internet/internal network through the server'), type: 'dynamic' },
    ]
}

function portInput (title: string, prompt: string, value?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
        title,
        prompt,
        value,
        ignoreFocusOut: true,
        validateInput: v => (/^\d+$/.test(v.trim()) && +v <= 65535 ? undefined : t('A number from 0 to 65535 (0 = pick a free port automatically)')),
    })
}

/** Asks for a forward definition (type, ports, target, bind address). */
export async function askForwardSpec (profile: HostProfile): Promise<ForwardSpec | undefined> {
    const title = (n: number) => t('SSH: {0} — add port forward ({1}/4)', profile.name, n)
    const typePick = await vscode.window.showQuickPick(typePicks(), { title: title(1), placeHolder: t('Forward type'), ignoreFocusOut: true })
    if (!typePick) {
        return undefined
    }
    const type = typePick.type

    const bindPortStr = await portInput(title(2), type === 'remote' ? t('Port to open on the server') : t('Port to open on your PC'), type === 'dynamic' ? '1080' : undefined)
    if (bindPortStr === undefined) {
        return undefined
    }
    const bindPort = parseInt(bindPortStr, 10)

    let targetHost = ''
    let targetPort = 0
    if (type !== 'dynamic') {
        const target = await vscode.window.showInputBox({
            title: title(3),
            prompt: type === 'local'
                ? t('Target host:port as seen from the server (e.g. localhost:5432, db.internal:3306)')
                : t('Target host:port as seen from your PC (e.g. localhost:3000)'),
            ignoreFocusOut: true,
            validateInput: v => (parseTarget(v) ? undefined : t('Enter it as host:port')),
        })
        if (target === undefined) {
            return undefined
        }
        const tgt = parseTarget(target)!
        targetHost = tgt.host
        targetPort = tgt.port
    }

    const bindPick = await vscode.window.showQuickPick([
        {
            label: type === 'remote' ? t('$(lock) Only from the server (127.0.0.1)') : t('$(lock) Only from your PC (127.0.0.1)'),
            detail: t('Recommended'),
            host: DEFAULT_BIND_HOST,
        },
        {
            label: t('$(warning) Open to all networks (0.0.0.0)'),
            detail: type === 'remote' ? t('Other PCs can also connect to the server port (requires sshd GatewayPorts)') : t('Other PCs on the same network can also connect to this port'),
            host: '0.0.0.0',
        },
    ], { title: title(4), placeHolder: t('Who can connect to this port?'), ignoreFocusOut: true })
    if (!bindPick) {
        return undefined
    }
    return { type, bindHost: bindPick.host, bindPort, targetHost, targetPort }
}

async function addForward (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, t('SSH: Add port forward'))
    if (!profile) {
        return
    }
    const spec = await askForwardSpec(profile)
    if (!spec) {
        return
    }
    const conn = ctx.holds.acquire(profile)
    await connectWithProgress(conn)
    const started = await conn.forwards.startWithFallback(spec)
    const label = describeForward(spec, started.actualPort)
    const saveToHost = t('Save to host settings')
    const openBrowser = t('Open in browser')
    const actions = profile.source === 'settings' ? [saveToHost] : []
    if (spec.type === 'local') {
        actions.push(openBrowser)
    }
    const pick = await vscode.window.showInformationMessage(t('SSH {0}: forward started — {1}', profile.name, label), ...actions)
    if (pick === saveToHost) {
        const raw = ctx.store.rawHost(profile.id)
        const existing = Array.isArray(raw?.forwards) ? raw!.forwards as unknown[] : []
        await ctx.store.updateHost(profile.id, { forwards: [...existing, forwardToSetting(started.spec)] })
    } else if (pick === openBrowser) {
        await openInBrowser(started.actualPort ?? spec.bindPort)
    }
}

async function openInBrowser (port: number): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${port}/`))
}

/** Connect just for the host's configured forwards (FWD-08). */
async function startForwards (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, t('SSH: Connect forwards only'), false)
    if (!profile) {
        return
    }
    if (!profile.forwards.length) {
        const add = t('Add forward')
        const pick = await vscode.window.showInformationMessage(t('SSH: {0} has no port forwards configured.', profile.name), add)
        if (pick === add) {
            await addForward(ctx, arg)
        }
        return
    }
    const conn = ctx.holds.acquire(profile)
    await connectWithProgress(conn) // configured forwards start automatically once connected
}

async function stopForward (ctx: CommandContext, arg: unknown): Promise<void> {
    if (!(arg instanceof ForwardNode)) {
        return
    }
    const conn = ctx.manager.get(arg.profile.id)
    if (!conn) {
        return
    }
    await conn.forwards.stop(arg.forward.id)
    if (!conn.forwards.list().length) {
        ctx.holds.release(arg.profile.id) // a forwards-only connection closes with its last forward
    }
}

export function registerForwardCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('addForward', t('Add port forward'), arg => addForward(ctx, arg)),
        reg('startForwards', t('Connect forwards'), arg => startForwards(ctx, arg)),
        reg('stopForward', t('Stop forward'), arg => stopForward(ctx, arg)),
        reg('openForwardInBrowser', t('Open in browser'), async arg => {
            if (arg instanceof ForwardNode) {
                await openInBrowser(arg.forward.actualPort ?? arg.forward.spec.bindPort)
            }
        }),
    ]
}
