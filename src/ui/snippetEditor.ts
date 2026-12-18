/**
 * Snippet form: name, command (with a live list of the values that will be asked), Enter or not,
 * which hosts, description. Same page as the host editor (media/formEditor.js).
 */
import * as crypto from 'crypto'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { allGroups } from '../config/groupMove'
import { Snippet, snippetToSetting } from '../terminal/snippets'
import { CommandContext } from './common'
import { findSnippet, rawSnippets, SnippetNode, writeSnippets } from './snippetView'

interface SnippetForm {
    name: string
    command: string
    enter: boolean
    scope: 'all' | 'some'
    hosts: string[]
    description: string
}

function toForm (s: Snippet | undefined): SnippetForm {
    return {
        name: s?.name ?? '',
        command: s?.command ?? '',
        enter: s?.enter !== false,
        scope: s?.hosts?.length ? 'some' : 'all',
        hosts: s?.hosts ?? [],
        description: s?.description ?? '',
    }
}

function layout (ctx: CommandContext): unknown[] {
    const hosts = ctx.store.all()
    const groups = allGroups(ctx.store.userHosts(), ctx.store.savedGroups())
    return [{
        id: 'snippet',
        label: t('Snippet'),
        fields: [
            { key: 'name', kind: 'text', label: t('Name'), placeholder: t('e.g. Follow the app log') },
            {
                key: 'command', kind: 'lines', rows: 4, label: t('Command'), placeholder: 'tail -f {{file:/var/log/syslog}}',
                help: t('Typed into the terminal as is. Write {{name}} or {{name:default}} where a value should be asked each time you run it.'),
            },
            { key: 'asked', kind: 'placeholders', source: 'command', label: t('Asked when it runs'), empty: t('(nothing — the command runs as is)'), defaultLabel: t('default') },
            { key: 'enter', kind: 'checkbox', label: t('Press Enter after typing (run it right away)'), help: t('Turn off to only type the command, so you can check or complete it first') },
            {
                key: 'scope', kind: 'select', label: t('Show for'),
                options: [{ value: 'all', label: t('All hosts') }, { value: 'some', label: t('Only the hosts and groups below') }],
            },
            {
                key: 'hosts', kind: 'choices', label: t('Hosts and groups'), showIf: { key: 'scope', equals: 'some' }, empty: t('(no hosts yet)'),
                options: [
                    ...groups.map(g => ({ value: g, label: `📁 ${g}`, detail: t('group, with its sub-groups') })),
                    ...hosts.map(h => ({ value: h.name, label: h.name, detail: h.group })),
                ],
            },
            { key: 'description', kind: 'text', label: t('Description (optional)') },
        ],
    }]
}

function validate (form: SnippetForm): { field: string, message: string }[] {
    const errors: { field: string, message: string }[] = []
    if (!form.name.trim()) {
        errors.push({ field: 'name', message: t('Enter a name') })
    }
    if (!form.command.trim()) {
        errors.push({ field: 'command', message: t('Enter a command') })
    }
    if (form.scope === 'some' && !form.hosts.length) {
        errors.push({ field: 'hosts', message: t('Pick at least one host or group, or choose "All hosts"') })
    }
    return errors
}

/** The snippet the (valid) form describes */
function formToSnippet (form: SnippetForm): Snippet {
    return {
        name: form.name.trim(), command: form.command.replace(/\s+$/, ''), enter: form.enter,
        hosts: form.scope === 'some' ? form.hosts : undefined, description: form.description,
    }
}

/** The setting with the snippet at `index` replaced, or added at the end when `index` < 0 */
function upsertSnippet (raw: unknown[], index: number, snippet: Snippet): unknown[] {
    const entry = snippetToSetting(snippet)
    return index >= 0 ? raw.map((x, i) => i === index ? entry : x) : [...raw, entry]
}

let openPanel: vscode.WebviewPanel | undefined

/** Opens the form for a new snippet (no node) or an existing one. */
export function openSnippetEditor (ctx: CommandContext, node?: SnippetNode, initialCommand?: string): void {
    openPanel?.dispose()
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media')
    const title = node ? t('Snippet: {0}', node.snippet.name) : t('New snippet')
    const panel = vscode.window.createWebviewPanel('dari.snippetEditor', title, vscode.ViewColumn.Active, {
        enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true,
    })
    openPanel = panel
    panel.iconPath = vscode.Uri.joinPath(media, 'ssh.svg')
    const nonce = crypto.randomBytes(16).toString('base64')
    panel.webview.html = `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'formEditor.css'))}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'formEditor.js'))}"></script>
</body>
</html>`

    const send = (m: unknown): Thenable<boolean> => panel.webview.postMessage(m)
    const strings = {
        save: t('Save'), saved: t('Saved'), unsaved: t('Unsaved changes'), revert: t('Revert'),
        fixErrors: t('Fix the marked fields'), add: t('Add'), remove: t('Remove'),
    }
    const initial = node ? node.snippet : initialCommand ? { name: '', command: initialCommand } : undefined
    const actions = node
        ? [{ type: 'run', label: t('Run now') }, { type: 'duplicate', label: t('Duplicate') }, { type: 'delete', label: t('Delete') }, { type: 'openJson', label: t('Edit in settings.json') }]
        : [{ type: 'openJson', label: t('Edit in settings.json') }]
    let current = node
    const sendInit = (form: SnippetForm, fresh: boolean, formTitle: string): void => {
        void send({ type: 'init', fresh, form, layout: layout(ctx), strings, title: formTitle, actions })
    }

    panel.webview.onDidReceiveMessage(async (msg: { type: string, form?: SnippetForm }) => {
        try {
            switch (msg.type) {
                case 'ready':
                case 'revert':
                    sendInit(toForm(current?.snippet ?? initial as Snippet | undefined), msg.type === 'revert', title)
                    return
                case 'save': {
                    const form = msg.form!
                    const errors = validate(form)
                    if (errors.length) {
                        void send({ type: 'errors', errors })
                        return
                    }
                    const snippet = formToSnippet(form)
                    await writeSnippets(upsertSnippet(rawSnippets(), current ? findSnippet(current) : -1, snippet))
                    void vscode.window.showInformationMessage(t('SSH: snippet "{0}" saved. Run it from the Snippets view (click it) or the terminal tab menu.', snippet.name))
                    panel.dispose()
                    return
                }
                case 'run':
                    if (current) {
                        await vscode.commands.executeCommand('dari.runSnippet', current)
                    }
                    return
                case 'duplicate':
                    if (current) {
                        const copy = { ...current.snippet, name: t('{0} (copy)', current.snippet.name) }
                        const raw = rawSnippets()
                        raw.push(snippetToSetting(copy))
                        await writeSnippets(raw)
                        current = new SnippetNode(raw.length - 1, copy)
                        panel.title = t('Snippet: {0}', copy.name)
                        sendInit(toForm(copy), true, copy.name)
                    }
                    return
                case 'delete':
                    if (current && await deleteSnippet(current)) {
                        panel.dispose()
                    }
                    return
                case 'openJson':
                    await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'dari.snippets' } })
                    return
            }
        } catch (e) {
            void send({ type: 'errors', errors: [{ field: '', message: errorMessage(e) }] })
        }
    })
    panel.onDidDispose(() => {
        if (openPanel === panel) {
            openPanel = undefined
        }
    })
}

export async function deleteSnippet (node: SnippetNode): Promise<boolean> {
    const del = t('Delete')
    const pick = await vscode.window.showWarningMessage(t('Delete the snippet "{0}"?', node.snippet.name), { modal: true }, del)
    if (pick !== del) {
        return false
    }
    const raw = rawSnippets()
    const index = findSnippet(node)
    if (index >= 0) {
        raw.splice(index, 1)
        await writeSnippets(raw)
    }
    return true
}
