/**
 * Compare across hosts — configuration drift between servers (e.g. /etc/nginx/nginx.conf on web1
 * vs web2):
 *   - "Compare with Another Host…" on an sftp:// file opens VS Code's diff of the same (or another)
 *     path on a second host; on a folder it lists files only on one side, files that differ and
 *     how many are identical — sizes and times first, then content hashes computed on the servers
 *     (nothing is downloaded). Picking a file opens its diff.
 *   - "Compare on All Hosts…" hashes one file on many hosts (by default the hosts of its group)
 *     and opens a read-only report that groups hosts by identical content, so outliers stand out.
 *
 * `executeCommand('dari.compareWithHost', { hostA, pathA, hostB, pathB, action: 'report' })` returns
 * the result without any UI (file: both hashes; folder: the differences); without `action` it opens
 * the diff / list. `executeCommand('dari.compareOnAllHosts', { host, path, hosts?, action: 'report' })`
 * returns the grouping.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import {
    DEFAULT_EXCLUDE, DEFAULT_MAX_DEPTH, DEFAULT_MAX_FILES, DiffEntry, FileHash, finishFolderDiff, FolderDiff, groupByHash, GroupReport,
    hashScript, HashTool, HostFileHash, HashOutput, listScript, parseHashes, parseListing, planFolderDiff, shortHash, TreeListing,
} from '../sftp/hostDiff'
import { sftpUri, SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { formatBytes } from '../ssh/serverStatus'
import { askRemotePath, CommandContext, pickHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

/** Hosts hashed at the same time by "Compare on All Hosts" */
const PARALLEL = 6

type Kind = 'file' | 'folder'

interface Side {
    host: HostProfile
    path: string
}

export interface FileCompareResult {
    kind: 'file'
    hostA: string
    pathA: string
    hostB: string
    pathB: string
    /** Undefined when a side could not be hashed (missing, unreadable, no tool in common) */
    same?: boolean
    tool?: string
    a: FileHash
    b: FileHash
}

export interface FolderCompareResult extends FolderDiff {
    kind: 'folder'
    hostA: string
    pathA: string
    hostB: string
    pathB: string
    /** A side listed only its first `maxFiles` files */
    truncated: boolean
    /** Folders at the depth limit were not entered */
    deep: boolean
    /** Errors of find on either side (unreadable folders) */
    errors: string[]
}

function settings (): { maxDepth: number, exclude: string[] } {
    const c = vscode.workspace.getConfiguration(CONFIG_SECTION)
    return {
        maxDepth: c.get<number>('hostDiff.maxDepth') ?? DEFAULT_MAX_DEPTH,
        exclude: c.get<string[]>('hostDiff.exclude') ?? DEFAULT_EXCLUDE,
    }
}

function hostRef (ctx: CommandContext, ref: unknown, what: string): HostProfile {
    const host = typeof ref === 'string' ? ctx.store.findByRef(ref) : undefined
    if (!host) {
        throw new Error(t('Unknown host: {0}', String(ref ?? what)))
    }
    return host
}

async function kindOf (ctx: CommandContext, side: Side): Promise<Kind | undefined> {
    try {
        return ((await ctx.fs.stat(sftpUri(side.host.id, side.path))).type & vscode.FileType.Directory) ? 'folder' : 'file'
    } catch {
        return undefined
    }
}

function clickedUri (clicked: unknown, selected: unknown): vscode.Uri | undefined {
    const list = Array.isArray(selected) && selected.length ? selected : clicked ? [clicked] : []
    const uri = list.find((u): u is vscode.Uri => u instanceof vscode.Uri && u.scheme === SFTP_SCHEME)
    if (uri) {
        return uri
    }
    // Command palette: the remote file in the active editor
    const active = vscode.window.activeTextEditor?.document.uri
    return active?.scheme === SFTP_SCHEME ? active : undefined
}

function diffTitle (a: Side, b: Side): string {
    return a.path === b.path
        ? t('{0} ({1} ↔ {2})', posixPath.basename(a.path), a.host.name, b.host.name)
        : t('{0} ({1}) ↔ {2} ({3})', posixPath.basename(a.path), a.host.name, posixPath.basename(b.path), b.host.name)
}

/** The path on the second host: the same one (default) or one picked by browsing */
async function choosePath (ctx: CommandContext, host: HostProfile, first: string, kind: Kind): Promise<string | undefined> {
    const same: vscode.QuickPickItem = { label: `$(check) ${first}`, description: t('same path') }
    const other: vscode.QuickPickItem = { label: `$(folder-opened) ${t('Choose another path…')}` }
    const pick = await vscode.window.showQuickPick([same, other], { title: t('Path on {0}', host.name), ignoreFocusOut: true })
    if (pick === same) {
        return first
    }
    if (pick !== other) {
        return undefined
    }
    return askRemotePath(ctx, host, t('{0}: compare with', host.name), kind === 'file' ? posixPath.dirname(first) : first,
        { mode: kind, selectLabel: t('Compare with this folder') })
}

// ---- running the scripts ------------------------------------------------------------------

async function runScript (ctx: CommandContext, host: HostProfile, script: string, signal?: AbortSignal): Promise<{ stdout: string, stderr: string, code: number | null }> {
    return withConnection(ctx, host, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 64 * 1024 * 1024, stdin: Buffer.from(script), signal })
        return { stdout: r.stdout.toString('utf8'), stderr: r.stderr.trim(), code: r.code }
    })
}

/** Hashes `paths` relative to the folder `root` on `host` */
async function hashOn (ctx: CommandContext, host: HostProfile, root: string, paths: string[], tools?: HashTool[], signal?: AbortSignal): Promise<HashOutput> {
    const r = await runScript(ctx, host, hashScript(root, paths, tools), signal)
    try {
        return parseHashes(r.stdout)
    } catch {
        throw new Error(t('{0}: could not hash {1}: {2}', host.name, root, r.stderr || t('exit code {0}', String(r.code))))
    }
}

/** One file on one host, hashed with every tool the host has */
async function hashFile (ctx: CommandContext, side: Side, signal?: AbortSignal): Promise<FileHash> {
    const base = posixPath.basename(side.path)
    const out = await hashOn(ctx, side.host, posixPath.dirname(side.path), [base], undefined, signal)
    return out.noRoot ? { state: 'missing', values: {} } : out.files.get(base) ?? { state: 'missing', values: {} }
}

async function listOn (ctx: CommandContext, side: Side, opts: { maxDepth: number, exclude: string[] }, signal?: AbortSignal): Promise<TreeListing> {
    const r = await runScript(ctx, side.host, listScript(side.path, { ...opts, maxFiles: DEFAULT_MAX_FILES }), signal)
    let listing: TreeListing
    try {
        listing = parseListing(r.stdout, DEFAULT_MAX_FILES)
    } catch {
        throw new Error(t('{0}: could not list {1}: {2}', side.host.name, side.path, r.stderr || t('exit code {0}', String(r.code))))
    }
    if (listing.status === 'missing') {
        throw new Error(t('{0} does not exist on {1}', side.path, side.host.name))
    }
    if (listing.status === 'notFolder') {
        throw new Error(t('{0} is not a folder on {1}', side.path, side.host.name))
    }
    if (listing.status === 'noAccess') {
        throw new Error(t('{0}: no access to {1}', side.host.name, side.path))
    }
    return listing
}

async function compareFiles (ctx: CommandContext, a: Side, b: Side, signal?: AbortSignal): Promise<FileCompareResult> {
    const [ha, hb] = await Promise.all([hashFile(ctx, a, signal), hashFile(ctx, b, signal)])
    const g = groupByHash([{ host: 'a', hash: ha }, { host: 'b', hash: hb }])
    const both = ha.state === 'ok' && hb.state === 'ok' && !g.problems.length
    return {
        kind: 'file', hostA: a.host.name, pathA: a.path, hostB: b.host.name, pathB: b.path,
        same: both ? g.groups.length === 1 : undefined, tool: g.tool, a: ha, b: hb,
    }
}

async function compareFolders (
    ctx: CommandContext, a: Side, b: Side, opts: { maxDepth: number, exclude: string[], verifyAll?: boolean },
    progress?: (message: string) => void, signal?: AbortSignal,
): Promise<FolderCompareResult> {
    progress?.(t('Listing files on {0} and {1}…', a.host.name, b.host.name))
    const [la, lb] = await Promise.all([listOn(ctx, a, opts, signal), listOn(ctx, b, opts, signal)])
    const plan = planFolderDiff(la, lb, { verifyAll: opts.verifyAll })
    let diff = plan.diff
    if (plan.toHash.length && diff.tool) {
        progress?.(t('Hashing {0} files of the same size on both servers ({1})…', String(plan.toHash.length), diff.tool))
        const [ha, hb] = await Promise.all([
            hashOn(ctx, a.host, a.path, plan.toHash, [diff.tool], signal),
            hashOn(ctx, b.host, b.path, plan.toHash, [diff.tool], signal),
        ])
        diff = finishFolderDiff(plan, la, lb, ha, hb)
    }
    return {
        ...diff, kind: 'folder', hostA: a.host.name, pathA: a.path, hostB: b.host.name, pathB: b.path,
        truncated: la.truncated || lb.truncated, deep: la.deep || lb.deep,
        errors: [...la.errors.map(e => `${a.host.name}: ${e}`), ...lb.errors.map(e => `${b.host.name}: ${e}`)],
    }
}

// ---- showing the results ------------------------------------------------------------------

function changeText (e: DiffEntry): string {
    switch (e.reason) {
        case 'size': return t('size {0} → {1}', formatBytes(e.a!.size), formatBytes(e.b!.size))
        case 'content': return t('content differs (same size)')
        case 'type': return e.a?.type === 'link' ? t('link ↔ file') : t('file ↔ link')
        case 'link': return t('link {0} → {1}', e.a?.target ?? '?', e.b?.target ?? '?')
        default: return ''
    }
}

function unknownText (e: DiffEntry): string {
    switch (e.why) {
        case 'noTool': return t('same size; no hash tool on both servers')
        case 'missing': return t('vanished while comparing')
        default: return t('cannot be read on a server')
    }
}

function limitNotes (r: FolderCompareResult): string[] {
    const notes: string[] = []
    if (r.truncated) {
        notes.push(t('Only the first {0} files of a side were compared', String(DEFAULT_MAX_FILES)))
    }
    if (r.deep) {
        notes.push(t('Folders deeper than {0} levels were not compared (setting dari.hostDiff.maxDepth)', String(settings().maxDepth)))
    }
    if (r.errors.length) {
        notes.push(t('Some folders could not be read: {0}', r.errors.slice(0, 3).join('; ')))
    }
    return notes
}

function summaryLine (r: FolderCompareResult): string {
    return t('{0} changed · {1} only on {2} · {3} only on {4} · {5} identical',
        String(r.changed.length), String(r.onlyA.length), r.hostA, String(r.onlyB.length), r.hostB, String(r.identical))
}

function folderReportText (r: FolderCompareResult): string {
    const lines = [`# ${r.pathA === r.pathB ? r.pathA : `${r.pathA} ↔ ${r.pathB}`}: ${r.hostA} ↔ ${r.hostB} — ${new Date().toLocaleString(vscode.env.language)}`, '']
    lines.push(summaryLine(r))
    lines.push(r.tool
        ? t('Same size and time counts as identical ({0} files); other same-size files were compared by {1} on the servers ({2} files). Nothing was downloaded.', String(r.identicalBySizeTime), r.tool, String(r.hashed))
        : t('Same size and time counts as identical ({0} files); there is no hash tool both servers have.', String(r.identicalBySizeTime)))
    for (const n of limitNotes(r)) {
        lines.push(`> ${n}`)
    }
    const section = (title: string, list: DiffEntry[], text: (e: DiffEntry) => string): void => {
        if (list.length) {
            lines.push('', `## ${title} (${list.length})`, ...list.map(e => `- ${e.path}${text(e) ? `  — ${text(e)}` : ''}`))
        }
    }
    section(t('Changed'), r.changed, changeText)
    section(t('Only on {0}', r.hostA), r.onlyA, e => e.a?.type === 'link' ? `→ ${e.a.target ?? '?'}` : formatBytes(e.a?.size ?? 0))
    section(t('Only on {0}', r.hostB), r.onlyB, e => e.b?.type === 'link' ? `→ ${e.b.target ?? '?'}` : formatBytes(e.b?.size ?? 0))
    section(t('Not compared'), r.unknown, unknownText)
    return `${lines.join('\n')}\n`
}

interface DiffPick extends vscode.QuickPickItem {
    entry?: DiffEntry
    side?: 'a' | 'b' | 'both'
    report?: boolean
}

function showFolderDiff (a: Side, b: Side, r: FolderCompareResult): void {
    const sep = (label: string): DiffPick => ({ label, kind: vscode.QuickPickItemKind.Separator })
    const items: DiffPick[] = [{ label: `$(output) ${t('Open the report as text')}`, description: summaryLine(r), report: true, alwaysShow: true }]
    for (const n of limitNotes(r)) {
        items.push({ label: `$(warning) ${n}`, alwaysShow: true })
    }
    if (r.changed.length) {
        items.push(sep(t('Changed ({0})', String(r.changed.length))))
        items.push(...r.changed.map(e => ({ label: `$(diff) ${plainLabel(e.path)}`, description: changeText(e), entry: e, side: 'both' as const })))
    }
    if (r.onlyA.length) {
        items.push(sep(t('Only on {0} ({1})', a.host.name, String(r.onlyA.length))))
        items.push(...r.onlyA.map(e => ({ label: `$(arrow-left) ${plainLabel(e.path)}`, description: e.a?.type === 'link' ? `→ ${e.a.target ?? '?'}` : formatBytes(e.a?.size ?? 0), entry: e, side: 'a' as const })))
    }
    if (r.onlyB.length) {
        items.push(sep(t('Only on {0} ({1})', b.host.name, String(r.onlyB.length))))
        items.push(...r.onlyB.map(e => ({ label: `$(arrow-right) ${plainLabel(e.path)}`, description: e.b?.type === 'link' ? `→ ${e.b.target ?? '?'}` : formatBytes(e.b?.size ?? 0), entry: e, side: 'b' as const })))
    }
    if (r.unknown.length) {
        items.push(sep(t('Not compared ({0})', String(r.unknown.length))))
        items.push(...r.unknown.map(e => ({ label: `$(question) ${plainLabel(e.path)}`, description: unknownText(e), entry: e, side: 'both' as const })))
    }
    if (!r.changed.length && !r.onlyA.length && !r.onlyB.length && !r.unknown.length) {
        items.push({ label: `$(check) ${t('No differences: {0} identical files', String(r.identical))}`, alwaysShow: true })
    }
    const qp = vscode.window.createQuickPick<DiffPick>()
    qp.title = t('{0}: {1} ↔ {2}', posixPath.basename(a.path) || a.path, a.host.name, b.host.name)
    qp.placeholder = t('Pick a file to see its differences (stays open; Esc closes)')
    qp.matchOnDescription = true
    qp.ignoreFocusOut = true
    qp.items = items
    qp.onDidAccept(async () => {
        const pick = qp.selectedItems[0]
        try {
            if (pick?.report) {
                qp.hide()
                await showOutput(t('Compare {0} ↔ {1}', a.host.name, b.host.name), folderReportText(r), 'markdown')
            } else if (pick?.entry) {
                const left = sftpUri(a.host.id, posixPath.join(a.path, pick.entry.path))
                const right = sftpUri(b.host.id, posixPath.join(b.path, pick.entry.path))
                const options = { preview: true, preserveFocus: true }
                if (pick.side === 'both') {
                    await vscode.commands.executeCommand('vscode.diff', left, right, diffTitle({ host: a.host, path: left.path }, { host: b.host, path: right.path }), options)
                } else {
                    await vscode.commands.executeCommand('vscode.open', pick.side === 'a' ? left : right, options)
                }
            }
        } catch (e) {
            void vscode.window.showErrorMessage(errorMessage(e))
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
}

async function openFileDiff (ctx: CommandContext, a: Side, b: Side): Promise<{ kind: 'file', left: string, right: string }> {
    const left = sftpUri(a.host.id, a.path)
    const right = sftpUri(b.host.id, b.path)
    const kind = await kindOf(ctx, b)
    if (!kind) {
        throw new Error(t('{0} does not exist on {1}', b.path, b.host.name))
    }
    if (kind === 'folder') {
        throw new Error(t('{0} is a folder on {1}', b.path, b.host.name))
    }
    await vscode.commands.executeCommand('vscode.diff', left, right, diffTitle(a, b))
    return { kind: 'file', left: left.toString(), right: right.toString() }
}

// ---- commands -----------------------------------------------------------------------------

interface CompareArgs {
    hostA?: unknown
    pathA?: unknown
    hostB?: unknown
    pathB?: unknown
    action?: unknown
    verifyAll?: unknown
    maxDepth?: unknown
    exclude?: unknown
}

async function compareWithHost (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<unknown> {
    const args: CompareArgs = clicked && typeof clicked === 'object' && !(clicked instanceof vscode.Uri) ? clicked as CompareArgs : {}
    let a: Side | undefined
    if (args.hostA !== undefined) {
        a = { host: hostRef(ctx, args.hostA, 'hostA'), path: typeof args.pathA === 'string' ? args.pathA : '' }
        if (!a.path) {
            throw new Error(t('{0} is missing', 'pathA'))
        }
    } else {
        const uri = clickedUri(clicked, selected)
        if (uri) {
            const host = ctx.store.get(uri.authority)
            if (!host) {
                throw new Error(t('Unknown host: {0}', uri.authority))
            }
            a = { host, path: uri.path }
        }
    }
    let kind: Kind | undefined
    if (!a) {
        // Command palette: first host, file or folder, its path
        const host = await pickHost(ctx, t('Compare across hosts: first host'), { allowQuick: false })
        if (!host) {
            return undefined
        }
        const filePick = { label: `$(file) ${t('A file')}`, value: 'file' as const }
        const folderPick = { label: `$(folder) ${t('A folder')}`, value: 'folder' as const }
        const what = await vscode.window.showQuickPick([filePick, folderPick], { title: t('Compare across hosts: what to compare?') })
        if (!what) {
            return undefined
        }
        kind = what.value
        const path = await askRemotePath(ctx, host, t('{0}: what to compare', host.name), undefined, { mode: kind, selectLabel: t('Compare this folder') })
        if (!path) {
            return undefined
        }
        a = { host, path }
    }
    kind ??= await kindOf(ctx, a)
    if (!kind) {
        throw new Error(t('{0} does not exist on {1}', a.path, a.host.name))
    }
    const first = a
    let b: Side | undefined
    if (args.hostB !== undefined) {
        b = { host: hostRef(ctx, args.hostB, 'hostB'), path: typeof args.pathB === 'string' && args.pathB ? args.pathB : a.path }
    } else {
        const host = await pickHost(ctx, t('Compare {0} ({1}) with which host?', posixPath.basename(a.path) || a.path, a.host.name),
            { allowQuick: false, filter: p => p.id !== first.host.id })
        if (!host) {
            return undefined
        }
        const path = await choosePath(ctx, host, a.path, kind)
        if (!path) {
            return undefined
        }
        b = { host, path }
    }
    const opts = {
        ...settings(),
        ...typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {},
        ...Array.isArray(args.exclude) ? { exclude: args.exclude.filter((x): x is string => typeof x === 'string') } : {},
        verifyAll: args.verifyAll === true,
    }
    const second = b
    if (args.action === 'report') {
        return kind === 'file' ? compareFiles(ctx, a, b) : compareFolders(ctx, a, b, opts)
    }
    if (kind === 'file') {
        return openFileDiff(ctx, a, b)
    }
    const result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true,
        title: t('SSH: comparing {0} ↔ {1}', a.host.name, b.host.name),
    }, (progress, token) => {
        const abort = new AbortController()
        token.onCancellationRequested(() => abort.abort())
        return compareFolders(ctx, first, second, opts, message => progress.report({ message }), abort.signal)
    })
    showFolderDiff(a, b, result)
    return result
}

interface HostPick extends vscode.QuickPickItem {
    host: HostProfile
}

/** Hosts to compare a file on: everyone in the host's group picked, the others offered */
async function pickHosts (ctx: CommandContext, origin: HostProfile, path: string): Promise<HostProfile[] | undefined> {
    const all = ctx.store.all().filter(p => p.source !== 'quick')
    const inGroup = (p: HostProfile): boolean => !!origin.group && p.group === origin.group
    const sorted = [origin, ...all.filter(p => p.id !== origin.id && inGroup(p)), ...all.filter(p => p.id !== origin.id && !inGroup(p))]
    const items: HostPick[] = sorted.map(p => ({ label: p.name, description: p.group, host: p, picked: p.id === origin.id || inGroup(p) }))
    const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true, ignoreFocusOut: true,
        title: t('Compare {0} on which hosts?', path),
        placeHolder: origin.group ? t('The hosts of group "{0}" are picked', origin.group) : t('Pick the hosts to compare'),
    })
    if (!picked) {
        return undefined
    }
    const hosts = picked.map(p => p.host)
    if (hosts.length < 2) {
        throw new Error(t('Pick at least two hosts'))
    }
    return hosts
}

async function hashOnHosts (ctx: CommandContext, hosts: HostProfile[], path: string, progress?: (done: number) => void, signal?: AbortSignal): Promise<HostFileHash[]> {
    const results: HostFileHash[] = new Array(hosts.length)
    let next = 0
    let done = 0
    const worker = async (): Promise<void> => {
        while (next < hosts.length) {
            const i = next++
            try {
                results[i] = { host: hosts[i].name, hash: await hashFile(ctx, { host: hosts[i], path }, signal) }
            } catch (e) {
                if (isCancelled(e) && signal?.aborted) {
                    throw e
                }
                results[i] = { host: hosts[i].name, error: errorMessage(e) }
            }
            progress?.(++done)
        }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, hosts.length) }, worker))
    return results
}

function groupMessages (): { folder: string, unreadable: string, noTool: string } {
    return { folder: t('is a folder'), unreadable: t('cannot be read'), noTool: t('no hash tool in common with the others') }
}

function groupReportText (path: string, hosts: number, r: GroupReport): string {
    const lines = [`# ${path} — ${t('{0} hosts', String(hosts))} — ${new Date().toLocaleString(vscode.env.language)}`, '']
    lines.push(r.tool ? t('Compared by {0} on each server; nothing was downloaded.', r.tool) : t('No host could be hashed.'))
    if (r.groups.length === 1 && !r.missing.length && !r.problems.length) {
        lines.push('', t('All {0} hosts have the same content.', String(r.groups[0].hosts.length)))
    } else if (r.groups.length > 1) {
        lines.push('', t('{0} different versions.', String(r.groups.length)))
    }
    r.groups.forEach((g, i) => {
        const size = g.size !== undefined ? ` · ${formatBytes(g.size)}` : ''
        const title = i === 0 && r.groups.length > 1 && g.hosts.length > r.groups[1].hosts.length
            ? t('Version {0} — {1} hosts (most common)', String(i + 1), String(g.hosts.length))
            : i > 0 && g.hosts.length === 1
                ? t('Version {0} — 1 host (outlier)', String(i + 1))
                : t('Version {0} — {1} hosts', String(i + 1), String(g.hosts.length))
        lines.push('', `## ${title} — ${shortHash(g.hash)}${size}`, ...g.hosts.map(h => `- ${h}`))
    })
    if (r.missing.length) {
        lines.push('', `## ${t('Missing ({0})', String(r.missing.length))}`, ...r.missing.map(h => `- ${h}`))
    }
    if (r.problems.length) {
        lines.push('', `## ${t('Could not compare ({0})', String(r.problems.length))}`, ...r.problems.map(p => `- ${p.host}: ${p.message}`))
    }
    if (r.groups.length > 1) {
        lines.push('', t('To see what differs: right-click the file → "Compare with Another Host…".'))
    }
    return `${lines.join('\n')}\n`
}

async function compareOnAllHosts (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<unknown> {
    const args = clicked && typeof clicked === 'object' && !(clicked instanceof vscode.Uri) ? clicked as { host?: unknown, path?: unknown, hosts?: unknown, action?: unknown } : {}
    let origin: HostProfile | undefined
    let path: string | undefined
    if (args.host !== undefined) {
        origin = hostRef(ctx, args.host, 'host')
        path = typeof args.path === 'string' ? args.path : undefined
        if (!path) {
            throw new Error(t('{0} is missing', 'path'))
        }
    } else {
        const uri = clickedUri(clicked, selected)
        if (uri) {
            origin = ctx.store.get(uri.authority)
            path = uri.path
        } else {
            origin = await pickHost(ctx, t('Compare a file on many hosts: first host'), { allowQuick: false })
            path = origin && await askRemotePath(ctx, origin, t('{0}: file to compare', origin.name), undefined, { mode: 'file' })
        }
        if (!origin || !path) {
            return undefined
        }
    }
    let hosts: HostProfile[] | undefined
    if (Array.isArray(args.hosts)) {
        hosts = args.hosts.map((h, i) => hostRef(ctx, h, `hosts[${i}]`))
        if (!hosts.some(h => h.id === origin!.id)) {
            hosts.unshift(origin)
        }
    } else {
        hosts = await pickHosts(ctx, origin, path)
    }
    if (!hosts) {
        return undefined
    }
    const list = hosts
    const file = path
    if (args.action === 'report') {
        return groupByHash(await hashOnHosts(ctx, list, file), groupMessages())
    }
    const results = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, cancellable: true,
        title: t('SSH: hashing {0} on {1} hosts…', posixPath.basename(file), String(list.length)),
    }, (progress, token) => {
        const abort = new AbortController()
        token.onCancellationRequested(() => abort.abort())
        return hashOnHosts(ctx, list, file, done => progress.report({ message: `${done}/${list.length}`, increment: 100 / list.length }), abort.signal)
    })
    const report = groupByHash(results, groupMessages())
    await showOutput(t('{0} on {1} hosts', posixPath.basename(file), String(list.length)), groupReportText(file, list.length, report), 'markdown')
    return report
}

export function registerHostDiffCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('compareWithHost', t('Compare with another host'), (clicked, selected) => compareWithHost(ctx, clicked, selected)),
        reg('compareOnAllHosts', t('Compare on all hosts'), (clicked, selected) => compareOnAllHosts(ctx, clicked, selected)),
    ]
}
