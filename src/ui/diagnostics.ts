/**
 * "Copy Diagnostics": opens the report in an editor for review and copies it to the clipboard.
 */
import * as os from 'os'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { buildDiagnostics, LogRing } from '../core/diagnostics'
import { CONFIG_SECTION } from '../config/profileStore'
import { EXTENSION_ID, OLD_EXTENSIONS } from './conflicts'
import { CommandContext } from './common'
import type { Register } from './commands'

/** Setting keys whose values are safe to share (no host data) */
const SHARED_SETTINGS = [
    'verifyHostKeys', 'importSshConfig', 'sftp.watchInterval', 'sftp.largeFileWarningMB', 'sftp.cacheSeconds',
    'search.maxResults', 'recentHostsCount', 'terminal.sudoPassword', 'terminal.restore', 'terminal.detectPorts',
    'terminal.highlight.enabled', 'terminal.triggers.enabled', 'terminal.suggest.inline', 'terminal.suggest.acceptKey',
]

async function copyDiagnostics (ctx: CommandContext, ring: LogRing, extensionVersion: string): Promise<void> {
    const c = vscode.workspace.getConfiguration(CONFIG_SECTION)
    const settings: Record<string, unknown> = {}
    for (const key of SHARED_SETTINGS) {
        settings[key] = c.get(key)
    }
    settings.agentPath = c.get('agentPath') ? '(set)' : '(auto)'
    settings.x11Display = c.get('x11Display') ? '(set)' : '(auto)'
    settings.hostDefaults = Object.keys(c.get<Record<string, unknown>>('hostDefaults') ?? {})
    settings.snippets = (c.inspect<unknown[]>('snippets')?.globalValue ?? []).length
    const conflicting = vscode.extensions.all
        .filter(e => e.id.toLowerCase() !== EXTENSION_ID)
        .filter(e => OLD_EXTENSIONS.some(o => o.id === e.id.toLowerCase()) || ((e.packageJSON as { activationEvents?: string[] }).activationEvents ?? []).includes('onFileSystem:sftp'))
        .map(e => `${e.id} ${(e.packageJSON as { version?: string }).version ?? ''}`.trim())
    const report = buildDiagnostics({
        extension: extensionVersion,
        vscode: vscode.version,
        language: vscode.env.language,
        os: `${os.platform()} ${os.release()} ${os.arch()}`,
        node: process.versions.node,
        remoteName: vscode.env.remoteName,
        conflicting,
        hosts: ctx.store.all().map(p => ({
            source: p.source, auth: p.auth, jump: p.jumpHosts.length > 0, proxy: !!p.proxy, proxyCommand: !!p.proxyCommand,
            x11: p.x11, agentForward: p.agentForward, forwards: p.forwards.length, algorithms: !!p.algorithms,
        })),
        settings,
        connections: { connected: ctx.manager.connections().filter(x => x.state === 'connected').length, shellFileMode: ctx.fs.shellModeCount() },
        log: ring.all(),
    })
    await vscode.env.clipboard.writeText(report)
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: report })
    await vscode.window.showTextDocument(doc)
    void vscode.window.showInformationMessage(t('SSH: diagnostics copied to the clipboard. Check the log section for host names before sharing it.'))
}

export function registerDiagnosticsCommands (ctx: CommandContext, reg: Register, ring: LogRing, extensionVersion: string): vscode.Disposable[] {
    return [reg('copyDiagnostics', t('Copy diagnostics'), () => copyDiagnostics(ctx, ring, extensionVersion))]
}
