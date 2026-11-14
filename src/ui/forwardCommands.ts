/**
 * Port forwarding commands (FWD-06…12). Replaces Tabby's SSHPortForwardingModal.
 */
import * as vscode from 'vscode'
import { DEFAULT_BIND_HOST, describeForward, ForwardSpec, ForwardType, forwardToSetting } from '../forward/spec'
import { HostProfile } from '../config/profile'
import { CommandContext, connectWithProgress, hostArg, parseTarget } from './common'
import type { Register } from './commands'
import { ForwardNode } from './hostTree'

const TYPE_PICKS: { label: string, detail: string, type: ForwardType }[] = [
    { label: '$(arrow-right) Local (-L)', detail: '내 PC의 포트로 접속하면 → 서버에서 대상(예: DB)으로 연결', type: 'local' },
    { label: '$(arrow-left) Remote (-R)', detail: '서버의 포트로 접속하면 → 내 PC에서 대상(예: 개발 서버)으로 연결', type: 'remote' },
    { label: '$(globe) Dynamic (-D)', detail: '내 PC에 SOCKS5 프록시를 열어 서버를 거쳐 인터넷/내부망에 접속', type: 'dynamic' },
]

function portInput (title: string, prompt: string, value?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
        title,
        prompt,
        value,
        ignoreFocusOut: true,
        validateInput: v => (/^\d+$/.test(v.trim()) && +v <= 65535 ? undefined : '0~65535 숫자 (0 = 빈 포트 자동 선택)'),
    })
}

/** Asks for a forward definition (type, ports, target, bind address). */
export async function askForwardSpec (profile: HostProfile): Promise<ForwardSpec | undefined> {
    const title = (n: number) => `SSH: ${profile.name} — 포트 포워딩 추가 (${n}/4)`
    const typePick = await vscode.window.showQuickPick(TYPE_PICKS, { title: title(1), placeHolder: '포워딩 종류', ignoreFocusOut: true })
    if (!typePick) {
        return undefined
    }
    const type = typePick.type

    const bindPortStr = await portInput(title(2), type === 'remote' ? '서버에서 열 포트' : '내 PC에서 열 포트', type === 'dynamic' ? '1080' : undefined)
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
                ? '서버 입장에서 연결할 대상 host:port (예: localhost:5432, db.internal:3306)'
                : '내 PC 입장에서 연결할 대상 host:port (예: localhost:3000)',
            ignoreFocusOut: true,
            validateInput: v => (parseTarget(v) ? undefined : 'host:port 형식으로 입력하세요'),
        })
        if (target === undefined) {
            return undefined
        }
        const t = parseTarget(target)!
        targetHost = t.host
        targetPort = t.port
    }

    const where = type === 'remote' ? '서버' : '내 PC'
    const bindPick = await vscode.window.showQuickPick([
        { label: `$(lock) ${where}에서만 접속 (127.0.0.1)`, detail: '권장', host: DEFAULT_BIND_HOST },
        {
            label: `$(warning) 모든 네트워크에 공개 (0.0.0.0)`,
            detail: type === 'remote' ? '다른 PC에서도 서버 포트로 접속 가능 (sshd GatewayPorts 필요)' : '같은 네트워크의 다른 PC도 이 포트로 접속할 수 있습니다',
            host: '0.0.0.0',
        },
    ], { title: title(4), placeHolder: '누가 이 포트에 접속할 수 있나요?', ignoreFocusOut: true })
    if (!bindPick) {
        return undefined
    }
    return { type, bindHost: bindPick.host, bindPort, targetHost, targetPort }
}

async function addForward (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, 'SSH: 포트 포워딩 추가')
    if (!profile) {
        return
    }
    const spec = await askForwardSpec(profile)
    if (!spec) {
        return
    }
    const conn = ctx.holds.acquire(profile)
    await connectWithProgress(conn)
    const started = await conn.forwards.start(spec)
    const label = describeForward(spec, started.actualPort)
    const actions = profile.source === 'settings' ? ['호스트 설정에 저장'] : []
    if (spec.type === 'local') {
        actions.push('브라우저에서 열기')
    }
    const pick = await vscode.window.showInformationMessage(`SSH ${profile.name}: 포워딩 시작 — ${label}`, ...actions)
    if (pick === '호스트 설정에 저장') {
        const raw = ctx.store.rawHost(profile.id)
        const existing = Array.isArray(raw?.forwards) ? raw!.forwards as unknown[] : []
        await ctx.store.updateHost(profile.id, { forwards: [...existing, forwardToSetting(spec)] })
    } else if (pick === '브라우저에서 열기') {
        await openInBrowser(started.actualPort ?? spec.bindPort)
    }
}

async function openInBrowser (port: number): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${port}/`))
}

/** Connect just for the host's configured forwards (FWD-08). */
async function startForwards (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, 'SSH: 포워딩만 연결', false)
    if (!profile) {
        return
    }
    if (!profile.forwards.length) {
        const add = '포워딩 추가'
        const pick = await vscode.window.showInformationMessage(`SSH: ${profile.name} 에는 설정된 포트 포워딩이 없습니다.`, add)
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
        reg('addForward', '포트 포워딩 추가', arg => addForward(ctx, arg)),
        reg('startForwards', '포워딩 연결', arg => startForwards(ctx, arg)),
        reg('stopForward', '포워딩 중지', arg => stopForward(ctx, arg)),
        reg('openForwardInBrowser', '브라우저에서 열기', async arg => {
            if (arg instanceof ForwardNode) {
                await openInBrowser(arg.forward.actualPort ?? arg.forward.spec.bindPort)
            }
        }),
    ]
}
