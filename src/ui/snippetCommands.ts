/**
 * "Run Snippet…" / "Add Snippet…": saved commands for SSH terminals (`dari.snippets`).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { CONFIG_SECTION } from '../config/profileStore'
import { fillPlaceholders, parseSnippets, placeholders, Snippet, snippetsFor } from '../terminal/snippets'
import { openSshTerminal, sshPtyFor } from '../terminal/sshPty'
import { CommandContext, pickHost } from './common'
import type { Register } from './commands'

function config (): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION)
}

/** Only user settings: a workspace must not be able to inject commands into SSH terminals */
function savedSnippets (): Snippet[] {
    return parseSnippets(config().inspect('snippets')?.globalValue)
}

async function runSnippet (ctx: CommandContext): Promise<void> {
    let terminal = vscode.window.activeTerminal
    const pty = sshPtyFor(terminal)
    const all = savedSnippets()
    if (!all.length) {
        const add = t('Add snippet')
        if (await vscode.window.showInformationMessage(t('SSH: no snippets yet. Save commands you use often and run them in any SSH terminal.'), add) === add) {
            await addSnippet()
        }
        return
    }
    const forHost = snippetsFor(all, pty?.profile)
    const edit = { iconPath: new vscode.ThemeIcon('settings-gear'), tooltip: t('Edit in settings.json') }
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { snippet: Snippet }>()
    qp.title = pty ? t('SSH: Run snippet in {0}', pty.profile.name) : t('SSH: Run snippet')
    qp.placeholder = t('Snippet to run')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    qp.items = forHost.map(s => ({ label: s.name, description: s.description, detail: s.command, snippet: s, buttons: [edit] }))
    const snippet = await new Promise<Snippet | undefined>(resolve => {
        qp.onDidAccept(() => {
            resolve(qp.selectedItems[0]?.snippet)
            qp.hide()
        })
        qp.onDidTriggerItemButton(() => {
            resolve(undefined)
            qp.hide()
            void vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: `${CONFIG_SECTION}.snippets` } })
        })
        qp.onDidHide(() => {
            resolve(undefined)
            qp.dispose()
        })
        qp.show()
    })
    if (!snippet) {
        return
    }
    const values: Record<string, string> = {}
    for (const p of placeholders(snippet.command)) {
        const v = await vscode.window.showInputBox({ title: snippet.name, prompt: p.label, value: p.default, ignoreFocusOut: true })
        if (v === undefined) {
            return
        }
        values[p.label] = v
    }
    if (!pty || !terminal) {
        const profile = await pickHost(ctx, t('SSH: Run "{0}" on', snippet.name), { allowQuick: true })
        if (!profile) {
            return
        }
        terminal = openSshTerminal(profile, ctx.manager, ctx.logger)
    }
    terminal.show()
    // Typed input waits in the terminal until the shell is open
    terminal.sendText(fillPlaceholders(snippet.command, values), snippet.enter !== false)
}

async function addSnippet (initial?: string): Promise<void> {
    const command = await vscode.window.showInputBox({
        title: t('SSH: Add snippet'),
        prompt: t('Command. {{name}} or {{name:default}} asks for a value each time'),
        value: initial,
        placeHolder: 'tail -f {{log file:/var/log/syslog}}',
        ignoreFocusOut: true,
        validateInput: v => (v.trim() ? undefined : t('Enter a command')),
    })
    if (command === undefined) {
        return
    }
    const name = await vscode.window.showInputBox({
        title: t('SSH: Add snippet'), prompt: t('Name'), value: command.trim().split(/\s+/).slice(0, 3).join(' '), ignoreFocusOut: true,
        validateInput: v => (v.trim() ? undefined : t('Enter a name')),
    })
    if (name === undefined) {
        return
    }
    const raw = config().inspect<unknown[]>('snippets')?.globalValue
    await config().update('snippets', [...(Array.isArray(raw) ? raw : []), { name: name.trim(), command }], vscode.ConfigurationTarget.Global)
    void vscode.window.showInformationMessage(t('SSH: snippet "{0}" saved.', name.trim()))
}

export function registerSnippetCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('runSnippet', t('Run snippet'), () => runSnippet(ctx)),
        reg('addSnippet', t('Add snippet'), () => addSnippet()),
    ]
}
