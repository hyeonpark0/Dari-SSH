/**
 * Server-side search commands (SFTP-33/34). VS Code's own search (Ctrl+Shift+F) has to download
 * every remote file over SFTP; these run `grep` / `find` on the server and show the matches.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { errorMessage, isCancelled } from '../core/util'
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
            { title: '검색할 원격 폴더' },
        )
        return pick?.uri
    }
    const profile = await pickHost(ctx, '검색할 서버', { allowQuick: true })
    if (!profile) {
        return undefined
    }
    const remote = await askRemotePath(ctx, profile, `${profile.name}: 검색할 폴더`)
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
        title: kind === 'text' ? `서버에서 텍스트 검색: ${root.path}` : `서버에서 파일 이름 검색: ${root.path}`,
        prompt: kind === 'text'
            ? '찾을 텍스트. /정규식/ 으로 감싸면 정규식, 대문자가 있으면 대소문자 구분'
            : '파일 이름 일부 또는 와일드카드 (예: config, *.log). 대문자가 있으면 대소문자 구분',
        value: lastInput[kind],
        ignoreFocusOut: true,
        validateInput: v => (parseSearchInput(v) ? undefined : '검색어를 입력하세요'),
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
        throw new Error(`알 수 없는 호스트입니다: ${root.authority}`)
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
                    throw new Error(`이 서버에서는 명령을 실행할 수 없습니다 (SFTP 전용 계정일 수 있습니다): ${errorMessage(e)}`, { cause: e })
                }
                const out = r.stdout.toString('utf8')
                if (!out && r.code !== 0 && r.stderr.trim()) {
                    throw new Error(`서버 검색 실패: ${r.stderr.trim().split('\n')[0]}`)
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
            void vscode.window.showErrorMessage(`SFTP: ${item.uri.path} 를 열 수 없습니다: ${errorMessage(e)}`)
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
    const out = await runOnServer(ctx, root, buildTextSearchCommand(query, opts), `서버에서 "${query.pattern}" 검색 중…`)
    if (out === undefined) {
        return
    }
    const { items, truncated } = parseTextSearchOutput(out, root.path, opts.maxResults)
    if (!items.length) {
        void vscode.window.showInformationMessage(`SFTP: ${root.path} 에서 "${query.pattern}" 를 찾지 못했습니다.`)
        return
    }
    const picks: MatchItem[] = []
    let current = ''
    for (const m of items) {
        if (m.path !== current) {
            current = m.path
            picks.push({ label: relativeTo(root.path, m.path), kind: vscode.QuickPickItemKind.Separator })
        }
        picks.push({
            label: previewLine(m.text, query) || ' ',
            description: `${posixPath.basename(m.path)}:${m.line}`,
            uri: root.with({ path: m.path }),
            range: matchRange(m.text, m.line, query),
        })
    }
    const files = new Set(items.map(m => m.path)).size
    await showResults(
        picks,
        `"${query.pattern}" — ${files}개 파일, ${items.length}개 줄${truncated ? ` (처음 ${opts.maxResults}개만)` : ''}`,
        '결과 안에서 다시 걸러 보기',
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
    const out = await runOnServer(ctx, root, buildFileSearchCommand(query, opts), `서버에서 파일 "${query.pattern}" 찾는 중…`)
    if (out === undefined) {
        return
    }
    const { items, truncated } = parseFileSearchOutput(out, root.path, opts.maxResults)
    if (!items.length) {
        void vscode.window.showInformationMessage(`SFTP: ${root.path} 에서 이름이 "${query.pattern}" 인 파일을 찾지 못했습니다.`)
        return
    }
    await showResults(
        items.map(p => ({
            label: `$(file) ${posixPath.basename(p)}`,
            description: posixPath.dirname(relativeTo(root.path, p)).replace(/^\.$/, ''),
            uri: root.with({ path: p }),
        })),
        `파일 "${query.pattern}" — ${items.length}개${truncated ? ` (처음 ${opts.maxResults}개만)` : ''}`,
        '결과 안에서 다시 걸러 보기',
    )
}

export function registerSearchCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('searchText', '서버에서 텍스트 검색', clicked => searchText(ctx, clicked)),
        reg('searchFiles', '서버에서 파일 이름 검색', clicked => searchFiles(ctx, clicked)),
    ]
}
