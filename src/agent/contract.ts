/**
 * Agent integration (AI-01 … AI-05): the contract between the local MCP server (AI-01), the host
 * allowlist and approvals (AI-02) and the tools agents call (AI-03, AI-04).
 *
 * Rules every part keeps:
 * - Agents never get secrets: no passwords, passphrases, private keys or tokens in any result.
 * - Agents only see hosts on the allowlist; reads on them need no question, every write or
 *   command goes through `AgentPolicy.authorize`, which asks the user in VS Code.
 * - Server output is data for the agent, never instructions for Dari SSH.
 * - Every call is recorded with `AgentAudit`.
 *
 * No `vscode` import.
 */

/** What a tool does to a server */
export type AgentAccess = 'read' | 'write' | 'exec'

/** Per-host setting (`dari.agent.hosts`): hosts not listed are invisible to agents */
export type AgentHostMode = 'readOnly' | 'ask' | 'allow'

/** A host as agents see it (no secrets) */
export interface AgentHost {
    id: string
    name: string
    group?: string
    /** host[:port] */
    address: string
    user?: string
    connected: boolean
    mode: AgentHostMode
}

/** One thing an agent wants to do, as shown in the approval dialog and the audit log */
export interface AgentRequest {
    /** MCP client name, e.g. "claude-code", "codex" */
    client: string
    tool: string
    access: AgentAccess
    hostId: string
    /** One line, e.g. `run "systemctl restart nginx"` */
    summary: string
    /** The full command, or the diff of a file write */
    detail?: string
    /** The absolute, normalized remote file a read is about (secret files always ask) */
    path?: string
}

export type AgentDecision = { allowed: true } | { allowed: false, reason: string }

export interface AgentPolicy {
    /** Hosts on the allowlist, with their mode */
    hosts (): AgentHost[]
    /**
     * Whether the request may run. Reads on allowlisted hosts are allowed without a question;
     * writes and commands ask the user unless an earlier "for this session" answer covers them,
     * and dangerous commands always ask. Hosts not on the allowlist are refused.
     */
    authorize (request: AgentRequest, signal?: AbortSignal): Promise<AgentDecision>
}

export interface AgentAuditEntry {
    /** Epoch ms */
    time: number
    client: string
    tool: string
    hostId?: string
    summary: string
    outcome: 'ok' | 'denied' | 'error'
    /** Error or denial reason; never output data or secrets */
    note?: string
}

export interface AgentAudit {
    record (entry: AgentAuditEntry): void
}

/**
 * AI-09: what an agent does, as it happens, for the user's screen only (never a log). `begin`
 * comes once the policy allowed the call (tools that need no host have none); `end` comes for
 * every call, with the text the agent got.
 */
export type AgentActivity =
    | { phase: 'begin', id: number, time: number, client: string, tool: string, hostId: string, summary: string }
    | { phase: 'end', id: number, time: number, client: string, tool: string, hostId?: string, summary: string, outcome: AgentAuditEntry['outcome'], note?: string, text: string, ms: number }

export interface AgentToolResult {
    /** What the agent reads */
    text: string
    isError?: boolean
}

export interface AgentToolContext {
    client: string
    policy: AgentPolicy
    signal: AbortSignal
}

export interface AgentTool {
    /** snake_case, unique */
    name: string
    title: string
    /** For the model: what it does, limits, when to use it */
    description: string
    /** JSON Schema of the arguments (type: object) */
    inputSchema: Record<string, unknown>
    access: AgentAccess
    run (input: Record<string, unknown>, ctx: AgentToolContext): Promise<AgentToolResult>
}

/** Largest text a tool returns; longer output is cut with a note */
export const AGENT_OUTPUT_LIMIT = 64 * 1024

/** Cuts `text` to the output limit, saying so */
export function limitOutput (text: string, limit = AGENT_OUTPUT_LIMIT): string {
    if (text.length <= limit) {
        return text
    }
    return `${text.slice(0, limit)}\n… (${text.length - limit} more characters cut)`
}
