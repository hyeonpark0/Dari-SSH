/**
 * Command suggestions in SSH terminals (TERM-31):
 *  - gray text after the cursor while typing: the last command run on this host that starts like
 *    the typed line; Tab or → accepts it, Shift+Tab is the shell's own completion meanwhile
 *    (`dari.terminal.suggest.inline`, `…acceptKey`)
 *  - Ctrl+Space (or **Show Command Suggestions**): a list of this host's history, snippets, common
 *    commands with a description, the server's commands, subcommands, and file names in the
 *    shell's folder
 *
 * History stays on this PC (globalState), per host. Only echoed lines are kept, so passwords
 * typed at a prompt are not. Nothing is installed on the server: commands come from `compgen -c`
 * (or the PATH folders) once per host, file names over SFTP.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, hasControlChars, plainLabel, withTimeout } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { sftpUri } from '../sftp/sftpFileSystem'
import { catalogCommand, commandCatalog } from '../terminal/commandCatalog'
import { snippetsFor } from '../terminal/snippets'
import { SshPseudoterminal, sshPtyFor, SuggestHooks, SuggestOptions } from '../terminal/sshPty'
import { CommandHistory, HistoryEntry } from '../terminal/suggest'
import { CommandContext } from './common'
import type { Register } from './commands'
import { savedSnippets } from './snippetCommands'
import { currentFolder } from './terminalDrop'

const HISTORY_KEY = 'dari.commandHistory'
const SAVE_DELAY_MS = 2000
const MAX_FILES = 200
const MAX_SERVER_COMMANDS = 100
/** Commands of the server: bash's list, else what is in the PATH folders (any POSIX shell) */
const SERVER_COMMANDS = 'if command -v compgen >/dev/null 2>&1; then compgen -c; else IFS=:; for d in $PATH; do ls -1 "$d" 2>/dev/null; done; fi | sort -u | head -n 20000'

function setting<T> (key: string, fallback: T): T {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<T>(`terminal.suggest.${key}`, fallback)
}

export function suggestOptions (): SuggestOptions {
    const accept = setting<string>('acceptKey', 'both')
    return {
        inline: setting('inline', true),
        acceptTab: accept === 'tab' || accept === 'both',
        acceptRight: accept === 'right' || accept === 'both',
        list: setting('ctrlSpace', true),
    }
}

/** Command history per host, kept in globalState and saved a moment after changes */
class HistoryStore {
    private readonly cache = new Map<string, CommandHistory>()
    private readonly dirty = new Set<string>()
    private timer?: ReturnType<typeof setTimeout>

    constructor (private readonly memento: vscode.Memento) { }

    private size (): number {
        return Math.max(10, Math.min(10000, setting('historySize', 500)))
    }

    private stored (): Record<string, HistoryEntry[]> {
        return this.memento.get<Record<string, HistoryEntry[]>>(HISTORY_KEY, {})
    }

    get (hostId: string): CommandHistory {
        let h = this.cache.get(hostId)
        if (!h) {
            h = new CommandHistory(this.stored()[hostId] ?? [], this.size())
            this.cache.set(hostId, h)
        }
        return h
    }

    add (hostId: string, line: string): void {
        this.get(hostId).add(line)
        this.dirty.add(hostId)
        if (!this.timer) {
            this.timer = setTimeout(() => void this.save(), SAVE_DELAY_MS)
        }
    }

    hostIds (): string[] {
        const ids = new Set([...Object.keys(this.stored()), ...[...this.cache.entries()].filter(([, h]) => h.size).map(([id]) => id)])
        return [...ids].filter(id => this.get(id).size > 0)
    }

    async save (): Promise<void> {
        this.timer = undefined
        if (!this.dirty.size) {
            return
        }
        const all = { ...this.stored() }
        for (const id of this.dirty) {
            all[id] = this.get(id).entries()
        }
        this.dirty.clear()
        await this.memento.update(HISTORY_KEY, all)
    }

    /** Forgets the history of one host, or of all; returns how many commands were removed */
    async clear (hostId?: string): Promise<number> {
        const all = { ...this.stored() }
        const ids = hostId ? [hostId] : this.hostIds()
        let n = 0
        for (const id of ids) {
            n += this.get(id).size
            this.cache.set(id, new CommandHistory([], this.size()))
            this.dirty.delete(id)
            delete all[id]
        }
        await this.memento.update(HISTORY_KEY, hostId ? all : {})
        return n
    }
}

let history: HistoryStore | undefined

/** Called once on activation with the extension's globalState */
export function initCommandHistory (memento: vscode.Memento): vscode.Disposable {
    history = new HistoryStore(memento)
    return new vscode.Disposable(() => void history?.save())
}

function historyOf (hostId: string): CommandHistory {
    if (!history) {
        throw new Error('command history not initialized')
    }
    return history.get(hostId)
}

/** The pty's suggestion hooks */
export function suggestHooks (ctx: CommandContext): SuggestHooks {
    return {
        options: () => suggestOptions(),
        inline: (pty, line) => (history ? historyOf(pty.profile.id).inline(line) : undefined),
        record: (pty, line) => {
            if (history && setting('history', true)) {
                history.add(pty.profile.id, line)
            }
        },
        openList: pty => void showSuggestions(ctx, pty).catch(e => ctx.logger.error(`suggestions: ${errorMessage(e)}`)),
    }
}

// ---- the list ----------------------------------------------------------------------------------

type Kind = 'line' | 'word' | 'snippet'

export interface SuggestItem extends vscode.QuickPickItem {
    source: Kind
    /** What is typed (a whole line, one word, or the snippet's name) */
    value: string
    /** Typed after the value (a space after a command name) */
    after?: string
}

const serverCommands = new Map<string, Promise<string[]>>()

function commandsOnServer (pty: SshPseudoterminal): Promise<string[]> {
    const conn = pty.connection
    if (!conn || conn.state !== 'connected') {
        return Promise.resolve([])
    }
    const key = pty.profile.id
    let cached = serverCommands.get(key)
    if (!cached) {
        cached = withTimeout(conn.exec(SERVER_COMMANDS, { maxBytes: 1024 * 1024 }), 8000)
            .then(r => r.stdout.toString('utf8').split('\n').map(s => s.trim()).filter(s => /^[\w.+@-]+$/.test(s)))
            .catch(() => {
                serverCommands.delete(key)
                return []
            })
        serverCommands.set(key, cached)
    }
    return cached
}

async function filesFor (ctx: CommandContext, pty: SshPseudoterminal, word: string): Promise<SuggestItem[]> {
    const slash = word.lastIndexOf('/')
    const dirPart = slash >= 0 ? word.slice(0, slash + 1) : ''
    const base = word.slice(slash + 1)
    let dir: string | undefined
    if (dirPart.startsWith('/')) {
        dir = dirPart
    } else if (dirPart.startsWith('~')) {
        const home = await withTimeout(Promise.resolve(ctx.fs.homeDirectory(pty.profile.id)), 4000).catch(() => undefined)
        dir = home ? posixPath.join(home, dirPart.slice(1)) : undefined
    } else {
        const cwd = await currentFolder(ctx, pty)
        dir = cwd ? posixPath.join(cwd, dirPart) : undefined
    }
    if (!dir) {
        return []
    }
    let entries: [string, vscode.FileType][]
    try {
        entries = await withTimeout(Promise.resolve(ctx.fs.readDirectory(sftpUri(pty.profile.id, dir))), 5000)
    } catch {
        return []
    }
    return entries
        // SEC-16: a name with control characters would act as keystrokes when typed
        .filter(([name]) => name.startsWith(base) && (!name.startsWith('.') || base.startsWith('.')) && !hasControlChars(name))
        .sort((a, b) => (a[1] & vscode.FileType.Directory ? 0 : 1) - (b[1] & vscode.FileType.Directory ? 0 : 1) || a[0].localeCompare(b[0]))
        .slice(0, MAX_FILES)
        .map(([name, type]) => {
            const folder = !!(type & vscode.FileType.Directory)
            return {
                source: 'word' as const,
                value: dirPart + name + (folder ? '/' : ''),
                after: folder ? '' : ' ',
                label: `$(${folder ? 'folder' : 'file'}) ${plainLabel(`${dirPart}${name}${folder ? '/' : ''}`)}`,
                description: folder ? t('folder on the server') : t('file on the server'),
            }
        })
}

/** Suggestions for what is typed in `pty` now (the list, before the user narrows it down) */
export async function suggestionsFor (ctx: CommandContext, pty: SshPseudoterminal): Promise<SuggestItem[]> {
    const typed = pty.typedLine
    const line = typed.certain ? typed.text : ''
    const word = typed.certain ? typed.word : ''
    const words = line.trimStart().split(/\s+/)
    const commandName = !line.trim() || words.length === 1
    const items: SuggestItem[] = []
    const seen = new Set<string>()
    const push = (item: SuggestItem): void => {
        const key = `${item.source}:${item.value}`
        if (!seen.has(key)) {
            seen.add(key)
            items.push(item)
        }
    }

    if (history) {
        for (const e of historyOf(pty.profile.id).matching(line.trim() ? line.trimStart() : '', 30)) {
            push({ source: 'line', value: e.cmd, label: `$(history) ${plainLabel(e.cmd)}`, description: t('history, {0} time(s)', e.count) })
        }
    }
    const needle = word.toLowerCase()
    for (const s of snippetsFor(savedSnippets(), pty.profile)) {
        if (!needle || s.name.toLowerCase().includes(needle) || s.command.toLowerCase().includes(needle)) {
            push({ source: 'snippet', value: s.name, label: `$(symbol-snippet) ${s.name}`, description: s.command, detail: s.description })
        }
    }
    if (commandName) {
        const catalog = commandCatalog()
        for (const c of catalog) {
            if (c.name.startsWith(word)) {
                push({ source: 'word', value: c.name, after: ' ', label: `$(terminal) ${c.name}`, description: c.description })
            }
        }
        if (word) {
            const known = new Set(catalog.map(c => c.name))
            for (const name of (await commandsOnServer(pty)).filter(n => n.startsWith(word) && !known.has(n)).slice(0, MAX_SERVER_COMMANDS)) {
                push({ source: 'word', value: name, after: ' ', label: `$(terminal) ${name}`, description: t('command on the server') })
            }
        }
    } else {
        const sub = words.length === 2 ? catalogCommand(words[0])?.sub : undefined
        for (const s of sub?.filter(x => x.startsWith(word)) ?? []) {
            push({ source: 'word', value: s, after: ' ', label: `$(symbol-method) ${s}`, description: t('{0} subcommand', words[0]) })
        }
        for (const f of await filesFor(ctx, pty, word)) {
            push(f)
        }
    }
    return items
}

/** Types the chosen suggestion into the terminal */
export async function applySuggestion (pty: SshPseudoterminal, item: SuggestItem): Promise<void> {
    const typed = pty.typedLine
    const chars = (s: string): number => [...s].length
    if (item.source === 'snippet') {
        if (typed.certain && typed.text) {
            pty.typeSuggestion(chars(typed.text), '')
        }
        await vscode.commands.executeCommand('dari.runSnippet', { name: item.value, broadcast: false })
        return
    }
    const text = item.value + (item.after ?? '')
    if (!typed.certain) {
        pty.typeSuggestion(0, text)
        return
    }
    const current = item.source === 'line' ? typed.text : typed.word
    if (text.startsWith(current)) {
        pty.typeSuggestion(0, text.slice(current.length))
    } else {
        pty.typeSuggestion(chars(current), text)
    }
}

async function showSuggestions (ctx: CommandContext, pty: SshPseudoterminal): Promise<void> {
    const typed = pty.typedLine
    const qp = vscode.window.createQuickPick<SuggestItem>()
    qp.title = t('SSH: suggestions for {0}', pty.profile.name)
    qp.placeholder = !typed.certain
        ? t('The shell changed the line: the choice is typed at the cursor')
        : typed.text
            ? t('Typed: {0} — pick to complete it, or type to narrow the list', typed.text)
            : t('Pick a command, or type to narrow the list')
    qp.matchOnDescription = true
    qp.busy = true
    qp.show()
    const done = new Promise<SuggestItem | undefined>(resolve => {
        qp.onDidAccept(() => {
            resolve(qp.selectedItems[0])
            qp.hide()
        })
        qp.onDidHide(() => resolve(undefined))
    })
    void suggestionsFor(ctx, pty).then(items => {
        qp.items = items.length ? items : []
        qp.busy = false
        if (!items.length) {
            qp.placeholder = t('No suggestions for {0}', typed.text || '…')
        }
    })
    const pick = await done
    qp.dispose()
    vscode.window.terminals.find(term => sshPtyFor(term) === pty)?.show(false)
    if (pick) {
        await applySuggestion(pty, pick)
    }
}

function activeSshPty (): SshPseudoterminal {
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error(t('Not an SSH terminal'))
    }
    return pty
}

async function clearHistory (ctx: CommandContext, arg: unknown): Promise<number> {
    if (!history) {
        return 0
    }
    const a = (arg ?? {}) as { hostId?: unknown, all?: unknown }
    if (typeof a.hostId === 'string' || a.all === true) {
        return history.clear(typeof a.hostId === 'string' ? a.hostId : undefined)
    }
    const ids = new Set(history.hostIds())
    if (!ids.size) {
        void vscode.window.showInformationMessage(t('SSH: there is no command history.'))
        return 0
    }
    const all = t('All hosts')
    const pick = await vscode.window.showQuickPick([all, ...[...ids].map(id => ctx.store.get(id)?.name ?? id)], { title: t('SSH: clear the command history of…') })
    if (!pick) {
        return 0
    }
    const hostId = pick === all ? undefined : [...ids].find(id => (ctx.store.get(id)?.name ?? id) === pick)
    const n = await history.clear(hostId)
    void vscode.window.showInformationMessage(t('SSH: {0} command(s) removed from the history.', n))
    return n
}

export function registerSuggestCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('terminalSuggest', t('Show command suggestions'), async (arg: unknown) => {
            const a = (arg ?? {}) as { list?: unknown, choose?: unknown, history?: unknown }
            if (typeof a.history === 'string') {
                return historyOf(a.history).entries()
            }
            const pty = activeSshPty()
            if (a.list === true || typeof a.choose === 'string') {
                const items = await suggestionsFor(ctx, pty)
                if (typeof a.choose === 'string') {
                    const item = items.find(i => i.value === a.choose)
                    if (item) {
                        await applySuggestion(pty, item)
                    }
                    return !!item
                }
                return items.map(i => ({ kind: i.source, value: i.value, description: i.description }))
            }
            await showSuggestions(ctx, pty)
            return undefined
        }),
        reg('terminalToggleSuggest', t('Turn gray suggestions on/off'), async (arg: unknown) => {
            const wanted = (arg as { enabled?: unknown } | undefined)?.enabled
            const next = typeof wanted === 'boolean' ? wanted : !setting('inline', true)
            await vscode.workspace.getConfiguration(CONFIG_SECTION).update('terminal.suggest.inline', next, vscode.ConfigurationTarget.Global)
            if (typeof wanted !== 'boolean') {
                void vscode.window.showInformationMessage(next
                    ? t('SSH: gray suggestions are on: commands you ran before show after the cursor; Tab or → accepts.')
                    : t('SSH: gray suggestions are off.'))
            }
            return { inline: next }
        }),
        reg('clearCommandHistory', t('Clear command history'), (arg: unknown) => clearHistory(ctx, arg)),
    ]
}
