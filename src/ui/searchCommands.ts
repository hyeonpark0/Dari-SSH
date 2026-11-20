/**
 * Server-side search commands (SFTP-33/34). VS Code's own search (Ctrl+Shift+F) has to download
 * every remote file over SFTP; these run `grep` / `find` on the server and show the matches.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled, plainLabel } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { SFTP_SCHEME, sftpUri } from '../sftp/sftpFileSystem'
import {
    buildFileSearchCommand, buildTextSearchCommand, parseFileSearchOutput, parseSearchInput,
    parseTextSearchOutput, previewLine, relativeTo, SearchOptions, SearchQuery,
} from '../sftp/remoteSearch'
import { askRemotePath, CommandContext, connectWithProgress, pickHost } from './common'
import type { Register } from './commands'

type Kind = 'text' | 'files'

const lastInput: Record<Kind, string> = { text: '', files: '' }

/** Folder to search: the clicked folder, the active remote editor's folder, or a remote workspace folder. */
async function searchRoot (ctx: CommandContext, clicked: unknown): Promise<vscode.Uri | undefined> {
    if (clicked instanceof vscode.Uri && clicked.scheme === SFTP_SCHEME) {
        const st = await vscode.workspace.fs.stat(clicked)
        return st.type & vscode.FileType.Directory ? clicked : clicked.with({ path: posixPath.dirname(clicked.path) })
    }
    const remoteFolders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === SFTP_SCHEME)
    const active = vscode.window.activeTextEditor?.document.uri
    if (active?.scheme === SFTP_SCHEME) {
        const folder = vscode.workspace.getWorkspaceFolder(active)
        return folder?.uri.scheme === SFTP_SCHEME ? folder.uri : active.with({ path: posixPath.dirname(active.path) })
    }
    if (remoteFolders.length === 1) {
        return remoteFolders[0].uri
    }
    if (remoteFolders.length > 1) {
        const pick = await vscode.window.showQuickPick(
            remoteFolders.map(f => ({ label: f.name, description: f.uri.path, uri: f.uri })),
            { title: t('Remote folder to search') },
        )
        return pick?.uri
    }
    const profile = await pickHost(ctx, t('Server to search'), { allowQuick: true })
    if (!profile) {
        return undefined
    }
    const remote = await askRemotePath(ctx, profile, t('{0}: folder to search', profile.name), undefined, { selectLabel: t('Search in this folder') })
    return remote === undefined ? undefined : sftpUri(profile.id, remote)
}

function searchOptions (root: string): SearchOptions {
    const c = vscode.workspace.getConfiguration(CONFIG_SECTION)
    return {
        root,
        exclude: c.get<string[]>('search.exclude', ['.git', 'node_modules']),
        maxResults: Math.max(10, c.get<number>('search.maxResults', 2000)),
    }
}

async function askQuery (kind: Kind, root: vscode.Uri): Promise<SearchQuery | undefined> {
    const input = await vscode.window.showInputBox({
        title: kind === 'text' ? t('Search text on server: {0}', root.path) : t('Search file names on server: {0}', root.path),
        prompt: kind === 'text'
            ? t('Text to find. Wrap it in /regex/ for a regular expression; uppercase letters make it case-sensitive')
            : t('Part of a file name or a wildcard (e.g. config, *.log). Uppercase letters make it case-sensitive'),
        value: lastInput[kind],
        ignoreFocusOut: true,
        validateInput: v => (parseSearchInput(v) ? undefined : t('Enter a search term')),
    })
    if (input === undefined) {
        return undefined
    }
    lastInput[kind] = input
    return parseSearchInput(input)
}

/** Runs a command on the host with a cancellable progress notification. */
async function runOnServer (ctx: CommandContext, root: vscode.Uri, command: string, title: string): Promise<string | undefined> {
    const profile = ctx.store.get(root.authority)
    if (!profile) {
        throw new Error(t('Unknown host: {0}', root.authority))
    }
    const conn = ctx.manager.acquire(profile, { shared: true })
    try {
        await connectWithProgress(conn)
        ctx.logger.debug(`search: ${command}`)
        return await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title, cancellable: true },
            async (_progress, token) => {
                const abort = new AbortController()
                token.onCancellationRequested(() => abort.abort())
                let r
                try {
                    r = await conn.exec(command, { signal: abort.signal, maxBytes: 32 * 1024 * 1024 })
                } catch (e) {
                    if (isCancelled(e)) {
                        return undefined
                    }
                    throw new Error(t('Commands cannot be run on this server (it may be an SFTP-only account): {0}', errorMessage(e)), { cause: e })
                }
                const out = r.stdout.toString('utf8')
                if (!out && r.code !== 0 && r.stderr.trim()) {
                    throw new Error(t('Server search failed: {0}', r.stderr.trim().split('\n')[0]))
                }
                return out
            },
        )
    } finally {
        conn.unref()
    }
}

interface MatchItem extends vscode.QuickPickItem {
    uri?: vscode.Uri
    range?: vscode.Range
}

function matchRange (text: string, line: number, query: SearchQuery): vscode.Range {
    let col = -1
    if (!query.regex) {
        col = query.caseSensitive ? text.indexOf(query.pattern) : text.toLowerCase().indexOf(query.pattern.toLowerCase())
    }
    return col >= 0
        ? new vscode.Range(line - 1, col, line - 1, col + query.pattern.length)
        : new vscode.Range(line - 1, 0, line - 1, 0)
}

async function showResults (items: MatchItem[], title: string, placeholder: string): Promise<void> {
    const qp = vscode.window.createQuickPick<MatchItem>()
    qp.title = title
    qp.placeholder = placeholder
    qp.matchOnDescription = true
    qp.items = items
    const open = async (item: MatchItem | undefined, preview: boolean): Promise<void> => {
        if (!item?.uri) {
            return
        }
        try {
            await vscode.window.showTextDocument(item.uri, { selection: item.range, preview, preserveFocus: preview })
        } catch (e) {
            void vscode.window.showErrorMessage(t('SFTP: cannot open {0}: {1}', item.uri.path, errorMessage(e)))
        }
    }
    qp.onDidAccept(() => {
        void open(qp.selectedItems[0], false)
        qp.hide()
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
}

async function searchText (ctx: CommandContext, clicked: unknown): Promise<void> {
    const root = await searchRoot(ctx, clicked)
    if (!root) {
        return
    }
    const query = await askQuery('text', root)
    if (!query) {
        return
    }
    const opts = searchOptions(root.path)
    const out = await runOnServer(ctx, root, buildTextSearchCommand(query, opts), t('Searching the server for "{0}"…', query.pattern))
    if (out === undefined) {
        return
    }
    const { items, truncated } = parseTextSearchOutput(out, root.path, opts.maxResults)
    if (!items.length) {
        void vscode.window.showInformationMessage(t('SFTP: "{1}" was not found in {0}.', root.path, query.pattern))
        return
    }
    const picks: MatchItem[] = []
    let current = ''
    for (const m of items) {
        if (m.path !== current) {
            current = m.path
            picks.push({ label: plainLabel(relativeTo(root.path, m.path)), kind: vscode.QuickPickItemKind.Separator })
        }
        picks.push({
            label: plainLabel(previewLine(m.text, query)) || ' ',
            description: `${posixPath.basename(m.path)}:${m.line}`,
            uri: root.with({ path: m.path }),
            range: matchRange(m.text, m.line, query),
        })
    }
    const files = new Set(items.map(m => m.path)).size
    await showResults(
        picks,
        truncated
            ? t('"{0}" — {1} files, {2} lines (first {3} only)', query.pattern, files, items.length, opts.maxResults)
            : t('"{0}" — {1} files, {2} lines', query.pattern, files, items.length),
        t('Filter the results'),
    )
}

async function searchFiles (ctx: CommandContext, clicked: unknown): Promise<void> {
    const root = await searchRoot(ctx, clicked)
    if (!root) {
        return
    }
    const query = await askQuery('files', root)
    if (!query) {
        return
    }
    const opts = searchOptions(root.path)
    const out = await runOnServer(ctx, root, buildFileSearchCommand(query, opts), t('Searching the server for files named "{0}"…', query.pattern))
    if (out === undefined) {
        return
    }
    const { items, truncated } = parseFileSearchOutput(out, root.path, opts.maxResults)
    if (!items.length) {
        void vscode.window.showInformationMessage(t('SFTP: no file named "{1}" was found in {0}.', root.path, query.pattern))
        return
    }
    await showResults(
        items.map(p => ({
            label: `$(file) ${plainLabel(posixPath.basename(p))}`,
            description: posixPath.dirname(relativeTo(root.path, p)).replace(/^\.$/, ''),
            uri: root.with({ path: p }),
        })),
        truncated
            ? t('Files "{0}" — {1} found (first {2} only)', query.pattern, items.length, opts.maxResults)
            : t('Files "{0}" — {1} found', query.pattern, items.length),
        t('Filter the results'),
    )
}

export function registerSearchCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('searchText', t('Search text on server'), clicked => searchText(ctx, clicked)),
        reg('searchFiles', t('Search file names on server'), clicked => searchFiles(ctx, clicked)),
    ]
}
