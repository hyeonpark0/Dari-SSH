/**
 * AI-01: ready-to-paste setups that point an agent at the local MCP server. No `vscode` import.
 * Tokens are base64url and URLs are http://127.0.0.1:<port>/mcp, so neither needs quoting rules.
 */

/** The MCP server name agents know Dari SSH by */
export const AGENT_CLIENT_ID = 'dari'

/**
 * Claude Code: a command to run in a terminal. User scope, so every folder sees the server.
 * `mcp add` refuses a name that already exists, and the address or token may have changed since
 * (a taken port, a new token), so the old entry is removed first; `;` runs the add even when
 * there was nothing to remove (PowerShell, sh).
 */
export function claudeCodeCommand (url: string, token: string): string {
    return `claude mcp remove ${AGENT_CLIENT_ID} --scope user; `
        + `claude mcp add --scope user --transport http ${AGENT_CLIENT_ID} ${url} --header "Authorization: Bearer ${token}"`
}

/** Codex: a section for ~/.codex/config.toml */
export function codexConfig (url: string, token: string): string {
    return [
        `[mcp_servers.${AGENT_CLIENT_ID}]`,
        `url = "${url}"`,
        `http_headers = { "Authorization" = "Bearer ${token}" }`,
        '',
    ].join('\n')
}

/** The smallest token Dari SSH makes (32 bytes as base64url); a shorter saved one is replaced */
export const AGENT_TOKEN_MIN_LENGTH = 43

/**
 * Which port the agent server listens on: a fixed `dari.agent.port` as set (no fallback, the
 * user chose it), else the port of the last start so agent setups keep working, falling back to
 * a free port when another program took it; 0 (a free port) the first time.
 */
export function agentPortPlan (configured: number, remembered: number | undefined): { port: number, fallback: boolean } {
    if (validPort(configured)) {
        return { port: configured, fallback: false }
    }
    if (remembered !== undefined && validPort(remembered)) {
        return { port: remembered, fallback: true }
    }
    return { port: 0, fallback: false }
}

function validPort (port: number): boolean {
    return Number.isInteger(port) && port > 0 && port < 65536
}

/**
 * Whether a remembered port can't be listened on anymore and a free one should be used instead:
 * another program has it (EADDRINUSE), or Windows reserved it (EACCES: Hyper-V, WSL and Docker
 * reserve ranges of ports at boot, see `netsh interface ipv4 show excludedportrange protocol=tcp`).
 */
export function portUnavailable (code: string | undefined): boolean {
    return code === 'EADDRINUSE' || code === 'EACCES' || code === 'EADDRNOTAVAIL'
}
