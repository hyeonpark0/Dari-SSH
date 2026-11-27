/**
 * AI-02: the host allowlist and approvals. Decides what agents may do; the user makes the final
 * call through the injected `ask` (a modal dialog in VS Code, src/ui/agentPolicy.ts).
 *
 * - `dari.agent.hosts` maps host ids to `readOnly`, `ask` or `allow`; hosts not listed are
 *   invisible to agents and refused.
 * - `read` on a listed host is allowed without a question, except a secret file (keys, `.env`,
 *   password hashes…, see danger.ts), which asks every time, in every mode.
 * - `write` / `exec` on `readOnly` are refused; on `ask` they ask unless a "for this session"
 *   answer covers the host and the access; on `allow` they run without a question.
 * - Dangerous requests (src/agent/danger.ts) always ask, whatever the mode.
 * - "For this session" answers live in memory only (never on disk) and end with the window or
 *   with "Forget Agent Approvals".
 * - Questions are asked one at a time.
 *
 * Refusal reasons are for the agent and stay English.
 *
 * No vscode import.
 */
import { AgentAccess, AgentDecision, AgentHost, AgentHostMode, AgentPolicy, AgentRequest } from './contract'
import { dangerOf } from './danger'

export const AGENT_HOST_MODES: readonly AgentHostMode[] = ['readOnly', 'ask', 'allow']
const ACCESSES: readonly AgentAccess[] = ['read', 'write', 'exec']

/** The user's answer to one request */
export type AgentAnswer = 'once' | 'session' | 'deny'

/**
 * Asks the user. `dangerous` is why the request is dangerous (undefined when it is not); a
 * dangerous request should not offer "for this session".
 */
export type AgentAsk = (request: AgentRequest, dangerous: string | undefined) => Promise<AgentAnswer>

export interface AgentHostModes {
    modes: Map<string, AgentHostMode>
    /** Entries that were ignored, for the log */
    problems: string[]
}

/** Reads the `dari.agent.hosts` setting; bad entries are left out and reported */
export function parseAgentHosts (value: unknown): AgentHostModes {
    const modes = new Map<string, AgentHostMode>()
    const problems: string[] = []
    if (value === undefined || value === null) {
        return { modes, problems }
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        problems.push('dari.agent.hosts must be an object that maps host ids to "readOnly", "ask" or "allow"')
        return { modes, problems }
    }
    for (const [id, mode] of Object.entries(value as Record<string, unknown>)) {
        if (!id.trim()) {
            problems.push('dari.agent.hosts: an empty host id was ignored')
        } else if (typeof mode !== 'string' || !(AGENT_HOST_MODES as readonly string[]).includes(mode)) {
            problems.push(`dari.agent.hosts: "${id}" has ${JSON.stringify(mode) ?? 'no value'}, not "readOnly", "ask" or "allow"; ignored`)
        } else {
            modes.set(id, mode as AgentHostMode)
        }
    }
    return { modes, problems }
}

/** The setting with `hostId` set to `mode`, or removed when `mode` is undefined (other entries kept as they are) */
export function withHostMode (setting: unknown, hostId: string, mode: AgentHostMode | undefined): Record<string, unknown> {
    const next: Record<string, unknown> = setting && typeof setting === 'object' && !Array.isArray(setting) ? { ...setting as Record<string, unknown> } : {}
    if (mode) {
        next[hostId] = mode
    } else {
        delete next[hostId]
    }
    return next
}

const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(\u0007|\u001b\\)?|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/**
 * Text from an agent made safe to show: no terminal escapes, no other control characters, no
 * bidirectional overrides (they can make a command look like another). `oneLine` also folds
 * line breaks and tabs into spaces and cuts it at `max` characters.
 */
export function displayText (text: string, oneLine: boolean, max = 200): string {
    let clean = text.replace(ANSI, '').replace(BIDI, '').replace(/\r\n?/g, '\n').replace(CONTROL, '')
    if (oneLine) {
        clean = clean.replace(/\s+/g, ' ').trim()
        if (clean.length > max) {
            clean = `${clean.slice(0, max - 1)}…`
        }
    }
    return clean
}

export interface AgentApprovalsOptions {
    /** Hosts on the allowlist, with their mode */
    hosts: () => AgentHost[]
    ask: AgentAsk
}

/** The policy itself: allowlist, session grants, one question at a time */
export class AgentApprovals implements AgentPolicy {
    private readonly grants = new Set<string>()
    private queue: Promise<unknown> = Promise.resolve()

    constructor (private readonly options: AgentApprovalsOptions) { }

    hosts (): AgentHost[] {
        return this.options.hosts()
    }

    /** Drops the "for this session" answers (of one host, or all); returns how many there were */
    forget (hostId?: string): number {
        let count = 0
        for (const key of [...this.grants]) {
            if (hostId === undefined || ACCESSES.some(access => key === grantKey(hostId, access))) {
                this.grants.delete(key)
                count++
            }
        }
        return count
    }

    /** Whether a "for this session" answer covers `access` on `hostId` */
    granted (hostId: string, access: AgentAccess): boolean {
        return this.grants.has(grantKey(hostId, access))
    }

    async authorize (request: AgentRequest, signal?: AbortSignal): Promise<AgentDecision> {
        if (signal?.aborted) {
            return refuse('The request was cancelled.')
        }
        if (!(ACCESSES as readonly string[]).includes(request.access)) {
            return refuse(`Unknown access "${String(request.access)}".`)
        }
        const host = this.hosts().find(h => h.id === request.hostId)
        if (!host) {
            // The same answer whether the host exists or not: hosts not listed stay invisible
            return refuse(`Host "${request.hostId}" is not available to agents. The user can allow it with the Dari SSH command "Choose Hosts for Agents…".`)
        }
        if (request.access === 'read') {
            const secret = dangerOf(request)
            return secret ? this.askInTurn(request, secret, signal) : { allowed: true }
        }
        if (host.mode === 'readOnly') {
            return refuse(`Host "${host.name}" is read-only for agents: ${request.access === 'exec' ? 'running commands' : 'writing files'} is not allowed. The user can change this with the Dari SSH command "Choose Hosts for Agents…".`)
        }
        const dangerous = dangerOf(request)
        if (!dangerous && (host.mode === 'allow' || this.granted(host.id, request.access))) {
            return { allowed: true }
        }
        return this.askInTurn(request, dangerous, signal)
    }

    /**
     * Asks once every earlier question has been answered. A cancelled request returns at once, but
     * the next question still waits until its dialog is closed: only one shows at a time.
     */
    private async askInTurn (request: AgentRequest, dangerous: string | undefined, signal?: AbortSignal): Promise<AgentDecision> {
        const previous = this.queue
        let release = (): void => undefined
        this.queue = new Promise<void>(resolve => {
            release = resolve
        })
        const abort = abortOf(signal)
        try {
            if (await Promise.race([previous.then(() => 'turn' as const), abort.promise]) === 'cancelled') {
                void previous.then(release)
                return refuse('The request was cancelled.')
            }
            // An answer given while this request waited its turn may cover it now
            if (!dangerous && this.granted(request.hostId, request.access)) {
                release()
                return { allowed: true }
            }
            let answer: Promise<AgentAnswer>
            try {
                answer = Promise.resolve(this.options.ask(request, dangerous))
            } catch (e) {
                answer = Promise.reject(e)
            }
            const settled = answer.then(() => undefined, () => undefined)
            void settled.then(release)
            const result = await Promise.race([answer.catch(() => 'failed' as const), abort.promise])
            if (result === 'cancelled') {
                return refuse('The request was cancelled.')
            }
            if (result === 'once') {
                return { allowed: true }
            }
            if (result === 'session') {
                this.grants.add(grantKey(request.hostId, request.access))
                return { allowed: true }
            }
            return refuse(result === 'failed' ? 'Could not ask the user.' : 'The user denied this request.')
        } finally {
            abort.dispose()
        }
    }
}

/** Resolves with 'cancelled' when `signal` aborts (or already has) */
function abortOf (signal: AbortSignal | undefined): { promise: Promise<'cancelled'>, dispose: () => void } {
    if (!signal) {
        return { promise: new Promise<'cancelled'>(() => undefined), dispose: () => undefined }
    }
    let listener = (): void => undefined
    const promise = new Promise<'cancelled'>(resolve => {
        listener = () => resolve('cancelled')
        if (signal.aborted) {
            resolve('cancelled')
        } else {
            signal.addEventListener('abort', listener, { once: true })
        }
    })
    return { promise, dispose: () => signal.removeEventListener('abort', listener) }
}

function grantKey (hostId: string, access: AgentAccess): string {
    return `${access}\u0000${hostId}`
}

function refuse (reason: string): AgentDecision {
    return { allowed: false, reason }
}
