/**
 * "Snippets" view under the hosts: click to run, inline run / edit buttons, drag to reorder.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { escapeMarkdown } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { moveItem, parseSnippet, Snippet } from '../terminal/snippets'

export class SnippetNode {
    constructor (readonly index: number, readonly snippet: Snippet) { }
}

function config (): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION)
}

/** Raw entries of the user setting (invalid ones kept so saving never drops them) */
export function rawSnippets (): unknown[] {
    const v = config().inspect<unknown[]>('snippets')?.globalValue
    return Array.isArray(v) ? v : []
}

export async function writeSnippets (entries: unknown[]): Promise<void> {
    await config().update('snippets', entries.length ? entries : undefined, vscode.ConfigurationTarget.Global)
}

/** Index of a snippet in the setting now (it may have moved since the view was drawn) */
export function findSnippet (node: SnippetNode): number {
    const raw = rawSnippets()
    const same = (i: number): boolean => {
        const s = parseSnippet(raw[i])
        return !!s && s.name === node.snippet.name && s.command === node.snippet.command
    }
    if (same(node.index)) {
        return node.index
    }
    return raw.findIndex((_, i) => same(i))
}

export function snippetSummary (s: Snippet): string {
    return s.hosts?.length ? t('Only: {0}', s.hosts.join(', ')) : s.command.split('\n')[0]
}

const MIME = 'application/vnd.code.tree.dari.snippetview'

export class SnippetTreeProvider implements vscode.TreeDataProvider<SnippetNode>, vscode.TreeDragAndDropController<SnippetNode>, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<void>()
    readonly onDidChangeTreeData = this.changeEmitter.event
    readonly dragMimeTypes = [MIME]
    readonly dropMimeTypes = [MIME]
    private readonly sub: vscode.Disposable

    constructor () {
        this.sub = vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(`${CONFIG_SECTION}.snippets`)) {
                this.changeEmitter.fire()
            }
        })
    }

    getChildren (node?: SnippetNode): SnippetNode[] {
        if (node) {
            return []
        }
        return rawSnippets().map((raw, i) => {
            const s = parseSnippet(raw)
            return s ? new SnippetNode(i, s) : undefined
        }).filter((n): n is SnippetNode => !!n)
    }

    getTreeItem (node: SnippetNode): vscode.TreeItem {
        const s = node.snippet
        const item = new vscode.TreeItem(s.name, vscode.TreeItemCollapsibleState.None)
        item.id = `snippet:${node.index}:${s.name}`
        item.description = snippetSummary(s)
        item.contextValue = 'snippet'
        item.iconPath = new vscode.ThemeIcon('symbol-snippet')
        const tip = new vscode.MarkdownString()
        tip.appendMarkdown(`**${escapeMarkdown(s.name)}**\n\n`)
        if (s.description) {
            tip.appendText(s.description + '\n\n')
        }
        tip.appendCodeblock(s.command, 'shellscript')
        tip.appendText(s.hosts?.length ? t('Only: {0}', s.hosts.join(', ')) : t('All hosts'))
        tip.appendText('\n' + t('Click to run in the SSH terminal'))
        item.tooltip = tip
        item.command = { command: 'dari.runSnippet', title: t('Run snippet'), arguments: [node] }
        return item
    }

    handleDrag (source: readonly SnippetNode[], data: vscode.DataTransfer): void {
        data.set(MIME, new vscode.DataTransferItem(source[0]))
    }

    async handleDrop (target: SnippetNode | undefined, data: vscode.DataTransfer): Promise<void> {
        const dragged = data.get(MIME)?.value as SnippetNode | undefined
        if (!dragged) {
            return
        }
        const from = findSnippet(dragged)
        const raw = rawSnippets()
        const to = target ? findSnippet(target) : raw.length
        if (from < 0 || to < 0 || from === to) {
            return
        }
        await writeSnippets(moveItem(raw, from, to))
    }

    dispose (): void {
        this.sub.dispose()
        this.changeEmitter.dispose()
    }
}

