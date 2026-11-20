/**
 * Diagnostics report for bug reports: versions, an anonymous summary of the settings (no host
 * names, addresses or users) and the recent log. No `vscode` import (unit tested).
 */

/** Keeps the last lines logged, for the report */
export class LogRing {
    private lines: string[] = []

    constructor (private readonly max = 300) { }

    add (level: string, message: string): void {
        this.lines.push(`${new Date().toISOString()} [${level}] ${message}`)
        if (this.lines.length > this.max) {
            this.lines.splice(0, this.lines.length - this.max)
        }
    }

    all (): string[] {
        return [...this.lines]
    }
}

export interface HostSummary {
    source: string
    auth: string
    jump: boolean
    proxy: boolean
    proxyCommand: boolean
    x11: boolean
    agentForward: boolean
    forwards: number
    algorithms: boolean
}

export interface DiagnosticsInfo {
    extension: string
    vscode: string
    language: string
    os: string
    node: string
    remoteName?: string
    conflicting: string[]
    hosts: HostSummary[]
    settings: Record<string, unknown>
    connections: { connected: number, shellFileMode: number }
    log: string[]
}

function count<T> (items: T[], key: (t: T) => string): string {
    const m = new Map<string, number>()
    for (const i of items) {
        m.set(key(i), (m.get(key(i)) ?? 0) + 1)
    }
    return [...m].map(([k, n]) => `${k} ${n}`).join(', ') || '-'
}

export function buildDiagnostics (info: DiagnosticsInfo): string {
    const h = info.hosts
    const feature = (name: string, pick: (s: HostSummary) => boolean) => `${name} ${h.filter(pick).length}`
    return [
        '## Dari SSH diagnostics',
        '',
        `- Dari SSH: ${info.extension}`,
        `- VS Code: ${info.vscode} (${info.language})${info.remoteName ? `, remote: ${info.remoteName}` : ''}`,
        `- OS: ${info.os}, Node ${info.node}`,
        `- Extensions that may also handle sftp://: ${info.conflicting.join(', ') || 'none'}`,
        '',
        '### Hosts (anonymous)',
        '',
        `- ${h.length} host(s) by source: ${count(h, x => x.source)}`,
        `- Authentication: ${count(h, x => x.auth)}`,
        `- Using: ${[feature('jump host', x => x.jump), feature('proxy', x => x.proxy), feature('ProxyCommand', x => x.proxyCommand), feature('X11', x => x.x11), feature('agent forwarding', x => x.agentForward), feature('algorithms', x => x.algorithms), `forwards ${h.reduce((n, x) => n + x.forwards, 0)}`].join(', ')}`,
        `- Connected now: ${info.connections.connected}, using shell commands for files: ${info.connections.shellFileMode}`,
        '',
        '### Settings',
        '',
        '```json',
        JSON.stringify(info.settings, null, 2),
        '```',
        '',
        '### Recent log',
        '',
        '_Review before sharing: log lines can contain host names, paths and commands (values that look like passwords are masked)._',
        '',
        '```',
        ...(info.log.length ? info.log : ['(empty)']),
        '```',
        '',
    ].join('\n')
}
