/**
 * Running one command on several hosts (exec channels, no PTY) and the report of the results.
 * No `vscode` import (unit tested).
 */
import { stripAnsi } from '../core/log'

export interface HostRunResult {
    host: string
    /** user@host:port, shown under the name */
    target: string
    /** Exit code; null when the command was killed or the output was cut */
    code: number | null
    stdout: string
    stderr: string
    /** Connection or exec error, when the command could not run at all */
    error?: string
    ms: number
    truncated: boolean
    cancelled?: boolean
}

export function succeeded (r: HostRunResult): boolean {
    return !r.error && !r.cancelled && r.code === 0
}

/** Fence that can't be closed by the text inside (more backticks than any run in it) */
function fence (text: string): string {
    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(m => m[0].length))
    return '`'.repeat(longest + 1)
}

function block (text: string): string[] {
    const body = stripAnsi(text).replace(/\r\n?/g, '\n').replace(/\n+$/, '')
    const f = fence(body)
    return [f, body, f]
}

export interface ReportLabels {
    title: string
    ok: string
    failed: string
    cancelled: string
    exitCode: string
    noOutput: string
    truncated: string
    stderr: string
}

/** Markdown report: summary first, then failed hosts, then the rest */
export function formatRunReport (command: string, results: HostRunResult[], labels: ReportLabels, when = new Date()): string {
    const ok = results.filter(succeeded)
    const bad = results.filter(r => !succeeded(r))
    const lines: string[] = [
        `# ${labels.title}`,
        '',
        ...block(command),
        '',
        `${when.toLocaleString()} · ✔ ${ok.length} · ✘ ${bad.length}`,
        '',
    ]
    for (const r of [...bad, ...ok]) {
        const status = r.cancelled ? `⏹ ${labels.cancelled}`
            : r.error ? `✘ ${labels.failed}`
                : r.code === 0 ? `✔ ${labels.ok}` : `✘ ${labels.exitCode} ${r.code ?? '?'}`
        lines.push(`## ${r.host} — ${status} (${(r.ms / 1000).toFixed(1)}s)`, '', `\`${r.target}\``, '')
        if (r.error) {
            lines.push(...block(r.error), '')
            continue
        }
        if (r.stdout.trim()) {
            lines.push(...block(r.stdout), '')
        }
        if (r.stderr.trim()) {
            lines.push(`**${labels.stderr}**`, '', ...block(r.stderr), '')
        }
        if (!r.stdout.trim() && !r.stderr.trim()) {
            lines.push(`_${labels.noOutput}_`, '')
        }
        if (r.truncated) {
            lines.push(`_${labels.truncated}_`, '')
        }
    }
    return lines.join('\n')
}
