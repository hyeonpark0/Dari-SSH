/**
 * DATA-27: "Import Hosts from Ansible Inventory / CSV…" — a file, the clipboard or the active editor
 * → preview of the hosts by target group → where in the host list → hosts added in one settings
 * write; duplicates (same host + port + user) are skipped or updated after one question.
 * Parsing and planning are in config/inventoryImport.ts.
 */
import * as fsp from 'fs/promises'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { randomId } from '../core/util'
import { describeProfile } from '../config/profile'
import {
    ExistingHost, formatImportSummary, ImportPlan, InventoryFormat, InventoryHost, InventoryParseResult, joinGroup, parseInventory, planImport, sameTarget,
} from '../config/inventoryImport'
import { CommandContext } from './common'
import type { Register } from './commands'
import { pickGroup } from './hostMove'
import { GroupNode, SectionNode } from './hostTree'
import { showOutput } from './outputDocument'

/**
 * Command arguments (tests, keybindings): no prompts when `file` or `text` is given. SEC-26:
 * outside test mode the given file or text still shows the preview, the group question and the
 * duplicates question (`hosts` and `duplicates` are then ignored).
 */
export interface InventoryImportArgs {
    file?: string
    text?: string
    format?: InventoryFormat | 'auto'
    /** Inventory host names to import (default: all) */
    hosts?: string[]
    /** Dari group the inventory groups go under (default: top level) */
    group?: string
    /** Hosts already in the list: skip (default) or refresh their connection fields */
    duplicates?: 'skip' | 'update'
    /** Open the summary tab */
    show?: boolean
}

export interface InventoryImportResult {
    format: InventoryFormat
    added: { id: string, name: string, host: string, port: number, user?: string, group?: string }[]
    /** Ids of hosts that were updated */
    updated: string[]
    skipped: { name: string, reason: string }[]
    problems: { line?: number, message: string }[]
    summary: string
}

interface HostPick extends vscode.QuickPickItem {
    host?: InventoryHost
}

function existingHosts (ctx: CommandContext): ExistingHost[] {
    return [
        ...ctx.store.userHosts().map(h => ({ id: h.id, host: h.host, port: h.port, user: h.user, editable: true })),
        ...ctx.store.sshConfigHosts().map(h => ({ id: h.id, host: h.host, port: h.port, user: h.user, editable: false })),
    ]
}

async function pickSource (): Promise<{ text: string, label: string, fileName?: string } | undefined> {
    const editor = vscode.window.activeTextEditor
    type SourcePick = vscode.QuickPickItem & { source: 'file' | 'clipboard' | 'editor' }
    const items: SourcePick[] = [
        { label: t('$(file) Choose a file…'), detail: t('Ansible inventory (INI or YAML) or CSV with a header row'), source: 'file' },
        { label: t('$(clippy) Paste from the clipboard'), detail: t('Copied inventory or CSV text'), source: 'clipboard' },
    ]
    if (editor) {
        items.push({ label: t('$(edit) Use the active editor'), description: path.basename(editor.document.fileName), detail: t('The selection, or the whole document'), source: 'editor' })
    }
    const pick = await vscode.window.showQuickPick(items, { title: t('Import Hosts from Ansible Inventory / CSV') })
    if (!pick) {
        return undefined
    }
    if (pick.source === 'clipboard') {
        const text = await vscode.env.clipboard.readText()
        if (!text.trim()) {
            void vscode.window.showInformationMessage(t('SSH: the clipboard is empty.'))
            return undefined
        }
        return { text, label: t('clipboard') }
    }
    if (pick.source === 'editor' && editor) {
        const selected = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection)
        return { text: selected, label: path.basename(editor.document.fileName), fileName: editor.document.fileName }
    }
    const files = await vscode.window.showOpenDialog({
        title: t('Select an Ansible inventory or CSV file'),
        canSelectMany: false,
        filters: { [t('Inventory and CSV')]: ['ini', 'yml', 'yaml', 'csv', 'tsv', 'txt', 'cfg', 'hosts'], [t('All files')]: ['*'] },
        openLabel: t('Import'),
    })
    const file = files?.[0]?.fsPath
    return file ? { text: await fsp.readFile(file, 'utf8'), label: path.basename(file), fileName: file } : undefined
}

async function previewHosts (parsed: InventoryParseResult, label: string, existing: ExistingHost[], baseGroup: string | undefined): Promise<InventoryHost[] | undefined> {
    const items: HostPick[] = []
    const sorted = [...parsed.hosts].sort((a, b) => (a.group ?? '').localeCompare(b.group ?? ''))
    let group: string | undefined
    for (const h of sorted) {
        if (!items.length || (h.group ?? '') !== group) {
            group = h.group ?? ''
            items.push({ label: joinGroup(baseGroup, group) ?? t('(no group)'), kind: vscode.QuickPickItemKind.Separator })
        }
        const dup = existing.find(e => sameTarget(e, h))
        const notes = [
            h.jumpHosts.length ? t('via {0}', h.jumpHosts.join(', ')) : undefined,
            h.proxyCommand ? `ProxyCommand ${h.proxyCommand}` : undefined,
            // SEC-41: the server gets to use this PC's SSH agent; visible before it is imported
            h.agentForward ? `$(warning) ${t('agent forwarding on')}` : undefined,
            h.privateKeys.length ? t('key {0}', h.privateKeys.map(k => path.basename(k)).join(', ')) : undefined,
            dup ? (dup.editable ? t('already in the host list') : t('already in ~/.ssh/config')) : undefined,
            h.skipped.length ? t('{0} value(s) left out', h.skipped.length) : undefined,
        ].filter(Boolean)
        items.push({
            label: h.name,
            description: describeProfile(h),
            detail: notes.length ? notes.join(' · ') : undefined,
            picked: !dup || dup.editable,
            host: h,
        })
    }
    const problems = parsed.problems.length + parsed.excluded.length
    const picks = await vscode.window.showQuickPick(items, {
        title: t('Import from {0} ({1})', label, parsed.format.toUpperCase()),
        placeHolder: problems
            ? t('Hosts to import ({0} problem(s) or excluded host(s) are listed in the summary afterwards)', problems)
            : t('Hosts to import'),
        canPickMany: true,
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true,
    })
    return picks?.flatMap(p => (p.host ? [p.host] : []))
}

interface InventorySource {
    text: string
    label: string
    fileName?: string
}

/** The inventory text: the `text` or `file` argument, or else what the source picker returns */
async function readSource (args: InventoryImportArgs): Promise<InventorySource | undefined> {
    if (args.text !== undefined) {
        return { text: args.text, label: t('text'), fileName: args.file }
    }
    if (args.file !== undefined) {
        return { text: await fsp.readFile(args.file, 'utf8'), label: path.basename(args.file), fileName: args.file }
    }
    return pickSource()
}

function importSummary (ctx: CommandContext, source: InventorySource, parsed: InventoryParseResult, chosen: InventoryHost[], added: InventoryImportResult['added'], updated: string[], skipped: InventoryImportResult['skipped']): string {
    return formatImportSummary({ source: source.label, parsed, chosen, added, updated: updated.map(id => ctx.store.get(id)?.name ?? id), skipped })
}

/**
 * The hosts to import and the Dari group they go under; undefined when cancelled.
 * Interactive: the preview, then the group question unless the group was given.
 * Otherwise: the `hosts` argument (default: all) under `baseGroup`.
 */
async function chooseHosts (
    ctx: CommandContext, args: InventoryImportArgs, parsed: InventoryParseResult, source: InventorySource, existing: ExistingHost[],
    interactive: boolean, baseGroup: string | undefined, groupGiven: boolean,
): Promise<{ chosen: InventoryHost[], baseGroup: string | undefined } | undefined> {
    if (!interactive) {
        const wanted = args.hosts ? new Set(args.hosts) : undefined
        return { chosen: wanted ? parsed.hosts.filter(h => wanted.has(h.name)) : parsed.hosts, baseGroup }
    }
    if (!groupGiven) {
        baseGroup = undefined
    }
    const chosen = await previewHosts(parsed, source.label, existing, baseGroup)
    if (!chosen?.length) {
        return undefined
    }
    if (!groupGiven) {
        const picked = await pickGroup(ctx, t('Import {0} host(s) into which group? Inventory groups become sub-groups', chosen.length))
        if (picked === null) {
            return undefined
        }
        baseGroup = picked
    }
    return { chosen, baseGroup }
}

/**
 * What to do with chosen hosts already in the host list: the `duplicates` argument (default: skip),
 * or asked when interactive and there are such hosts; undefined when the question is dismissed.
 */
async function askDuplicatePolicy (args: InventoryImportArgs, chosen: InventoryHost[], existing: ExistingHost[], interactive: boolean): Promise<'skip' | 'update' | undefined> {
    const editableDups = chosen.filter(h => existing.some(e => e.editable && sameTarget(e, h)))
    if (!interactive || !editableDups.length) {
        return args.duplicates ?? 'skip'
    }
    const update = t('Update them')
    const skip = t('Skip them')
    const answer = await vscode.window.showWarningMessage(
        t('SSH: {0} of the chosen hosts are already in the host list (same address, port and user).', editableDups.length),
        { modal: true, detail: t('Update replaces their key, jump host, proxy command and agent forwarding with the inventory values; their name and group stay.') },
        skip, update,
    )
    if (!answer) {
        return undefined
    }
    return answer === update ? 'update' : 'skip'
}

/** The command result of an applied plan, with its summary text */
function buildResult (ctx: CommandContext, source: InventorySource, parsed: InventoryParseResult, chosen: InventoryHost[], plan: ImportPlan): InventoryImportResult {
    const added = plan.add.map(e => ({
        id: String(e.id), name: String(e.name), host: String(e.host), port: typeof e.port === 'number' ? e.port : 22,
        user: typeof e.user === 'string' ? e.user : undefined, group: typeof e.group === 'string' ? e.group : undefined,
    }))
    const updated = [...plan.update.keys()]
    const summary = importSummary(ctx, source, parsed, chosen, added, updated, plan.skipped)
    return { format: parsed.format, added, updated, skipped: [...plan.skipped, ...parsed.excluded], problems: parsed.problems, summary }
}

async function importInventory (ctx: CommandContext, arg: unknown): Promise<InventoryImportResult | undefined> {
    const args = (arg && typeof arg === 'object' && !(arg instanceof GroupNode) && !(arg instanceof SectionNode) ? arg : {}) as InventoryImportArgs
    // SEC-26: no preview and no questions only in test mode
    const interactive = !ctx.testMode || (args.file === undefined && args.text === undefined)
    const givenGroup = arg instanceof GroupNode && arg.source === 'settings' ? arg.path
        : arg instanceof SectionNode ? undefined : joinGroup(args.group, undefined)
    const groupGiven = arg instanceof GroupNode || arg instanceof SectionNode || args.group !== undefined

    const source = await readSource(args)
    if (!source) {
        return undefined
    }
    const parsed = parseInventory(source.text, args.format ?? 'auto', source.fileName)
    const existing = existingHosts(ctx)

    if (!parsed.hosts.length) {
        const summary = importSummary(ctx, source, parsed, [], [], [], [])
        if (interactive || args.show) {
            await showOutput(t('Import summary'), summary, 'log')
            void vscode.window.showWarningMessage(t('SSH: no hosts found in {0}.', source.label))
        }
        return { format: parsed.format, added: [], updated: [], skipped: [], problems: parsed.problems, summary }
    }

    const choice = await chooseHosts(ctx, args, parsed, source, existing, interactive, givenGroup, groupGiven)
    if (!choice) {
        return undefined
    }
    const { chosen, baseGroup } = choice
    const duplicates = await askDuplicatePolicy(args, chosen, existing, interactive)
    if (!duplicates) {
        return undefined
    }

    const plan = planImport(chosen, baseGroup, existing, duplicates, randomId)
    await ctx.store.addHosts(plan.add)
    if (plan.update.size) {
        await ctx.store.updateHosts(plan.update)
    }
    const result = buildResult(ctx, source, parsed, chosen, plan)
    for (const s of result.skipped) {
        ctx.logger.info(`inventory import: skipped ${s.name} (${s.reason})`)
    }

    const leftOut = chosen.some(h => h.skipped.length) || result.skipped.length > 0 || parsed.problems.length > 0
    if (args.show || (interactive && leftOut)) {
        await showOutput(t('Import summary'), result.summary, 'log')
    }
    if (interactive) {
        void vscode.window.showInformationMessage(result.updated.length
            ? t('SSH: imported {0} host(s) and updated {1}. Passwords are not imported; you are asked on the first connection.', result.added.length, result.updated.length)
            : t('SSH: imported {0} host(s). Passwords are not imported; you are asked on the first connection.', result.added.length))
    }
    return result
}

export function registerInventoryImportCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('importInventory', t('Import hosts'), arg => importInventory(ctx, arg))]
}
