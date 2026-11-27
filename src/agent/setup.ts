/**
 * AI-01: ready-to-paste setups that point an agent at the local MCP server. No `vscode` import.
 * Tokens are base64url and URLs are http://127.0.0.1:<port>/mcp, so neither needs quoting rules.
 */

/** The MCP server name agents know Dari SSH by */
export const AGENT_CLIENT_ID = 'dari'

/**
 * Claude Code: a command to run in a terminal. User scope, so every folder sees the server.
 * `mcp add` refuses a name that already exists, and the token changes on every connect, so the
 * old entry is removed first; `;` runs the add even when there was nothing to remove (PowerShell, sh).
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
