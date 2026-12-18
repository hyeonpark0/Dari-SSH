/**
 * Snippet commands: run (from the Snippets view, the palette or the terminal tab menu), add / edit
 * in a form, delete. Snippets live in the user setting `dari.snippets`.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { testOnly } from '../core/unattended'
import { describeProfile, HostProfile } from '../config/profile'
import { fillPlaceholders, parseSnippets, Snippet, snippetMatches, snippetsFor, snippetToSetting } from '../terminal/snippets'
import { openSshTerminal, SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import { asTypedInput } from '../terminal/broadcast'
import { snippetTargets } from './broadcast'
import { CommandContext } from './common'
import { askPlaceholderValues } from './placeholderPrompts'
import type { Register } from './commands'
import { deleteSnippet, openSnippetEditor } from './snippetEditor'
import { rawSnippets, SnippetNode, writeSnippets } from './snippetView'

/** Only user settings: a workspace must not be able to inject commands into SSH terminals */
export function savedSnippets (): Snippet[] {
    return parseSnippets(rawSnippets())
}

interface TargetPick extends vscode.QuickPickItem {
    terminal?: vscode.Terminal
    profile?: HostProfile
}

/**
 * Where to run: the active SSH terminal; else the only open one; else ask — open SSH terminals first,
 * then the hosts the snippet is meant for (a new terminal).
 */
async function chooseTerminal (ctx: CommandContext, snippet: Snippet): Promise<vscode.Terminal | undefined> {
    const active = vscode.window.activeTerminal
    if (sshPtyFor(active)) {
        return active
    }
    const open = vscode.window.terminals.filter(term => sshPtyFor(term))
    if (open.length === 1) {
        return open[0]
    }
    const hosts = ctx.store.all().filter(h => snippetMatches(snippet, h))
    const items: TargetPick[] = []
    if (open.length) {
        items.push({ label: t('Open SSH terminals'), kind: vscode.QuickPickItemKind.Separator })
        items.push(...open.map(term => ({ label: `$(terminal) ${term.name}`, description: describeProfile((sshPtyFor(term) as SshPseudoterminal).profile), terminal: term })))
    }
    items.push({ label: t('New terminal on'), kind: vscode.QuickPickItemKind.Separator })
    items.push(...hosts.map(h => ({ label: `$(vm) ${h.name}`, description: describeProfile(h), detail: h.group, profile: h })))
    const pick = await vscode.window.showQuickPick(items, { title: t('SSH: Run "{0}" in', snippet.name), placeHolder: t('Pick a terminal or a host') })
    if (pick?.terminal) {
        return pick.terminal
    }
    if (pick?.profile) {
        void ctx.recent.add(pick.profile.id)
        return openSshTerminal(pick.profile, ctx.manager, ctx.logger)
    }
    return undefined
}

async function pickSnippet (): Promise<Snippet | undefined> {
    const all = savedSnippets()
    if (!all.length) {
        const add = t('Add snippet')
        if (await vscode.window.showInformationMessage(t('SSH: no snippets yet. Save commands you use often and run them in any SSH terminal.'), add) === add) {
            await vscode.commands.executeCommand('dari.addSnippet')
        }
        return undefined
    }
    const pty = sshPtyFor(vscode.window.activeTerminal)
    const items = snippetsFor(all, pty?.profile).map(s => ({ label: `$(symbol-snippet) ${s.name}`, description: s.description, detail: s.command, snippet: s }))
    const pick = await vscode.window.showQuickPick(items, {
        title: pty ? t('SSH: Run snippet in {0}', pty.profile.name) : t('SSH: Run snippet'),
        placeHolder: t('Snippet to run'), matchOnDescription: true, matchOnDetail: true,
    })
    return pick?.snippet
}

/** The snippet of a Snippets view node or of `{ name }`; nothing given: asks. Throws for an unknown name. */
async function snippetFromArg (arg: unknown): Promise<Snippet | undefined> {
    if (arg instanceof SnippetNode) {
        return arg.snippet
    }
    const name = (arg as { name?: unknown } | undefined)?.name
    if (typeof name !== 'string') {
        return pickSnippet()
    }
    const snippet = savedSnippets().find(s => s.name === name)
    if (!snippet) {
        throw new Error(t('No snippet named "{0}"', name))
    }
    return snippet
}

/** `broadcast` of the argument for snippetTargets: false stays false, true only in test mode, else ask */
function broadcastChoice (arg: unknown, testMode: boolean): boolean | undefined {
    const broadcast = (arg as { broadcast?: unknown } | undefined)?.broadcast
    if (broadcast === false) {
        return false
    }
    if (broadcast === true) {
        return testOnly<boolean | undefined>(testMode, true, undefined)
    }
    return undefined
}

/**
 * arg: a node of the Snippets view, `{ name, broadcast? }` (keybindings), or nothing (pick one).
 * `broadcast`: true/false runs it in all broadcasting terminals / only the chosen one; unset asks.
 * SEC-26: `broadcast: true` asks too outside test mode; `false` (only the chosen terminal) always works.
 */
async function runSnippet (ctx: CommandContext, arg: unknown): Promise<void> {
    const snippet = await snippetFromArg(arg)
    if (!snippet) {
        return
    }
    const values = await askPlaceholderValues(snippet.command, snippet.name, true)
    if (!values) {
        return
    }
    const terminal = await chooseTerminal(ctx, snippet)
    if (!terminal) {
        return
    }
    terminal.show()
    const text = fillPlaceholders(snippet.command, values)
    const pty = sshPtyFor(terminal)
    if (!pty) {
        terminal.sendText(text, snippet.enter !== false)
        return
    }
    const targets = await snippetTargets(pty, snippet.name, broadcastChoice(arg, ctx.testMode))
    // Like terminal.sendText, but as the extension's own input: broadcast input does not mirror it.
    // Typed input waits in the terminal until the shell is open
    for (const p of targets ?? []) {
        p.handleInput(asTypedInput(text, snippet.enter !== false), false)
    }
}

export function registerSnippetCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('runSnippet', t('Run snippet'), arg => runSnippet(ctx, arg)),
        reg('addSnippet', t('Add snippet'), () => openSnippetEditor(ctx)),
        reg('editSnippet', t('Edit snippet'), arg => {
            if (arg instanceof SnippetNode) {
                openSnippetEditor(ctx, arg)
            }
        }),
        reg('deleteSnippet', t('Delete snippet'), async arg => {
            if (arg instanceof SnippetNode) {
                await deleteSnippet(arg)
            }
        }),
        reg('duplicateSnippet', t('Duplicate snippet'), async arg => {
            if (arg instanceof SnippetNode) {
                const raw = rawSnippets()
                raw.push(snippetToSetting({ ...arg.snippet, name: t('{0} (copy)', arg.snippet.name) }))
                await writeSnippets(raw)
            }
        }),
    ]
}
