/**
 * AI-01: "Connect an Agent…" starts the local MCP server (src/agent/mcpServer.ts) and hands out a
 * ready-to-paste config for Claude Code and Codex; Copilot gets it through VS Code's MCP provider
 * API when there is one. Off by default (on with VS Code if `dari.agent.autoStart`). The access
 * token is kept in the OS keychain and the port is remembered, so agent setups keep working after a
 * restart; **New Access Token…** replaces it. The token only ever goes to the keychain, the
 * clipboard (and to VS Code for Copilot), never to a log.
 * AI-10: a status bar item shows whether the server is on and turns it on or off.
 */
import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { redactSecrets } from '../core/redact'
import { CONFIG_SECTION } from '../config/profileStore'
import { AgentActivity, AgentAuditEntry, AgentPolicy, AgentTool } from '../agent/contract'
import { AgentActivityView, registerAgentActivity } from './agentActivity'
import { AGENT_PATH, AgentServer, startAgentServer } from '../agent/mcpServer'
import { isOurServer } from '../agent/peer'
import { AGENT_TOKEN_MIN_LENGTH, agentPortPlan, claudeCodeCommand, codexConfig, portUnavailable } from '../agent/setup'
import { mustConfirm } from '../core/unattended'
import { CommandContext } from './common'
import type { Register } from './commands'

export interface AgentDeps {
    /** Tools agents may call (AI-03, AI-04) */
    tools: () => AgentTool[]
    /** Allowlist and approvals (AI-02) */
    policy: () => AgentPolicy
    /** Folder of agent-audit.log (context.globalStorageUri) */
    storageUri: vscode.Uri
    /** Remembers the port of the last start (context.globalState) */
    state: vscode.Memento
    /** Told to clients as the server version */
    version?: string
}

/** What `dari.agentConnect` returns with `{ reveal: true }`, in test mode only */
export interface AgentConnectInfo {
    url: string
    token: string
    /** The server is another window's (this window did not start one) */
    elsewhere?: boolean
}

const PROVIDER_ID = 'dari.agentServer'
const AUDIT_FILE = 'agent-audit.log'
/** Keychain entry of the access token */
const TOKEN_KEY = 'dari:agent:token'
/** globalState entry of the last port (when `dari.agent.port` is 0) */
const PORT_KEY = 'dari.agent.lastPort'
/** The audit file is moved to agent-audit.log.1 beyond this size */
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

/** The running server, for deactivate() */
let running: AgentRuntime | undefined

/** Stops the agent server (extension deactivate) */
export async function stopAgentServer (): Promise<void> {
    await running?.stop()
}

/** Minimal shape of VS Code's MCP provider API (1.101+); `@types/vscode` here is older */
interface McpHttpServerDefinitionCtor {
    new (label: string, uri: vscode.Uri, headers?: Record<string, string>, version?: string): unknown
}
interface McpProviderApi {
    registerMcpServerDefinitionProvider? (id: string, provider: {
        onDidChangeMcpServerDefinitions?: vscode.Event<void>
        provideMcpServerDefinitions (token: vscode.CancellationToken): unknown[]
    }): vscode.Disposable
}

/** Another VS Code window serves agents on the remembered port, with the same token */
export class RunningElsewhere extends Error {
    constructor (readonly url: string) {
        super(t('The agent server is already on in another VS Code window ({0}). Agents use that one; turn it off there.', url))
    }
}

/** How often a window checks that the other window's server is still on */
const ELSEWHERE_CHECK_MS = 30_000

class AgentRuntime {
    server: AgentServer | undefined
    token: string | undefined
    /** The URL of the agent server of another window (same token), when that one serves agents */
    elsewhere: string | undefined
    private elsewhereTimer?: ReturnType<typeof setInterval>
    private starting: Promise<AgentServer> | undefined
    private readonly changed = new vscode.EventEmitter<void>()
    /** AI-09: each agent call as it happens, for the screen */
    activity?: (event: AgentActivity) => void
    readonly onDidChange = this.changed.event
    private auditQueue: Promise<void> = Promise.resolve()

    constructor (private readonly ctx: CommandContext, private readonly deps: AgentDeps) {}

    /** The saved access token, made (and saved) the first time */
    private async accessToken (): Promise<string> {
        const saved = await this.ctx.secrets.get(TOKEN_KEY)
        if (saved && saved.length >= AGENT_TOKEN_MIN_LENGTH) {
            return saved
        }
        const token = randomBytes(32).toString('base64url')
        await this.ctx.secrets.set(TOKEN_KEY, token)
        return token
    }

    /** Where agents reach Dari SSH now: this window's server, or another window's */
    get endpoint (): { url: string, token: string } | undefined {
        const url = this.server?.url ?? this.elsewhere
        return url && this.token ? { url, token: this.token } : undefined
    }

    private markElsewhere (port: number, token: string): string {
        const url = `http://127.0.0.1:${port}${AGENT_PATH}`
        this.elsewhere = url
        this.token = token
        clearInterval(this.elsewhereTimer)
        // When the other window turns its server off (or closes), this window shows "off" again
        this.elsewhereTimer = setInterval(() => {
            void isOurServer(port, token).then(on => {
                if (!on && this.elsewhere === url) {
                    this.clearElsewhere()
                }
            })
        }, ELSEWHERE_CHECK_MS)
        this.ctx.logger.info(`Agent server already on in another window: ${url}`)
        this.changed.fire()
        return url
    }

    private clearElsewhere (): void {
        clearInterval(this.elsewhereTimer)
        this.elsewhereTimer = undefined
        if (this.elsewhere !== undefined) {
            this.elsewhere = undefined
            if (!this.server) {
                this.token = undefined
            }
            this.changed.fire()
        }
    }

    /** Replaces the saved token; a running server restarts with it (old setups stop working) */
    async renewToken (): Promise<void> {
        if (this.elsewhere) {
            throw new RunningElsewhere(this.elsewhere)
        }
        await this.ctx.secrets.set(TOKEN_KEY, randomBytes(32).toString('base64url'))
        if (await this.stop()) {
            await this.start()
        }
    }

    /** Starts the server unless it runs, with the saved token and, if free, the last port */
    async start (): Promise<AgentServer> {
        if (this.server) {
            return this.server
        }
        this.starting ??= (async () => {
            let token = await this.accessToken()
            const configured = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>('agent.port', 0)
            const plan = agentPortPlan(configured, this.deps.state.get<number>(PORT_KEY))
            this.clearElsewhere()
            const deps = this.deps
            const listen = (port: number) => startAgentServer({
                tools: () => deps.tools(),
                // Read on every call, so a policy wired in later is used at once
                policy: {
                    hosts: () => deps.policy().hosts(),
                    authorize: (request, signal) => deps.policy().authorize(request, signal),
                },
                audit: { record: entry => this.record(entry) },
                activity: event => this.activity?.(event),
                token,
                port,
                version: deps.version,
            })
            let server: AgentServer
            try {
                server = await listen(plan.port)
            } catch (e) {
                const code = (e as NodeJS.ErrnoException).code
                // Another window of Dari SSH serves agents there with the same token: agents already
                // reach it, so this window neither starts a second server nor makes a new token
                if (code === 'EADDRINUSE' && plan.port > 0 && await isOurServer(plan.port, token)) {
                    throw new RunningElsewhere(this.markElsewhere(plan.port, token))
                }
                if (!plan.fallback || !portUnavailable(code)) {
                    throw e
                }
                // Agents set up earlier still send the token to the old port, which another program
                // may hold (now or once Windows frees it): that token is spent, so the new port gets a new one
                token = randomBytes(32).toString('base64url')
                await this.ctx.secrets.set(TOKEN_KEY, token)
                server = await listen(0)
                this.ctx.logger.warn(`Agent server port ${plan.port} can't be used (${code}); listening on ${server.port} with a new access token`)
                if (!this.ctx.testMode) {
                    void vscode.window.showWarningMessage(
                        t('Port {0} can no longer be used (another program has it, or Windows reserved it), so the agent server now listens on {1} with a new access token. Copy the agent setup again.', plan.port, server.port),
                        t('Copy Setup…'),
                    ).then(pick => pick && vscode.commands.executeCommand('dari.agentConnect'))
                }
            }
            if (!(configured > 0)) {
                await this.deps.state.update(PORT_KEY, server.port)
            }
            this.server = server
            this.token = token
            this.ctx.logger.info(`Agent server listening on ${server.url}`)
            this.changed.fire()
            return server
        })()
        try {
            return await this.starting
        } finally {
            this.starting = undefined
        }
    }

    async stop (): Promise<boolean> {
        const server = this.server
        if (!server) {
            return false
        }
        this.server = undefined
        this.token = undefined
        this.changed.fire()
        await server.close()
        this.ctx.logger.info('Agent server stopped')
        return true
    }

    /** Output channel line and one JSON line in agent-audit.log; no output data, no secrets */
    private record (entry: AgentAuditEntry): void {
        const safe: AgentAuditEntry = {
            ...entry,
            summary: redactSecrets(entry.summary),
            ...(entry.note === undefined ? {} : { note: redactSecrets(entry.note) }),
        }
        const where = safe.hostId ? ` on ${safe.hostId}` : ''
        const note = safe.note ? ` (${safe.note})` : ''
        const line = `Agent ${safe.client}: ${safe.tool}${where} → ${safe.outcome}: ${safe.summary}${note}`
        if (safe.outcome === 'ok') {
            this.ctx.logger.info(line)
        } else {
            this.ctx.logger.warn(line)
        }
        const dir = this.deps.storageUri.fsPath
        const file = vscode.Uri.joinPath(this.deps.storageUri, AUDIT_FILE).fsPath
        this.auditQueue = this.auditQueue.then(async () => {
            await fs.promises.mkdir(dir, { recursive: true })
            const size = await fs.promises.stat(file).then(s => s.size, () => 0)
            if (size > AUDIT_MAX_BYTES) {
                await fs.promises.rename(file, `${file}.1`)
            }
            // User-only where the OS has such permissions (not on Windows)
            await fs.promises.appendFile(file, `${JSON.stringify(safe)}\n`, { mode: 0o600 })
        }).catch(e => {
            this.ctx.logger.warn(`Could not write the agent audit log: ${e instanceof Error ? e.message : String(e)}`)
        })
    }

    dispose (): void {
        clearInterval(this.elsewhereTimer)
        this.changed.dispose()
    }
}

export function registerAgent (ctx: CommandContext, reg: Register, deps: AgentDeps): vscode.Disposable[] {
    const runtime = new AgentRuntime(ctx, deps)
    // AI-09: agent activity on screen (the user's SSH terminal and the activity terminal)
    const activityView = new AgentActivityView(ctx)
    runtime.activity = event => activityView.handle(event)
    running = runtime
    // Stop first, then drop the event emitter
    const disposables: vscode.Disposable[] = [{ dispose: () => void runtime.stop() }, runtime, activityView, ...registerAgentActivity(ctx, reg, activityView)]

    // Copilot: VS Code lists the server itself while it runs (feature-detected, VS Code 1.101+)
    const api = vscode as unknown as { lm?: McpProviderApi, McpHttpServerDefinition?: McpHttpServerDefinitionCtor }
    const Definition = api.McpHttpServerDefinition
    let copilot = false
    if (typeof api.lm?.registerMcpServerDefinitionProvider === 'function' && typeof Definition === 'function') {
        try {
            disposables.push(api.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
                onDidChangeMcpServerDefinitions: runtime.onDidChange,
                provideMcpServerDefinitions: () => runtime.server && runtime.token
                    ? [new Definition('Dari SSH', vscode.Uri.parse(runtime.server.url), { Authorization: `Bearer ${runtime.token}` }, deps.version)]
                    : [],
            }))
            copilot = true
        } catch (e) {
            ctx.logger.warn(`Could not offer the agent server to Copilot: ${e instanceof Error ? e.message : String(e)}`)
        }
    }

    // AI-10: always there (unless dari.statusBar.agent is off), on or off; click for the menu
    const item = vscode.window.createStatusBarItem('dari.agentServer', vscode.StatusBarAlignment.Left, 48)
    item.name = t('Dari SSH agent server')
    item.command = 'dari.agentMenu'
    let shown = false
    const update = () => {
        if (runtime.server) {
            item.text = `$(hubot) ${t('Agents: On')}`
            item.tooltip = t('Agents can use Dari SSH through {0}. Click to turn it off or copy the agent setup.', runtime.server.url)
            item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground')
        } else if (runtime.elsewhere) {
            item.text = `$(hubot) ${t('Agents: Other Window')}`
            item.tooltip = t('The agent server is on in another VS Code window ({0}): its approvals and activity show there, and it is turned off there. Click to copy the agent setup.', runtime.elsewhere)
            item.backgroundColor = undefined
        } else {
            item.text = `$(circle-slash) ${t('Agents: Off')}`
            item.tooltip = t('The agent server is off: agents cannot reach Dari SSH. Click to turn it on.')
            item.backgroundColor = undefined
        }
        shown = vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('statusBar.agent', true)
        if (shown) {
            item.show()
        } else {
            item.hide()
        }
    }
    update()
    disposables.push(
        item,
        runtime.onDidChange(update),
        vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration(`${CONFIG_SECTION}.statusBar.agent`) && update()),
    )

    const copy = async (text: string, client: string) => {
        await vscode.env.clipboard.writeText(text)
        void vscode.window.showInformationMessage(t('Copied the {0} setup with its access token. It keeps working when the agent server is turned off and on again, until you make a new access token.', client))
    }

    type Pick = vscode.QuickPickItem & { run: () => Promise<unknown> }
    /** Copy items for each agent, for a running server (Copilot only for this window's own server) */
    const setupPicks = (url: string, token: string, own: boolean): Pick[] => [
        {
            label: '$(terminal) Claude Code',
            detail: t('Copies a "claude mcp add" command to run in a terminal'),
            run: () => copy(claudeCodeCommand(url, token), 'Claude Code'),
        },
        {
            label: '$(file-code) Codex',
            detail: t('Copies a section for ~/.codex/config.toml'),
            run: () => copy(codexConfig(url, token), 'Codex'),
        },
        ...(copilot && own
            ? [{
                label: '$(copilot) GitHub Copilot',
                detail: t('Already offered to Copilot in VS Code as "Dari SSH" while the server runs'),
                run: async () => {
                    await Promise.resolve(vscode.commands.executeCommand('workbench.mcp.listServer')).catch(() => undefined)
                },
            }]
            : []),
    ]
    const turnOff: Pick = {
        label: `$(debug-stop) ${t('Turn Off')}`,
        detail: t('Stops the agent server; agents cannot reach Dari SSH until it is on again'),
        run: () => runtime.stop(),
    }
    /**
     * Starts this window's server, or finds the one another window runs; the URL agents use.
     * `tell`: say so when it is the other window's.
     */
    const startOrElsewhere = async (tell = false): Promise<string> => {
        try {
            return (await runtime.start()).url
        } catch (e) {
            if (!(e instanceof RunningElsewhere)) {
                throw e
            }
            if (tell && !ctx.testMode) {
                void vscode.window.showInformationMessage(e.message)
            }
            return e.url
        }
    }
    const command = (label: string, detail: string, id: string): Pick => ({
        label,
        detail,
        run: () => Promise.resolve(vscode.commands.executeCommand(id)),
    })

    disposables.push(
        reg('agentConnect', t('Connect an agent'), async (arg?: unknown) => {
            // Another window may serve agents already: its setup is the same (same port and token)
            const url = await startOrElsewhere()
            const token = runtime.token!
            const own = !!runtime.server
            // SEC-26: the token goes back to the caller only in the E2E suite
            if (ctx.testMode && (arg as { reveal?: unknown } | undefined)?.reveal === true) {
                return { url, token, ...(own ? {} : { elsewhere: true }) } satisfies AgentConnectInfo
            }
            const pick = await vscode.window.showQuickPick([...setupPicks(url, token, own), ...(own ? [turnOff] : [])], {
                title: t('Connect an agent to Dari SSH'),
                placeHolder: own
                    ? t('Agent server running on {0}. Copy the setup for…', url)
                    : t('The agent server is on in another VS Code window ({0}). Copy the setup for…', url),
            })
            await pick?.run()
            return undefined
        }),
        reg('agentDisconnect', t('Disconnect agents'), async () => {
            const stopped = await runtime.stop()
            if (!stopped && !ctx.testMode) {
                void vscode.window.showInformationMessage(runtime.elsewhere
                    ? t('The agent server runs in another VS Code window; turn it off there.')
                    : t('The agent server is not running.'))
            }
            return stopped
        }),
        // AI-10: the status bar menu: on/off, the setups, hosts, approvals, token, audit log
        reg('agentMenu', t('Show the agent server menu'), async (arg?: unknown) => {
            // The status bar item as shown, for the E2E suite only
            if (ctx.testMode && (arg as { statusBar?: unknown } | undefined)?.statusBar === true) {
                return { text: item.text, shown, command: item.command }
            }
            const server = runtime.server
            const token = runtime.token
            const common: Pick[] = [
                command(`$(terminal) ${t('Show Agent Activity')}`, t('What agents ran and got, as it happened'), 'dari.agentActivity'),
                command(`$(server) ${t('Choose Hosts for Agents…')}`, t('Which hosts agents see, and whether they read only, ask, or run'), 'dari.agentHosts'),
                ...(server
                    ? [
                        command(`$(discard) ${t('Forget Agent Approvals')}`, t('Ask again for what was allowed for this session'), 'dari.agentForgetApprovals'),
                        command(`$(key) ${t('New Access Token…')}`, t('Replaces the token; agents set up with the old one stop connecting'), 'dari.agentNewToken'),
                    ]
                    : []),
                {
                    label: `$(output) ${t('Open Agent Audit Log')}`,
                    detail: t('Every agent request: client, tool, host and outcome'),
                    run: async () => {
                        const file = vscode.Uri.joinPath(deps.storageUri, AUDIT_FILE)
                        if (!fs.existsSync(file.fsPath)) {
                            void vscode.window.showInformationMessage(t('No agent request has been logged yet.'))
                            return
                        }
                        await vscode.window.showTextDocument(file, { preview: true })
                    },
                },
                command(`$(gear) ${t('Agent Settings')}`, t('Port, start with VS Code, status bar'), 'dari.agentSettings'),
            ]
            const elsewhere = runtime.elsewhere
            const picks: Pick[] = server && token
                ? [turnOff, ...setupPicks(server.url, token, true), ...common]
                : elsewhere && token
                    ? [{
                        label: `$(info) ${t('On in Another Window')}`,
                        detail: t('Approvals and activity show in that window; turn it off there. Pick this to check again.'),
                        run: () => startOrElsewhere(true),
                    }, ...setupPicks(elsewhere, token, false), ...common]
                    : [{
                        label: `$(play) ${t('Turn On')}`,
                        detail: t('Starts the agent server on 127.0.0.1; agents you already set up connect again'),
                        run: () => startOrElsewhere(true),
                    }, ...common]
            const pick = await vscode.window.showQuickPick(picks, {
                title: t('Dari SSH agent server'),
                placeHolder: server ? t('On at {0}', server.url) : elsewhere ? t('On in another VS Code window: {0}', elsewhere) : t('Off'),
            })
            await pick?.run()
            return undefined
        }),
        reg('agentNewToken', t('Make a new agent access token'), async (arg?: unknown) => {
            if (runtime.elsewhere) {
                // That window's server keeps the token it started with: a new one is made there
                void vscode.window.showInformationMessage(t('The agent server runs in another VS Code window: make the new token there.'))
                return false
            }
            if (mustConfirm(ctx.testMode, (arg as { confirm?: unknown } | undefined)?.confirm)) {
                const ok = t('New Token')
                const answer = await vscode.window.showWarningMessage(
                    t('Make a new access token for agents?'),
                    { modal: true, detail: t('Agents set up with the current token stop connecting until you copy their setup again.') },
                    ok,
                )
                if (answer !== ok) {
                    return false
                }
            }
            await runtime.renewToken()
            if (!ctx.testMode) {
                const again = t('Copy Setup…')
                void vscode.window.showInformationMessage(
                    runtime.server ? t('Made a new access token. Copy the agent setup again.') : t('Made a new access token. It is used when the agent server is turned on.'),
                    ...(runtime.server ? [again] : []),
                ).then(pick => pick && vscode.commands.executeCommand('dari.agentConnect'))
            }
            return true
        }),
        reg('agentSettings', t('Open the agent settings'), async () => {
            const ids = ['agent.port', 'agent.autoStart', 'agent.hosts', 'statusBar.agent'].map(id => `@id:${CONFIG_SECTION}.${id}`)
            await vscode.commands.executeCommand('workbench.action.openSettings', ids.join(' '))
        }),
    )

    // AI-10: on with VS Code when asked (never in the E2E suite: each step starts it itself)
    if (!ctx.testMode && vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('agent.autoStart', false)) {
        void runtime.start().catch(e => {
            if (!(e instanceof RunningElsewhere)) {
                ctx.logger.warn(`Could not start the agent server: ${e instanceof Error ? e.message : String(e)}`)
            }
        })
    }
    return disposables
}
