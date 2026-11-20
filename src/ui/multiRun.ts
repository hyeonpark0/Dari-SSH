/**
 * "Run Command on Hosts…": the same command on several hosts at once (up to 5 in parallel), results
 * in one report. Entry points: a group or selected hosts in the sidebar, a snippet, the palette.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled, mapLimit } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { normalizeGroup } from '../config/groupMove'
import { formatRunReport, HostRunResult, succeeded } from '../ssh/multiRun'
import { fillPlaceholders, placeholders } from '../terminal/snippets'
import { CommandContext } from './common'
import type { Register } from './commands'
import { GroupNode, HostNode } from './hostTree'
import { SnippetNode } from './snippetView'
import { redactSecrets } from '../core/redact'

/** Hosts connected and run at the same time (also used by the Fleet Overview) */
export const PARALLEL = 5
const MAX_OUTPUT = 512 * 1024

interface HostPick extends vscode.QuickPickItem {
    profile: HostProfile
}

/** Hosts preselected from what was clicked: a group (with sub-groups), selected hosts, or none */
export function preselected (ctx: CommandContext, clicked: unknown, selected: unknown): Set<string> {
    const nodes = Array.isArray(selected) && selected.length ? selected : clicked ? [clicked] : []
    const ids = new Set<string>()
    for (const n of nodes) {
        if (n instanceof HostNode) {
            ids.add(n.profile.id)
        } else if (n instanceof GroupNode) {
            for (const h of n.hosts) {
                ids.add(h.id)
            }
        }
    }
    return ids
}

async function pickHosts (ctx: CommandContext, chosen: Set<string>, title: string): Promise<HostProfile[] | undefined> {
    const hosts = ctx.store.all()
    const items: HostPick[] = hosts.map(h => ({
        label: `$(${ctx.manager.isConnected(h.id) ? 'vm-running' : 'vm'}) ${h.name}`,
        description: describeProfile(h),
        detail: normalizeGroup(h.group),
        picked: chosen.has(h.id),
        profile: h,
    }))
    const picks = await vscode.window.showQuickPick(items, { title, canPickMany: true, matchOnDescription: true, matchOnDetail: true, placeHolder: t('Hosts to run the command on') })
    return picks?.map(p => p.profile)
}

async function runOne (ctx: CommandContext, profile: HostProfile, command: string, signal: AbortSignal): Promise<HostRunResult> {
    const started = Date.now()
    const base = { host: profile.name, target: describeProfile(profile) }
    const conn = ctx.manager.acquire(profile, { shared: true })
    try {
        if (conn.state !== 'connected') {
            await conn.connect(signal)
        }
        const r = await conn.exec(command, { signal, maxBytes: MAX_OUTPUT })
        return { ...base, code: r.code, stdout: r.stdout.toString('utf8'), stderr: r.stderr, ms: Date.now() - started, truncated: r.truncated }
    } catch (e) {
        if (isCancelled(e) || signal.aborted) {
            return { ...base, code: null, stdout: '', stderr: '', ms: Date.now() - started, truncated: false, cancelled: true }
        }
        return { ...base, code: null, stdout: '', stderr: '', error: errorMessage(e), ms: Date.now() - started, truncated: false }
    } finally {
        conn.unref()
    }
}

async function runOnHosts (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    const snippet = clicked instanceof SnippetNode ? clicked.snippet : undefined
    let command = snippet?.command
    if (!command) {
        command = await vscode.window.showInputBox({
            title: t('SSH: Run command on hosts'),
            prompt: t('Command to run on each host (non-interactive, like ssh host "command")'),
            placeHolder: 'df -h /',
            ignoreFocusOut: true,
            validateInput: v => (v.trim() ? undefined : t('Enter a command')),
        })
        if (command === undefined) {
            return
        }
    }
    const hosts = await pickHosts(ctx, preselected(ctx, clicked, selected), snippet ? t('SSH: Run "{0}" on hosts', snippet.name) : t('SSH: Run command on hosts'))
    if (!hosts?.length) {
        return
    }
    const values: Record<string, string> = {}
    for (const p of placeholders(command)) {
        const v = await vscode.window.showInputBox({ title: snippet?.name ?? command, prompt: p.label, value: p.default, ignoreFocusOut: true })
        if (v === undefined) {
            return
        }
        values[p.label] = v
    }
    const finalCommand = fillPlaceholders(command, values)
    // SEC-31: the command as written, not the values typed for its placeholders (they may be secrets)
    ctx.logger.info(`run on ${hosts.length} host(s): ${redactSecrets(command)}`)

    const results = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('SSH: running on {0} host(s)…', hosts.length), cancellable: true },
        async (progress, token) => {
            const abort = new AbortController()
            token.onCancellationRequested(() => abort.abort())
            let done = 0
            return mapLimit(hosts, PARALLEL, async h => {
                const r = await runOne(ctx, h, finalCommand, abort.signal)
                done++
                progress.report({ increment: 100 / hosts.length, message: t('{0}/{1} — {2}', done, hosts.length, h.name) })
                return r
            })
        },
    )
    const report = formatRunReport(finalCommand, results, {
        title: t('Command on {0} host(s)', hosts.length),
        ok: t('done'), failed: t('could not run'), cancelled: t('cancelled'), exitCode: t('exit code'),
        noOutput: t('(no output)'), truncated: t('(output cut at 512 KB)'), stderr: t('Errors (stderr)'),
    })
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: report })
    await vscode.window.showTextDocument(doc, { preview: false })
    const failed = results.filter(r => !succeeded(r)).length
    if (failed) {
        void vscode.window.showWarningMessage(t('SSH: the command failed on {0} of {1} host(s). See the report for details.', failed, hosts.length))
    }
}

export function registerMultiRunCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('runOnHosts', t('Run command on hosts'), (clicked, selected) => runOnHosts(ctx, clicked, selected))]
}
