/**
 * Asks the values of a command's placeholders, shared by "Run snippet" and "Run Command on Hosts…".
 */
import * as vscode from 'vscode'
import { placeholders } from '../terminal/snippets'

/**
 * One input box per placeholder (its label as prompt, its default as value); undefined when one is
 * cancelled. `numbered`: with more than one placeholder the title gets "(i/n)".
 */
export async function askPlaceholderValues (command: string, title: string, numbered = false): Promise<Record<string, string> | undefined> {
    const values: Record<string, string> = {}
    const asked = placeholders(command)
    for (const [i, p] of asked.entries()) {
        const v = await vscode.window.showInputBox({
            title: numbered && asked.length > 1 ? `${title} (${i + 1}/${asked.length})` : title,
            prompt: p.label, value: p.default, ignoreFocusOut: true,
        })
        if (v === undefined) {
            return undefined
        }
        values[p.label] = v
    }
    return values
}
