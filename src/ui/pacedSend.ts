/**
 * TERM-29: paced send — Send Text File to Terminal and Paste Slowly type text into an SSH terminal
 * line by line (settings `dari.terminal.send.*`), with a progress notification that can cancel.
 * src/terminal/pacedSend.ts does the pacing; the text goes in like a snippet's (handleInput with
 * mirror false: typed into this terminal only, never into a broadcast group).
 *
 * SEC-26: text or a file given as a command argument is typed without asking only in test mode;
 * otherwise a dialog shows the start of it first (a keybinding and another extension look the same).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { mustConfirm } from '../core/unattended'
import { CONFIG_SECTION } from '../config/profileStore'
import { compilePrompt, estimateMs, PacedSender, PacedSendResult, PacedSendSettings, splitLines } from '../terminal/pacedSend'
import { SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import { CommandContext } from './common'
import type { Register } from './commands'

const SENDING_CONTEXT_KEY = 'dari.pacedSending'

/** Senders running now, one per terminal */
const running = new Map<SshPseudoterminal, PacedSender>()

function setting (key: string, fallback: number, min: number, max: number): number {
    const v = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>(`terminal.send.${key}`, fallback)
    return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback
}

/** Throws a SyntaxError when waitForPrompt is not a valid regular expression */
function readSettings (): PacedSendSettings {
    return {
        lineDelayMs: setting('lineDelayMs', 50, 0, 60_000),
        charDelayMs: setting('charDelayMs', 0, 0, 10_000),
        prompt: compilePrompt(vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('terminal.send.waitForPrompt', '')),
        promptTimeoutMs: setting('promptTimeoutMs', 5000, 100, 600_000),
    }
}

function updateContext (): void {
    void vscode.commands.executeCommand('setContext', SENDING_CONTEXT_KEY, running.size > 0)
}

function isTerminal (arg: unknown): arg is vscode.Terminal {
    return vscode.window.terminals.includes(arg as vscode.Terminal)
}

interface TerminalPick extends vscode.QuickPickItem {
    terminal: vscode.Terminal
}

/** The given SSH terminal; else the active one; else the only connected one; else ask */
async function chooseTerminal (given: unknown): Promise<vscode.Terminal | undefined> {
    for (const term of [given, vscode.window.activeTerminal]) {
        if (isTerminal(term) && sshPtyFor(term)) {
            return term
        }
    }
    const open = vscode.window.terminals.filter(term => sshPtyFor(term)?.isOpen)
    if (open.length <= 1) {
        if (!open.length) {
            void vscode.window.showWarningMessage(t('SSH: open an SSH terminal first.'))
        }
        return open[0]
    }
    const items: TerminalPick[] = open.map(term => ({ label: `$(terminal) ${term.name}`, terminal: term }))
    const pick = await vscode.window.showQuickPick(items, { title: t('SSH: Send text to'), placeHolder: t('Pick an SSH terminal') })
    return pick?.terminal
}

function duration (ms: number): string {
    const s = Math.ceil(ms / 1000)
    return s < 120 ? t('about {0} seconds', s) : t('about {0} minutes', Math.ceil(s / 60))
}

const PREVIEW_LINES = 10
const PREVIEW_WIDTH = 120

/** The first lines of `text`, for the confirmation */
function preview (lines: string[]): string {
    const shown = lines.slice(0, PREVIEW_LINES).map(l => (l.length > PREVIEW_WIDTH ? l.slice(0, PREVIEW_WIDTH) + '…' : l))
    return (lines.length > PREVIEW_LINES ? [...shown, t('… and {0} more lines', lines.length - PREVIEW_LINES)] : shown).join('\n')
}

/**
 * The questions before sending: the text came from a command argument (SEC-26), or it is large;
 * false when the user did not go on
 */
async function confirmSend (
    terminal: vscode.Terminal, text: string, lines: string[], what: string, settings: PacedSendSettings, ask: boolean,
): Promise<boolean> {
    const kb = Math.ceil(Buffer.byteLength(text) / 1024)
    if (ask) {
        const go = t('Type It')
        const answer = await vscode.window.showWarningMessage(
            t('SSH: type {0} ({1} lines) into {2}?', what, lines.length, terminal.name),
            { modal: true, detail: t('Another extension or a keybinding asked for this. Each line runs as a command in the shell.') + '\n\n' + preview(lines) }, go)
        if (answer !== go) {
            return false
        }
    }
    if (kb > setting('warnSizeKb', 256, 1, 1024 * 1024)) {
        const go = t('Send')
        const answer = await vscode.window.showWarningMessage(
            t('SSH: {0} is {1} KB ({2} lines) and takes {3} to send. Send it anyway?', what, kb, lines.length, duration(estimateMs(lines, settings))),
            { modal: true }, go)
        if (answer !== go) {
            return false
        }
    }
    return true
}

/** How the sending ended: a status bar message, or a warning when it stopped early */
function reportResult (result: PacedSendResult, terminal: vscode.Terminal, settings: PacedSendSettings): void {
    switch (result.status) {
        case 'done':
            vscode.window.setStatusBarMessage(t('SSH: sent {0} lines to {1}', result.sent, terminal.name), 5000)
            break
        case 'cancelled':
            vscode.window.setStatusBarMessage(t('SSH: sending stopped after {0} of {1} lines', result.sent, result.total), 5000)
            break
        case 'closed':
            void vscode.window.showWarningMessage(t('SSH: sending stopped after {0} of {1} lines: {2} closed or disconnected.', result.sent, result.total, terminal.name))
            break
        case 'timeout': {
            const open = t('Open Settings')
            void vscode.window.showWarningMessage(t('SSH: sending stopped after line {0} of {1}: the prompt did not appear within {2} ms.', result.sent, result.total, settings.promptTimeoutMs), open).then(pick => {
                if (pick === open) {
                    void vscode.commands.executeCommand('workbench.action.openSettings', 'dari.terminal.send')
                }
            })
            break
        }
    }
}

/**
 * Sends `text` to `terminal` with the settings now; undefined when it did not start.
 * `ask`: the text came from a command argument, so show it and ask first (SEC-26).
 */
async function send (terminal: vscode.Terminal, text: string, what: string, ask = false): Promise<PacedSendResult | undefined> {
    const pty = sshPtyFor(terminal)
    if (!pty) {
        return undefined
    }
    if (!pty.isOpen) {
        void vscode.window.showWarningMessage(t('SSH: {0} is not connected.', terminal.name))
        return undefined
    }
    if (running.has(pty)) {
        const stop = t('Stop Sending')
        if (await vscode.window.showWarningMessage(t('SSH: text is already being sent to {0}.', terminal.name), stop) === stop) {
            running.get(pty)?.cancel()
        }
        return undefined
    }
    let settings: PacedSendSettings
    try {
        settings = readSettings()
    } catch (e) {
        void vscode.window.showErrorMessage(t('SSH: dari.terminal.send.waitForPrompt is not a valid regular expression: {0}', e instanceof Error ? e.message : String(e)))
        return undefined
    }
    const lines = splitLines(text)
    if (!await confirmSend(terminal, text, lines, what, settings, ask)) {
        return undefined
    }

    const sender = new PacedSender(lines, settings, { write: data => pty.handleInput(data, false), isOpen: () => pty.isOpen })
    running.set(pty, sender)
    updateContext()
    const subs = [
        pty.onDidWrite(data => {
            sender.feedOutput(data)
            if (!pty.isOpen) {
                sender.cancel('closed')
            }
        }),
        vscode.window.onDidCloseTerminal(term => {
            if (term === terminal) {
                sender.cancel('closed')
            }
        }),
    ]
    terminal.show()
    let result: PacedSendResult
    try {
        result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('SSH: sending {0} to {1}', what, terminal.name), cancellable: true }, (progress, token) => {
            token.onCancellationRequested(() => sender.cancel())
            progress.report({ message: t('{0} / {1} lines', 0, lines.length) })
            sender.onProgress = (sent, total) => progress.report({ increment: 100 / total, message: t('{0} / {1} lines', sent, total) })
            return sender.run()
        })
    } finally {
        subs.forEach(s => s.dispose())
        running.delete(pty)
        updateContext()
    }
    reportResult(result, terminal, settings)
    return result
}

interface SendArgs {
    /** File to send (Send Text File) */
    path?: string
    /** Text to send instead of the clipboard or selection (Paste Slowly) */
    text?: string
    terminal?: vscode.Terminal
}

function args (arg: unknown): SendArgs {
    return arg && typeof arg === 'object' && !isTerminal(arg) && !(arg instanceof vscode.Uri) ? arg as SendArgs : {}
}

/** arg: a Uri, `{ path, terminal? }` (keybindings, tests), or nothing (pick a file) */
async function sendFile (ctx: CommandContext, arg: unknown): Promise<PacedSendResult | undefined> {
    const a = args(arg)
    let uri = arg instanceof vscode.Uri ? arg : typeof a.path === 'string' ? vscode.Uri.file(a.path) : undefined
    const ask = uri !== undefined && mustConfirm(ctx.testMode, false)
    if (!uri) {
        const picked = await vscode.window.showOpenDialog({ title: t('Text file to send to the terminal'), canSelectMany: false, openLabel: t('Send') })
        uri = picked?.[0]
        if (!uri) {
            return undefined
        }
    }
    const terminal = await chooseTerminal(a.terminal ?? arg)
    if (!terminal) {
        return undefined
    }
    const bytes = await vscode.workspace.fs.readFile(uri)
    const name = uri.path.split('/').pop() ?? uri.path
    if (bytes.includes(0)) {
        void vscode.window.showErrorMessage(t('SSH: {0} looks like a binary file. Send it with ZModem (rz) or SFTP instead.', name))
        return undefined
    }
    return send(terminal, new TextDecoder('utf-8').decode(bytes), name, ask)
}

/** The selection of the active editor (all selections, one per line) */
function editorSelection (): string {
    const editor = vscode.window.activeTextEditor
    return editor ? editor.selections.filter(s => !s.isEmpty).map(s => editor.document.getText(s)).join('\n') : ''
}

/**
 * The text to paste: the editor selection or the clipboard (asks when both differ); undefined when
 * the user picked nothing or there is no text
 */
async function resolvePasteText (): Promise<{ text: string, what: string } | undefined> {
    const clipboard = await vscode.env.clipboard.readText()
    const selection = editorSelection()
    let text = selection || clipboard
    let what = selection ? t('the selection') : t('the clipboard')
    if (selection && clipboard && selection !== clipboard) {
        const lines = (s: string): number => splitLines(s).length
        const pick = await vscode.window.showQuickPick([
            { label: `$(clippy) ${t('Clipboard')}`, description: t('{0} lines', lines(clipboard)), text: clipboard, what: t('the clipboard') },
            { label: `$(selection) ${t('Editor selection')}`, description: t('{0} lines', lines(selection)), text: selection, what: t('the selection') },
        ], { title: t('SSH: Paste slowly'), placeHolder: t('Text to send') })
        if (!pick) {
            return undefined
        }
        text = pick.text
        what = pick.what
    }
    if (!text) {
        void vscode.window.showInformationMessage(t('SSH: the clipboard is empty and no text is selected in the editor.'))
        return undefined
    }
    return { text, what }
}

/** arg: `{ text, terminal? }` (keybindings, tests), or nothing (the clipboard or the editor selection) */
async function pasteSlowly (ctx: CommandContext, arg: unknown): Promise<PacedSendResult | undefined> {
    const a = args(arg)
    const given = typeof a.text === 'string' ? a.text : undefined
    const ask = given !== undefined && mustConfirm(ctx.testMode, false)
    const source = given !== undefined ? { text: given, what: t('the text') } : await resolvePasteText()
    if (!source) {
        return undefined
    }
    const terminal = await chooseTerminal(a.terminal ?? arg)
    return terminal ? send(terminal, source.text, source.what, ask) : undefined
}

/** Stops sending to the active terminal, or everywhere when it is not sending; returns how many stopped */
function stopSending (): number {
    const pty = sshPtyFor(vscode.window.activeTerminal)
    const senders = pty && running.has(pty) ? [running.get(pty) as PacedSender] : [...running.values()]
    senders.forEach(s => s.cancel())
    return senders.length
}

export function registerPacedSendCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('terminalSendFile', t('Send text file to terminal'), arg => sendFile(ctx, arg)),
        reg('terminalPasteSlowly', t('Paste slowly'), arg => pasteSlowly(ctx, arg)),
        reg('terminalSendStop', t('Stop sending text'), stopSending),
        { dispose: () => [...running.values()].forEach(s => s.cancel('closed')) },
    ]
}
