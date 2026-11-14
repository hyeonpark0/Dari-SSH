/**
 * Host editing without opening settings.json (UI-16, UI-19, DATA-24).
 * A field menu instead of Tabby's tabbed profile editor; "settings.json에서 편집" covers the rest.
 */
import * as os from 'os'
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { AUTH_MODES, BACKSPACE_MODES, describeProfile, HostProfile, SESSION_END_MODES, SessionEndMode } from '../config/profile'
import { parseQuickConnect } from '../config/quickConnect'
import { describeForward, forwardToSetting } from '../forward/spec'
import { AUTH_LABELS, CommandContext, pickHost , resolveHost } from './common'
import type { Register } from './commands'

type Field = vscode.QuickPickItem & { key: string }

function show (v: unknown): string {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) {
        return '(없음)'
    }
    return Array.isArray(v) ? v.join(', ') : String(v)
}

async function text (title: string, prompt: string, value: string | undefined, validate?: (v: string) => string | undefined): Promise<string | undefined> {
    return vscode.window.showInputBox({ title, prompt, value: value ?? '', ignoreFocusOut: true, validateInput: validate })
}

/** Returns the patch for one field, or undefined when cancelled. `{}` = no change. */
async function editField (ctx: CommandContext, p: HostProfile, key: string): Promise<Record<string, unknown> | undefined> {
    const title = `SSH: ${p.name} 편집`
    switch (key) {
        case 'name': {
            const v = await text(title, '표시 이름', p.name)
            return v === undefined ? undefined : { name: v.trim() || undefined }
        }
        case 'group': {
            const v = await text(title, '그룹 (예: 운영/웹 — 비우면 그룹 없음)', p.group)
            return v === undefined ? undefined : { group: v.trim() || undefined }
        }
        case 'host': {
            const v = await text(title, '서버 주소', p.host, s => (s.trim() ? undefined : '주소를 입력하세요'))
            return v === undefined ? undefined : { host: v.trim() }
        }
        case 'port': {
            const v = await text(title, '포트', String(p.port), s => (/^\d+$/.test(s) && +s >= 1 && +s <= 65535 ? undefined : '1~65535'))
            return v === undefined ? undefined : { port: parseInt(v, 10) === 22 ? undefined : parseInt(v, 10) }
        }
        case 'user': {
            const v = await text(title, '사용자 이름 (비우면 접속할 때 묻기, $USER 처럼 환경 변수 가능)', p.user)
            return v === undefined ? undefined : { user: v.trim() || undefined }
        }
        case 'auth': {
            const pick = await vscode.window.showQuickPick(AUTH_MODES.map(m => ({ ...AUTH_LABELS[m], mode: m, picked: m === p.auth })), { title, placeHolder: '인증 방식' })
            return pick ? { auth: pick.mode === 'auto' ? undefined : pick.mode } : undefined
        }
        case 'privateKeys': {
            const files = await vscode.window.showOpenDialog({
                title: '개인 키 파일 선택 (취소하면 키 목록을 비울지 묻습니다)',
                defaultUri: vscode.Uri.file(posixPath.join(os.homedir().replace(/\\/g, '/'), '.ssh')),
                canSelectMany: true,
                openLabel: '이 키 사용',
            })
            if (files?.length) {
                return { privateKeys: files.map(f => f.fsPath) }
            }
            if (p.privateKeys.length) {
                const clear = '키 목록 비우기 (자동 탐색)'
                return (await vscode.window.showQuickPick([clear, '그대로 두기'], { title })) === clear ? { privateKeys: undefined } : {}
            }
            return {}
        }
        case 'remotePath': {
            const v = await text(title, '원격 시작 경로 (터미널 시작 위치, "원격 폴더 열기" 기본값)', p.remotePath, s => (!s.trim() || s.trim().startsWith('/') ? undefined : '/ 로 시작하는 절대 경로'))
            return v === undefined ? undefined : { remotePath: v.trim() || undefined }
        }
        case 'jumpHost': {
            const none = { label: '$(close) 점프 호스트 없음 (직접 연결)', ref: '' }
            const typed = { label: '$(edit) 직접 입력 (user@host:port, 여러 단계는 쉼표로)', ref: '?' }
            const others = ctx.store.all()
                .filter(h => h.id !== p.id && h.source !== 'quick')
                .map(h => ({ label: `$(vm) ${h.name}`, description: describeProfile(h), ref: h.source === 'settings' ? h.id : h.name }))
            const pick = await vscode.window.showQuickPick([none, typed, ...others], { title, placeHolder: `현재: ${show(p.jumpHosts)}` })
            if (!pick) {
                return undefined
            }
            if (pick.ref === '?') {
                const v = await text(title, '점프 호스트 (예: admin@bastion.example.com:22, 여러 단계: a,b)', p.jumpHosts.join(','),
                    s => (s.split(',').every(x => parseQuickConnect(x.trim()) || ctx.store.findByRef(x.trim())) ? undefined : '호스트 이름 또는 user@host:port'))
                return v === undefined ? undefined : { jumpHost: v.trim() || undefined }
            }
            return { jumpHost: pick.ref || undefined, proxyCommand: pick.ref ? undefined : p.proxyCommand }
        }
        case 'proxyCommand': {
            const v = await text(title, 'ProxyCommand (예: ssh -W %h:%p bastion — 셸 연산자는 쓸 수 없음, 비우면 사용 안 함)', p.proxyCommand)
            return v === undefined ? undefined : { proxyCommand: v.trim() || undefined }
        }
        case 'proxy': {
            const pick = await vscode.window.showQuickPick([
                { label: '$(close) 프록시 없음', type: '' },
                { label: '$(globe) SOCKS5', type: 'socks5' },
                { label: '$(globe) HTTP CONNECT', type: 'http' },
            ], { title, placeHolder: `현재: ${p.proxy ? `${p.proxy.type} ${p.proxy.host}:${p.proxy.port}` : '없음'}` })
            if (!pick) {
                return undefined
            }
            if (!pick.type) {
                return { proxy: undefined }
            }
            const v = await text(title, `${pick.type} 프록시 host:port`, p.proxy ? `${p.proxy.host}:${p.proxy.port}` : (pick.type === 'socks5' ? '127.0.0.1:1080' : ''),
                s => (/^(\[[^\]]+\]|[^:\s]+):\d{1,5}$/.test(s.trim()) ? undefined : 'host:port 형식'))
            if (v === undefined) {
                return undefined
            }
            const i = v.trim().lastIndexOf(':')
            return { proxy: { type: pick.type, host: v.trim().slice(0, i).replace(/^\[|\]$/g, ''), port: parseInt(v.trim().slice(i + 1), 10) } }
        }
        case 'agentForward': {
            const pick = await vscode.window.showQuickPick(['켜기', '끄기'], {
                title,
                placeHolder: '서버에서 내 SSH 에이전트(키)를 쓸 수 있게 합니다. 믿을 수 있는 서버에서만 켜세요',
            })
            return pick ? { agentForward: pick === '켜기' ? true : undefined } : undefined
        }
        case 'onSessionEnd': {
            const labels: Record<SessionEndMode, string> = {
                auto: '기본 — exit 하면 닫고, 끊기면 [Enter] 다시 연결 안내',
                keep: '항상 남겨 두기 — exit 해도 탭 유지',
                close: '끊기면 탭 닫기',
                reconnect: '끊기면 자동으로 다시 연결 (최대 5번)',
            }
            const pick = await vscode.window.showQuickPick(SESSION_END_MODES.map(m => ({ label: m, description: labels[m], picked: m === p.onSessionEnd })), { title, placeHolder: '연결이 끝났을 때' })
            return pick ? { onSessionEnd: pick.label === 'auto' ? undefined : pick.label } : undefined
        }
        case 'backspace': {
            const pick = await vscode.window.showQuickPick(BACKSPACE_MODES.map(m => ({ label: m, picked: m === p.backspace })), { title, placeHolder: 'Backspace 키가 보낼 값 (원격에서 ^? / ^H 가 찍히면 변경)' })
            return pick ? { backspace: pick.label === 'backspace' ? undefined : pick.label } : undefined
        }
        case 'dynamicTitle': {
            const pick = await vscode.window.showQuickPick(['켜기', '끄기'], { title, placeHolder: '원격 셸이 터미널 탭 제목을 바꾸도록 허용' })
            return pick ? { dynamicTitle: pick === '켜기' ? true : undefined } : undefined
        }
        case 'forwards': {
            const items = p.forwards.map((f, i) => ({ label: describeForward(f), description: f.description, index: i }))
            const pick = await vscode.window.showQuickPick(items, { title, placeHolder: '삭제할 포워딩을 고르세요 (추가는 호스트 우클릭 → 포트 포워딩 추가)', canPickMany: true })
            if (!pick?.length) {
                return pick ? {} : undefined
            }
            const remove = new Set(pick.map(x => x.index))
            return { forwards: p.forwards.filter((_f, i) => !remove.has(i)).map(forwardToSetting) }
        }
    }
    return {}
}

async function editHost (ctx: CommandContext, arg: unknown): Promise<void> {
    const picked = resolveHost(ctx, arg) ?? await pickHost(ctx, 'SSH: 호스트 편집', { allowQuick: false, filter: h => h.source === 'settings' })
    if (picked) {
        await editHostProfile(ctx, picked)
    }
}

async function editHostProfile (ctx: CommandContext, start: HostProfile): Promise<void> {
    let profile: HostProfile | undefined = start
    if (profile.source !== 'settings') {
        throw new Error('~/.ssh/config 호스트는 편집할 수 없습니다. "내 호스트로 복사" 후 편집하세요')
    }
    while (profile) {
        const p: HostProfile = profile
        const fields: Field[] = [
            { key: 'name', label: '이름', description: p.name },
            { key: 'group', label: '그룹', description: show(p.group) },
            { key: 'host', label: '주소', description: p.host },
            { key: 'port', label: '포트', description: String(p.port) },
            { key: 'user', label: '사용자', description: show(p.user) },
            { key: 'auth', label: '인증 방식', description: AUTH_LABELS[p.auth].label.replace(/\$\([^)]+\)\s*/, '') },
            { key: 'privateKeys', label: '개인 키', description: show(p.privateKeys) },
            { key: 'remotePath', label: '원격 시작 경로', description: show(p.remotePath) },
            { key: 'jumpHost', label: '점프 호스트', description: show(p.jumpHosts) },
            { key: 'proxyCommand', label: 'ProxyCommand', description: show(p.proxyCommand) },
            { key: 'proxy', label: '프록시', description: p.proxy ? `${p.proxy.type} ${p.proxy.host}:${p.proxy.port}` : '(없음)' },
            { key: 'forwards', label: '포트 포워딩', description: p.forwards.length ? `${p.forwards.length}개` : '(없음)' },
            { key: 'agentForward', label: '에이전트 포워딩', description: p.agentForward ? '켜짐' : '꺼짐' },
            { key: 'onSessionEnd', label: '연결이 끝났을 때', description: p.onSessionEnd },
            { key: 'backspace', label: 'Backspace 키', description: p.backspace },
            { key: 'dynamicTitle', label: '터미널 제목 자동 변경', description: p.dynamicTitle ? '켜짐' : '꺼짐' },
            { key: 'json', label: '$(json) settings.json에서 편집…', description: '아이콘, 색, 로그인 스크립트 등' },
        ]
        const pick = await vscode.window.showQuickPick(fields, { title: `SSH: ${p.name} 편집`, placeHolder: '바꿀 항목 (Esc: 끝내기)' })
        if (!pick) {
            return
        }
        if (pick.key === 'json') {
            await vscode.commands.executeCommand('dari.editHostJson', { profileId: p.id })
            return
        }
        const patch = await editField(ctx, p, pick.key)
        if (patch && Object.keys(patch).length) {
            await ctx.store.updateHost(p.id, patch)
            profile = ctx.store.get(p.id)
        }
    }
}

/** DATA-24: copy a ~/.ssh/config host into my hosts so it can be edited. */
async function copyToMyHosts (ctx: CommandContext, arg: unknown): Promise<void> {
    const p = resolveHost(ctx, arg) ?? await pickHost(ctx, 'SSH: 내 호스트로 복사', { allowQuick: false, filter: h => h.source === 'sshConfig' })
    if (!p) {
        return
    }
    const fields: Record<string, unknown> = { name: p.name, host: p.host }
    if (p.port !== 22) {
        fields.port = p.port
    }
    if (p.user) {
        fields.user = p.user
    }
    if (p.privateKeys.length) {
        fields.privateKeys = p.privateKeys
    }
    if (p.jumpHosts.length) {
        fields.jumpHost = p.jumpHosts.join(',')
    }
    if (p.proxyCommand) {
        fields.proxyCommand = p.proxyCommand
    }
    if (p.forwards.length) {
        fields.forwards = p.forwards.map(forwardToSetting)
    }
    const id = await ctx.store.addHost(fields)
    void vscode.window.showInformationMessage(`SSH: '${p.name}' 를 내 호스트로 복사했습니다.`)
    const added = ctx.store.get(id)
    if (added) {
        await editHostProfile(ctx, added)
    }
}

export function registerEditHostCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('editHost', '호스트 편집', arg => editHost(ctx, arg)),
        reg('copyToMyHosts', '내 호스트로 복사', arg => copyToMyHosts(ctx, arg)),
    ]
}
