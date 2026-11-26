/**
 * AI-01: "Connect an Agent…" starts the local MCP server (src/agent/mcpServer.ts) and hands out a
 * ready-to-paste config for Claude Code and Codex; Copilot gets it through VS Code's MCP provider
 * API when there is one. Off by default, a new token on every start, the token only ever goes to
 * the clipboard (and to VS Code for Copilot), never to a log.
 */
import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { redactSecrets } from '../core/redact'
import { CONFIG_SECTION } from '../config/profileStore'
import { AgentAuditEntry, AgentPolicy, AgentTool } from '../agent/contract'
import { AgentServer, startAgentServer } from '../agent/mcpServer'
import { claudeCodeCommand, codexConfig } from '../agent/setup'
import { CommandContext } from './common'
import type { Register } from './commands'

export interface AgentDeps {
    /** Tools agents may call (AI-03, AI-04) */
    tools: () => AgentTool[]
    /** Allowlist and approvals (AI-02) */
    policy: () => AgentPolicy
    /** Folder of agent-audit.log (context.globalStorageUri) */
    storageUri: vscode.Uri
    /** Told to clients as the server version */
    version?: string
}

/**
 * Placeholder until the tools (AI-03/04) and the policy (AI-02) are wired in: no tools, and a
 * policy that sees no hosts and refuses everything.
 */
export const NO_AGENT_TOOLS = (): AgentTool[] => []
export const REFUSE_ALL_POLICY: AgentPolicy = {
    hosts: () => [],
    authorize: async () => ({ allowed: false, reason: 'Agent access is not set up yet' }),
}

/** What `dari.agentConnect` returns with `{ reveal: true }`, in test mode only */
export interface AgentConnectInfo {
    url: string
    token: string
}

const PROVIDER_ID = 'dari.agentServer'
const AUDIT_FILE = 'agent-audit.log'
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

class AgentRuntime {
    server: AgentServer | undefined
    token: string | undefined
    private starting: Promise<AgentServer> | undefined
    private readonly changed = new vscode.EventEmitter<void>()
    readonly onDidChange = this.changed.event
    private auditQueue: Promise<void> = Promise.resolve()

    constructor (private readonly ctx: CommandContext, private readonly deps: AgentDeps) {}

    /** Starts the server unless it runs; a new token on every start */
    async start (): Promise<AgentServer> {
        if (this.server) {
            return this.server
        }
        this.starting ??= (async () => {
            const token = randomBytes(32).toString('base64url')
            const port = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>('agent.port', 0)
            const deps = this.deps
            const server = await startAgentServer({
                tools: () => deps.tools(),
                // Read on every call, so a policy wired in later is used at once
                policy: {
                    hosts: () => deps.policy().hosts(),
                    authorize: (request, signal) => deps.policy().authorize(request, signal),
                },
                audit: { record: entry => this.record(entry) },
                token,
                port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
                version: deps.version,
            })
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
        this.changed.dispose()
    }
}

export function registerAgent (ctx: CommandContext, reg: Register, deps: AgentDeps): vscode.Disposable[] {
    const runtime = new AgentRuntime(ctx, deps)
    running = runtime
    // Stop first, then drop the event emitter
    const disposables: vscode.Disposable[] = [{ dispose: () => void runtime.stop() }, runtime]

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

    const item = vscode.window.createStatusBarItem('dari.agentServer', vscode.StatusBarAlignment.Left, 48)
    item.name = t('Dari SSH agent server')
    item.command = 'dari.agentConnect'
    const update = () => {
        if (runtime.server) {
            item.text = `$(hubot) ${t('Agents')}`
            item.tooltip = t('Agents can use Dari SSH through {0}. Click to copy the setup again or disconnect.', runtime.server.url)
            item.show()
        } else {
            item.hide()
        }
    }
    disposables.push(item, runtime.onDidChange(update))

    const copy = async (text: string, client: string) => {
        await vscode.env.clipboard.writeText(text)
        void vscode.window.showInformationMessage(t('Copied the {0} setup with its access token. It works until the agent server stops; a fixed port (dari.agent.port) keeps the address the same.', client))
    }

    disposables.push(
        reg('agentConnect', t('Connect an agent'), async (arg?: unknown) => {
            const server = await runtime.start()
            const token = runtime.token!
            // SEC-26: the token goes back to the caller only in the E2E suite
            if (ctx.testMode && (arg as { reveal?: unknown } | undefined)?.reveal === true) {
                return { url: server.url, token } satisfies AgentConnectInfo
            }
            type Pick = vscode.QuickPickItem & { run: () => Promise<void> }
            const picks: Pick[] = [
                {
                    label: '$(terminal) Claude Code',
                    detail: t('Copies a "claude mcp add" command to run in a terminal'),
                    run: () => copy(claudeCodeCommand(server.url, token), 'Claude Code'),
                },
                {
                    label: '$(file-code) Codex',
                    detail: t('Copies a section for ~/.codex/config.toml'),
                    run: () => copy(codexConfig(server.url, token), 'Codex'),
                },
                ...(copilot
                    ? [{
                        label: '$(copilot) GitHub Copilot',
                        detail: t('Already offered to Copilot in VS Code as "Dari SSH" while the server runs'),
                        run: async () => {
                            await Promise.resolve(vscode.commands.executeCommand('workbench.mcp.listServer')).catch(() => undefined)
                        },
                    }]
                    : []),
                {
                    label: `$(debug-disconnect) ${t('Disconnect agents')}`,
                    detail: t('Stops the agent server; the copied setups stop working'),
                    run: async () => {
                        await runtime.stop()
                    },
                },
            ]
            const pick = await vscode.window.showQuickPick(picks, {
                title: t('Connect an agent to Dari SSH'),
                placeHolder: t('Agent server running on {0}. Copy the setup for…', server.url),
            })
            await pick?.run()
            return undefined
        }),
        reg('agentDisconnect', t('Disconnect agents'), async () => {
            const stopped = await runtime.stop()
            if (!stopped && !ctx.testMode) {
                void vscode.window.showInformationMessage(t('The agent server is not running.'))
            }
            return stopped
        }),
    )
    return disposables
}
