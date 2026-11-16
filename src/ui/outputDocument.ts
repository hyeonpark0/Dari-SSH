/**
 * Read-only editor tabs for command output (systemctl status, unit files, docker inspect): unlike
 * an untitled document they are not "dirty", so closing them never asks to save.
 */
import * as vscode from 'vscode'

const SCHEME = 'dari-output'
const contents = new Map<string, string>()
const changes = new vscode.EventEmitter<vscode.Uri>()
let counter = 0

export function registerOutputDocuments (): vscode.Disposable {
    return vscode.Disposable.from(
        changes,
        vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
            onDidChange: changes.event,
            provideTextDocumentContent: uri => contents.get(uri.toString()) ?? '',
        }),
        vscode.workspace.onDidCloseTextDocument(doc => {
            if (doc.uri.scheme === SCHEME) {
                contents.delete(doc.uri.toString())
            }
        }),
    )
}

/** `title` is the tab title; `language` picks the highlighting (log, ini, json…) */
export async function showOutput (title: string, content: string, language: string): Promise<vscode.TextEditor> {
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${title.replace(/[/\\]/g, '∕')}`, query: String(++counter) })
    contents.set(uri.toString(), content)
    const doc = await vscode.languages.setTextDocumentLanguage(await vscode.workspace.openTextDocument(uri), language)
    return vscode.window.showTextDocument(doc, { preview: true })
}

/** Replaces the text of a tab opened by `showOutput` (e.g. a refreshed report) */
export function updateOutput (uri: vscode.Uri, content: string): void {
    contents.set(uri.toString(), content)
    changes.fire(uri)
}
