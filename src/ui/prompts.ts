/**
 * VS Code implementation of ConnectionUi (UI-22…30).
 * Replaces Tabby's PromptModal, HostKeyPromptModal and KeyboardInteractiveAuthPanel.
 */
import * as vscode from 'vscode'
import { SerialQueue } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { ConnectionUi, HostKeyDecision, HostKeyQuestion, KeyboardInteractivePrompt, PasswordRetry, SaveOffer, SecretAnswer } from '../ssh/connection'

const DECLINED_PREFIX = 'dari.declinedSave:'
const APPROVED_PROXY_KEY = 'dari.approvedProxyCommands'

function hostLabel (p: HostProfile): string {
    return `${p.name} (${describeProfile(p)})`
}

/**
 * Password input with a "save" toggle. QuickInput buttons can only show an icon (no text label),
 * so the line under the input reads like a checkbox — "☐ 비밀번호 저장" / "☑ 비밀번호 저장" —
 * and the ○/✔ button in the title bar flips it.
 */
function askSecret (opts: { title: string, placeholder: string, saveLabel: string, rememberDefault: boolean, password: boolean }): Promise<SecretAnswer | undefined> {
    return new Promise(resolve => {
        const box = vscode.window.createInputBox()
        let remember = opts.rememberDefault
        let done = false
        const render = () => {
            box.buttons = [{
                iconPath: new vscode.ThemeIcon(remember ? 'pass-filled' : 'circle-large-outline'),
                tooltip: `${opts.saveLabel} ${remember ? '끄기' : '켜기'}`,
            }]
            box.prompt = remember
                ? `☑ ${opts.saveLabel} — 로그인에 성공하면 OS 키체인에 저장합니다 (오른쪽 위 ✔ 버튼으로 끄기)`
                : `☐ ${opts.saveLabel} — 오른쪽 위 ○ 버튼을 누르면 켜집니다`
        }
        box.title = opts.title
        box.placeholder = opts.placeholder
        box.password = opts.password
        box.ignoreFocusOut = true
        render()
        box.onDidTriggerButton(() => {
            remember = !remember
            render()
        })
        box.onDidAccept(() => {
            done = true
            resolve({ value: box.value, remember })
            box.hide()
        })
        box.onDidHide(() => {
            if (!done) {
                resolve(undefined)
            }
            box.dispose()
        })
        box.show()
    })
}

export class VscodeConnectionUi implements ConnectionUi {
    // One prompt at a time across all connections (UI-28)
    private readonly queue = new SerialQueue()

    constructor (
        private readonly openKnownHosts: (path: string) => void,
        /** Remembers "저장 안 함" answers (globalState) */
        private readonly state: vscode.Memento,
    ) { }

    askUsername (profile: HostProfile): Promise<string | undefined> {
        return this.queue.run(async () => {
            const v = await vscode.window.showInputBox({
                title: `SSH: ${hostLabel(profile)}`,
                prompt: '사용자 이름',
                ignoreFocusOut: true,
                validateInput: s => (s.trim() ? undefined : '사용자 이름을 입력하세요'),
            })
            return v?.trim() || undefined
        })
    }

    askPassword (profile: HostProfile, user: string, retry: PasswordRetry): Promise<SecretAnswer | undefined> {
        const target = describeProfile({ ...profile, user })
        const title = retry === 'wrong'
            ? `SSH: ${target} — 비밀번호가 틀렸습니다. 다시 입력하세요`
            : retry === 'saved-failed'
                ? `SSH: ${target} — 저장된 비밀번호가 맞지 않습니다`
                : `SSH: ${target} 비밀번호`
        return this.queue.run(() => askSecret({
            title,
            placeholder: '비밀번호 입력 후 Enter',
            saveLabel: '비밀번호 저장',
            rememberDefault: false,
            password: true,
        }))
    }

    askPassphrase (profile: HostProfile, keyPath: string, retry: boolean): Promise<SecretAnswer | undefined> {
        return this.queue.run(() => askSecret({
            title: retry ? `SSH: ${profile.name} — 키 암호가 틀렸습니다. 다시 입력하세요` : `SSH: ${profile.name} — 개인 키 암호`,
            placeholder: `${keyPath} 의 암호 입력 후 Enter`,
            saveLabel: '키 암호 저장',
            rememberDefault: false,
            password: true,
        }))
    }

    /** Asked after login for secrets typed without the save toggle. "저장 안 함" is remembered per host/key. */
    async offerToSave (_profile: HostProfile, offer: SaveOffer): Promise<boolean> {
        const declinedKey = DECLINED_PREFIX + offer.secretKey
        if (this.state.get<boolean>(declinedKey)) {
            return false
        }
        const save = '저장'
        const no = '저장 안 함'
        const message = offer.kind === 'password'
            ? `SSH: ${offer.label} 비밀번호를 저장할까요? 다음부터 묻지 않고 접속합니다.`
            : `SSH: 개인 키 암호를 저장할까요? (${offer.label})`
        const pick = await vscode.window.showInformationMessage(message, save, no)
        if (pick === no) {
            await this.state.update(declinedKey, true)
        }
        if (pick === save) {
            await this.state.update(declinedKey, undefined)
        }
        return pick === save
    }

    /** SEC-08: a ProxyCommand runs a program on this PC — confirm each distinct command once. */
    confirmProxyCommand (profile: HostProfile, command: string): Promise<boolean> {
        const approved = this.state.get<string[]>(APPROVED_PROXY_KEY, [])
        if (approved.includes(command)) {
            return Promise.resolve(true)
        }
        return this.queue.run(async () => {
            const run = '실행'
            const pick = await vscode.window.showWarningMessage(
                `SSH: ${profile.name} 에 연결하려면 이 PC에서 다음 명령을 실행합니다 (ProxyCommand)`,
                { modal: true, detail: `${command}\n\n내가 설정한 명령이 맞는지 확인하세요. 한 번 허용하면 같은 명령은 다시 묻지 않습니다.` },
                run,
            )
            if (pick !== run) {
                return false
            }
            await this.state.update(APPROVED_PROXY_KEY, [...approved, command])
            return true
        })
    }

    showError (message: string): void {
        void vscode.window.showErrorMessage(message)
    }

    /** Lets "SSH: 비밀번호 저장" undo an earlier "저장 안 함". */
    async clearDeclined (secretKey: string): Promise<void> {
        await this.state.update(DECLINED_PREFIX + secretKey, undefined)
    }

    askKeyboardInteractive (profile: HostProfile, name: string, instructions: string, prompts: KeyboardInteractivePrompt[]): Promise<string[] | undefined> {
        return this.queue.run(async () => {
            const answers: string[] = []
            for (let i = 0; i < prompts.length; i++) {
                const p = prompts[i]
                const v = await vscode.window.showInputBox({
                    title: `SSH: ${hostLabel(profile)}${name ? ' — ' + name : ''}${prompts.length > 1 ? ` (${i + 1}/${prompts.length})` : ''}`,
                    prompt: [instructions, p.prompt].filter(Boolean).join(' — '),
                    password: !p.echo,
                    ignoreFocusOut: true,
                })
                if (v === undefined) {
                    return undefined
                }
                answers.push(v)
            }
            return answers
        })
    }

    confirmHostKey (profile: HostProfile, q: HostKeyQuestion): Promise<HostKeyDecision> {
        return this.queue.run(async () => {
            const where = `${profile.host}${profile.port !== 22 ? ':' + profile.port : ''}`
            if (q.status === 'unknown') {
                const trust = '신뢰하고 저장'
                const once = '이번만 연결'
                const pick = await vscode.window.showWarningMessage(
                    `처음 접속하는 서버입니다: ${profile.name} (${where})`,
                    {
                        modal: true,
                        detail: `${q.keyType}\n${q.fingerprint}\n\n이 지문이 서버 관리자가 알려준 값과 같은지 확인한 뒤 연결하세요.\n"신뢰하고 저장"을 누르면 ${q.knownHostsPath}에 저장됩니다.`,
                    },
                    trust,
                    once,
                )
                return pick === trust ? 'trust' : pick === once ? 'once' : 'reject'
            }
            const open = 'known_hosts 열기'
            const title = q.status === 'changed'
                ? `경고: ${profile.name} (${where})의 호스트 키가 바뀌었습니다`
                : `경고: ${profile.name} (${where})의 호스트 키가 폐기(revoked)되었습니다`
            const detail = q.status === 'changed'
                ? `누군가 연결을 가로채고 있을 수 있습니다(중간자 공격). 연결을 거부했습니다.\n\n새 키: ${q.keyType} ${q.fingerprint}\n\n서버 재설치 등으로 키가 바뀐 것이 확실하면, 터미널에서 아래 명령으로 이전 키를 지운 뒤 다시 연결하세요:\nssh-keygen -R ${q.status === 'changed' && profile.port !== 22 ? `"[${profile.host}]:${profile.port}"` : profile.host}`
                : `known_hosts에서 폐기된 키로 표시된 키입니다. 연결을 거부했습니다.\n\n${q.keyType} ${q.fingerprint}`
            const pick = await vscode.window.showErrorMessage(title, { modal: true, detail }, open)
            if (pick === open) {
                this.openKnownHosts(q.knownHostsPath)
            }
            return 'reject'
        })
    }
}
