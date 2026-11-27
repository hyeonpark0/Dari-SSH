/**
 * AI-02: the host allowlist and approvals in VS Code. Hosts come from the host list and the
 * `dari.agent.hosts` setting (user settings only: a workspace cannot open hosts to agents);
 * writes and commands ask in a modal dialog. The rules are in src/agent/policy.ts.
 *
 * Commands: "Choose Hosts for Agents…" (`dari.agentHosts`), "Forget Agent Approvals"
 * (`dari.agentForgetApprovals`).
 */
import * as vscode from 'vscode'
import { AgentAccess, AgentDecision, AgentHost, AgentHostMode, AgentPolicy, AgentRequest } from '../agent/contract'
import { AGENT_HOST_MODES, AgentAnswer, AgentApprovals, displayText, parseAgentHosts, withHostMode } from '../agent/policy'
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { registrar } from './commands'
import { CommandContext, resolveHost } from './common'

const SETTING = 'agent.hosts'
/** Longer details are cut in the dialog; "Show Full Detail" opens all of it in an editor */
const DIALOG_DETAIL_LIMIT = 6000

export interface AgentPolicyService extends AgentPolicy, vscode.Disposable {
    /** Drops the "for this session" answers; returns how many there were */
    forgetApprovals (): number
}

/** E2E only (ExtensionMode.Test): answers the approval dialogs instead of showing them */
export interface AgentPolicyTestHooks {
    /**
     * The next dialogs get these answers, in order, without showing; once they are used up the
     * dialogs are answered "deny" (an E2E run never waits on a dialog)
     */
    answerNext (...answers: AgentAnswer[]): void
    /** The questions asked so far, oldest first */
    asked (): { request: AgentRequest, dangerous: string | undefined }[]
}

const testHooks = new WeakMap<AgentPolicyService, AgentPolicyTestHooks>()

/** The test hooks of `policy`; undefined outside test mode */
export function agentPolicyTestHooks (policy: AgentPolicyService): AgentPolicyTestHooks | undefined {
    return testHooks.get(policy)
}

/** The modes in user settings (`dari.agent.hosts`); workspace values are ignored */
function readModes (): { setting: unknown, modes: Map<string, AgentHostMode>, problems: string[] } {
    const setting = vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<unknown>(SETTING)?.globalValue
    return { setting, ...parseAgentHosts(setting) }
}

async function writeMode (hostId: string, mode: AgentHostMode | undefined): Promise<void> {
    const next = withHostMode(readModes().setting, hostId, mode)
    await vscode.workspace.getConfiguration(CONFIG_SECTION).update(SETTING, next, vscode.ConfigurationTarget.Global)
}

function defaultPort (profile: HostProfile): number {
    return profile.protocol === 'ftps-implicit' ? 990 : profile.protocol === 'ftp' || profile.protocol === 'ftps' ? 21 : 22
}

/** host[:port], with brackets around an IPv6 address when a port follows */
function addressOf (profile: HostProfile): string {
    if (profile.port === defaultPort(profile)) {
        return profile.host
    }
    return `${profile.host.includes(':') ? `[${profile.host}]` : profile.host}:${profile.port}`
}

function modeLabel (mode: AgentHostMode | undefined): string {
    switch (mode) {
        case 'readOnly': return t('Read only')
        case 'ask': return t('Ask')
        case 'allow': return t('Allow')
        default: return t('Not allowed')
    }
}

function modeDetail (mode: AgentHostMode | undefined): string {
    switch (mode) {
        case 'readOnly': return t('Agents can read files and status; no commands, no file changes')
        case 'ask': return t('Agents can read; every command or file change asks you first')
        case 'allow': return t('Agents run commands and change files without asking; dangerous ones still ask')
        default: return t('Agents do not see this host')
    }
}

/**
 * The policy agents go through (AI-02). Call once per activation: it registers
 * `dari.agentHosts` and `dari.agentForgetApprovals`, which dispose with it.
 */
export function createAgentPolicy (ctx: CommandContext): AgentPolicyService {
    const disposables: vscode.Disposable[] = []
    let testAnswers: AgentAnswer[] | undefined
    const asked: { request: AgentRequest, dangerous: string | undefined }[] = []

    const hosts = (): AgentHost[] => {
        const { modes } = readModes()
        const out: AgentHost[] = []
        for (const profile of ctx.store.all()) {
            const mode = modes.get(profile.id)
            if (!mode) {
                continue
            }
            out.push({
                id: profile.id,
                name: profile.name,
                ...(profile.group ? { group: profile.group } : {}),
                address: addressOf(profile),
                ...(profile.user ? { user: profile.user } : {}),
                connected: ctx.manager.isConnected(profile.id),
                mode,
            })
        }
        return out
    }

    const ask = async (request: AgentRequest, dangerous: string | undefined): Promise<AgentAnswer> => {
        if (ctx.testMode) {
            asked.push({ request, dangerous })
            if (testAnswers) {
                return testAnswers.shift() ?? 'deny'
            }
        }
        return askInDialog(ctx, request, dangerous)
    }

    const approvals = new AgentApprovals({ hosts, ask })

    // Bad entries go to the log once per change; a mode that changed drops that host's session answers
    let lastModes = new Map<string, AgentHostMode>()
    const checkSetting = (): void => {
        const { modes, problems } = readModes()
        for (const problem of problems) {
            ctx.logger.warn(`[agents] ${problem}`)
        }
        for (const id of new Set([...lastModes.keys(), ...modes.keys()])) {
            if (lastModes.get(id) !== modes.get(id)) {
                approvals.forget(id)
            }
        }
        lastModes = modes
    }
    checkSetting()
    disposables.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration(`${CONFIG_SECTION}.${SETTING}`)) {
            checkSetting()
        }
    }))

    const service: AgentPolicyService = {
        hosts: () => approvals.hosts(),
        authorize: (request: AgentRequest, signal?: AbortSignal): Promise<AgentDecision> => approvals.authorize(request, signal),
        forgetApprovals: () => approvals.forget(),
        dispose: () => {
            approvals.forget()
            for (const d of disposables.splice(0)) {
                d.dispose()
            }
        },
    }

    const reg = registrar(ctx)
    disposables.push(
        reg('agentHosts', t('Choose hosts for agents'), arg => chooseHosts(ctx, arg)),
        reg('agentForgetApprovals', t('Forget agent approvals'), () => {
            const count = approvals.forget()
            void vscode.window.showInformationMessage(t('Agent approvals for this session were forgotten ({0}).', count))
            return count
        }),
    )

    if (ctx.testMode) {
        testHooks.set(service, {
            answerNext: (...answers) => {
                testAnswers = [...(testAnswers ?? []), ...answers]
            },
            asked: () => [...asked],
        })
    }
    return service
}

function accessTitle (access: AgentAccess, client: string, host: string): string {
    return access === 'exec'
        ? t('{0} wants to run a command on {1}', client, host)
        : access === 'read'
            ? t('{0} wants to read a file that may hold keys or passwords on {1}', client, host)
            : t('{0} wants to change a file on {1}', client, host)
}

/** The approval dialog: modal, the full command or diff in its detail, a warning when dangerous */
async function askInDialog (ctx: CommandContext, request: AgentRequest, dangerous: string | undefined): Promise<AgentAnswer> {
    const hostName = displayText(ctx.store.get(request.hostId)?.name ?? request.hostId, true, 80)
    const client = displayText(request.client, true, 60) || t('An agent')
    const summary = displayText(request.summary, true, 300)
    const full = request.detail ? displayText(request.detail, false) : ''
    const cut = full.length > DIALOG_DETAIL_LIMIT

    const lines: string[] = []
    if (dangerous) {
        lines.push(t('Warning: this looks dangerous ({0}). Read it carefully before you allow it.', dangerous), '')
    }
    lines.push(summary, t('Tool: {0}', displayText(request.tool, true, 60)))
    if (request.access === 'read') {
        lines.push('', t('What it reads goes to the agent and to the AI service it uses.'))
    }
    if (full) {
        lines.push('', cut ? full.slice(0, DIALOG_DETAIL_LIMIT) : full)
        if (cut) {
            lines.push(t('… {0} more characters. "Show Full Detail" opens all of it.', full.length - DIALOG_DETAIL_LIMIT))
        }
    }
    const once: vscode.MessageItem = { title: t('Allow Once') }
    const session: vscode.MessageItem = { title: t('Allow for This Session') }
    const showAll: vscode.MessageItem = { title: t('Show Full Detail') }
    const deny: vscode.MessageItem = { title: t('Deny'), isCloseAffordance: true }
    // A dangerous request asks every time: no "for this session"
    const items = [once, ...(dangerous ? [] : [session]), ...(cut ? [showAll] : []), deny]
    const title = accessTitle(request.access, client, hostName)
    const options: vscode.MessageOptions = { modal: true, detail: lines.join('\n') }
    const choice = dangerous
        ? await vscode.window.showWarningMessage(title, options, ...items)
        : await vscode.window.showInformationMessage(title, options, ...items)
    if (choice === showAll) {
        // A modal dialog would cover the editor: the answer comes from a notification instead
        const doc = await vscode.workspace.openTextDocument({ content: full, language: request.access === 'write' ? 'diff' : 'shellscript' })
        await vscode.window.showTextDocument(doc, { preview: true })
        const later = await vscode.window.showWarningMessage(title, ...items.filter(i => i !== showAll))
        return later === once ? 'once' : later === session ? 'session' : 'deny'
    }
    return choice === once ? 'once' : choice === session ? 'session' : 'deny'
}

/** `{ modes: { hostId: mode | null } }`: sets modes without UI, test mode only */
function modesArg (arg: unknown): Record<string, unknown> | undefined {
    if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
        return undefined
    }
    const modes = (arg as { modes?: unknown }).modes
    return modes && typeof modes === 'object' && !Array.isArray(modes) ? modes as Record<string, unknown> : undefined
}

interface HostItem extends vscode.QuickPickItem {
    profile: HostProfile
}

interface ModeItem extends vscode.QuickPickItem {
    mode: AgentHostMode | undefined
}

/** "Choose Hosts for Agents…": a host, then its mode; repeats until closed */
async function chooseHosts (ctx: CommandContext, arg: unknown): Promise<Record<string, unknown> | undefined> {
    const scripted = modesArg(arg)
    if (scripted && ctx.testMode) {
        for (const [id, mode] of Object.entries(scripted)) {
            await writeMode(id, (AGENT_HOST_MODES as readonly unknown[]).includes(mode) ? mode as AgentHostMode : undefined)
        }
        return { ...readModes().setting as Record<string, unknown> | undefined }
    }
    let preselected = scripted ? undefined : resolveHost(ctx, arg)
    for (;;) {
        const profile = preselected ?? await pickHost(ctx)
        preselected = undefined
        if (!profile) {
            return undefined
        }
        const current = readModes().modes.get(profile.id)
        const modes: (AgentHostMode | undefined)[] = [undefined, ...AGENT_HOST_MODES]
        const picked = await vscode.window.showQuickPick<ModeItem>(modes.map(mode => ({
            mode,
            label: `${mode === current ? '$(check) ' : ''}${modeLabel(mode)}`,
            detail: modeDetail(mode),
        })), {
            title: t('What may agents do on {0}?', profile.name),
            placeHolder: t('Now: {0}', modeLabel(current)),
        })
        if (!picked || picked.mode === current) {
            continue
        }
        if (picked.mode === 'allow') {
            const yes = t('Allow')
            const confirmed = await vscode.window.showWarningMessage(
                t('Let agents run commands and change files on {0} without asking?', profile.name),
                { modal: true, detail: t('Dangerous commands and changes to system files still ask. "Ask" asks before every command or change.') },
                yes)
            if (confirmed !== yes) {
                continue
            }
        }
        await writeMode(profile.id, picked.mode)
    }
}

async function pickHost (ctx: CommandContext): Promise<HostProfile | undefined> {
    const { modes } = readModes()
    const items: HostItem[] = ctx.store.all().map(profile => ({
        profile,
        label: profile.name,
        description: modeLabel(modes.get(profile.id)),
        detail: [profile.user ? `${profile.user}@${addressOf(profile)}` : addressOf(profile), profile.group].filter(Boolean).join(' · '),
    }))
    if (!items.length) {
        void vscode.window.showInformationMessage(t('There are no hosts yet. Add a host first.'))
        return undefined
    }
    const picked = await vscode.window.showQuickPick(items, {
        title: t('Choose Hosts for Agents'),
        placeHolder: t('Pick a host to choose what agents may do on it'),
        matchOnDescription: true,
        matchOnDetail: true,
    })
    return picked?.profile
}
