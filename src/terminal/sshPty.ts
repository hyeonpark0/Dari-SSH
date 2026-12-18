/**
 * VS Code Pseudoterminal backed by an SSH shell channel (TERM-01…22).
 * Replaces Tabby's SSHTabComponent + xterm frontend: VS Code's own terminal renders.
 */
import * as vscode from 'vscode'
import type { ClientChannel } from 'ssh2'
import { Logger } from '../core/log'
import { t } from '../core/l10n'
import { errorMessage, isCancelled, typedCdLine } from '../core/util'
import { describeProfile, HostProfile } from '../config/profile'
import { mapBackspace } from './input'
import { ConnectionManager } from '../ssh/connectionManager'
import { SshConnection } from '../ssh/connection'
import { LoginScriptRunner } from './loginScripts'
import { OscScanner } from './osc'
import { sessionEndAction } from './sessionEnd'
import { SudoPrompt, SudoPromptDetector } from './sudoPrompt'
import { DetectedPort, PortDetector } from './portDetect'
import { inputBroadcast } from './broadcast'
import { ZmodemDetector, ZmodemStart } from './zmodem'
import { CompiledRule, OutputHighlighter } from './highlight'
import { ghostSequence, GHOST_CLEAR, InputLine } from './suggest'
import { noteSequence, ScreenTail } from './screenNote'
import type { ZmodemIo } from './zmodemSession'

/** A ZModem transfer that owns the shell channel while it runs (src/ui/zmodem.ts) */
export interface ZmodemTransfer {
    /** Bytes from the server */
    feed (data: Buffer): void
    /** `notifyServer` false: the channel is gone, don't write the abort sequence */
    cancel (reason?: string, notifyServer?: boolean): void
}

/**
 * Optional services the UI layer plugs in on activation (TERM-15/25/26). The pty itself only reports
 * what happens; asking the user and storing state is done by src/ui/terminalSession.ts.
 */
export interface TerminalHooks {
    /** sudo prints its password prompt; `activity` identifies this moment for typeSecretIfIdle() */
    sudoPrompt?(pty: SshPseudoterminal, prompt: SudoPrompt, activity: number): void
    /** A local web address on the server appeared in the output (first time per port) */
    portDetected?(pty: SshPseudoterminal, port: DetectedPort): void
    /** Every piece of shell output (session logs) */
    output?(pty: SshPseudoterminal, text: string): void
    /** A shell is open (first time or after a reconnect) */
    shellOpened?(pty: SshPseudoterminal): void
    /** The remote shell reported a new current directory (OSC 7) */
    cwdChanged?(pty: SshPseudoterminal, cwd: string): void
    /** Directory to start in for hosts with rememberCwd */
    rememberedCwd?(profile: HostProfile): string | undefined
    /**
     * `sz` / `rz` started in the shell (ZModem). Returns the transfer that gets the channel's bytes
     * until it calls `done` with what the server printed after it, or undefined to show the bytes.
     */
    zmodem?(pty: SshPseudoterminal, start: ZmodemStart, io: ZmodemIo, done: (rest: Buffer) => void): ZmodemTransfer | undefined
    /** Keyword highlighting rules for this terminal's output now (TERM-27); none: show it as it is */
    highlights?(pty: SshPseudoterminal): CompiledRule[] | undefined
    /**
     * Input the user typed or VS Code sent (not the extension's own); true when it was taken as
     * files dropped on the terminal (TERM-30) and must not reach the shell.
     */
    drop?(pty: SshPseudoterminal, data: string): boolean
    /** TERM-31: command suggestions (gray text after the cursor, Ctrl+Space list); none = off */
    suggest?: SuggestHooks
}

export interface SuggestOptions {
    /** Gray text from the history while typing */
    inline: boolean
    acceptTab: boolean
    acceptRight: boolean
    /** Ctrl+Space opens the suggestion list */
    list: boolean
}

export interface SuggestHooks {
    options (pty: SshPseudoterminal): SuggestOptions
    /** The whole command to suggest for the typed line, or undefined */
    inline (pty: SshPseudoterminal, line: string): string | undefined
    /** A line the user ran (echoed by the shell, so not a password) */
    record (pty: SshPseudoterminal, line: string): void
    /** Ctrl+Space */
    openList (pty: SshPseudoterminal): void
}

let hooks: TerminalHooks = {}

export function setTerminalHooks (h: TerminalHooks): void {
    hooks = h
}

const TAG = '\x1b[30;47m SSH \x1b[0m'
const ERR = '\x1b[30;41m X \x1b[0m'

/** AI-09: agent notes kept while the screen can't take them (the oldest go first) */
const MAX_NOTE_LINES = 50

/** Tab or Right arrow takes the gray suggestion text, when the settings allow it */
function isAcceptKey (data: string, o: SuggestOptions): boolean {
    return (data === '\t' && o.acceptTab) || ((data === '\x1b[C' || data === '\x1bOC') && o.acceptRight)
}

export class SshPseudoterminal implements vscode.Pseudoterminal {
    private readonly writeEmitter = new vscode.EventEmitter<string>()
    private readonly closeEmitter = new vscode.EventEmitter<number | void>()
    private readonly nameEmitter = new vscode.EventEmitter<string>()
    readonly onDidWrite = this.writeEmitter.event
    readonly onDidClose = this.closeEmitter.event
    readonly onDidChangeName = this.nameEmitter.event

    private conn?: SshConnection
    private channel?: ClientChannel
    private decoder = new TextDecoder('utf-8')
    private osc = new OscScanner()
    private highlighter = new OutputHighlighter()
    private loginScripts?: LoginScriptRunner
    private dims: vscode.TerminalDimensions = { columns: 80, rows: 24 }
    private pendingInput: string[] = []
    private recentInput = ''
    private phase: 'connecting' | 'open' | 'waiting' | 'ended' | 'closed' = 'connecting'
    private abort?: AbortController
    private _cwd?: string
    /** _cwd came from the shell (OSC 7) since the shell opened, not from the cd we typed */
    private _cwdReported = false
    /** Last window title the shell set (OSC 0 / 2), also when the tab does not show it */
    private _shellTitle?: string
    /** TERM-31: the command line being typed, and the gray text shown after it */
    private input = new InputLine()
    private ghost?: string
    /** AI-09: the line the shell is on, as the screen shows it, and notes waiting to be shown */
    private readonly screenTail = new ScreenTail()
    private notes: string[] = []
    /** A shell has been open in this terminal at least once */
    private wasOpen = false
    /** Automatic reconnect attempts since the shell was last open */
    private reconnectAttempts = 0
    private reconnectTimer?: ReturnType<typeof setTimeout>
    private sudo = new SudoPromptDetector()
    readonly ports = new PortDetector()
    /** Bumped on every input and output, so a stale offer can tell the terminal moved on */
    private activity = 0
    /** Markers shown before the tab name, by owner (broadcast input, notifications), and the dynamic title they go with */
    private readonly namePrefixes = new Map<string, string>()
    private title?: string
    private zmodemDetector = new ZmodemDetector()
    /** A ZModem transfer runs: channel bytes go to it, typing doesn't reach the shell */
    private transfer?: ZmodemTransfer

    constructor (
        readonly profile: HostProfile,
        private readonly manager: ConnectionManager,
        private readonly logger: Logger,
        private readonly initialPath?: string,
    ) { }

    /** Last directory the remote shell reported (OSC 7), or the directory we cd'd into. */
    get cwd (): string | undefined {
        return this._cwd
    }

    /** cwd is what the shell last reported (it follows cd), not only where it started */
    get cwdReported (): boolean {
        return this._cwdReported
    }

    get shellTitle (): string | undefined {
        return this._shellTitle
    }

    /** The command line being typed (TERM-31); `certain` false when the shell changed it in ways not followed */
    get typedLine (): { text: string, word: string, certain: boolean } {
        return { text: this.input.text, word: this.input.word, certain: this.input.certain }
    }

    /** Types a chosen suggestion: `erase` characters before the cursor are deleted first (TERM-31) */
    typeSuggestion (erase: number, text: string): void {
        if (this.phase !== 'open' || this.transfer) {
            return
        }
        this.clearGhost()
        this.typeAsUser('\x7f'.repeat(erase) + text)
    }

    private clearGhost (): void {
        if (this.ghost !== undefined) {
            this.ghost = undefined
            this.write(GHOST_CLEAR)
        }
    }

    /** Gray text after the cursor: the rest of the last command that starts like the typed line */
    private showGhost (): void {
        const s = hooks.suggest
        if (!s || this.phase !== 'open' || this.transfer || this.highlighter.alternateScreen || !this.input.readyForGhost || !s.options(this).inline) {
            return
        }
        const typed = this.input.text
        const full = s.inline(this, typed)
        if (!full || full.length <= typed.length || !full.startsWith(typed)) {
            return
        }
        this.ghost = full.slice(typed.length)
        this.write(ghostSequence(this.ghost))
    }

    /** Keys for the suggestions: Ctrl+Space, and Tab / → / Shift+Tab while gray text shows */
    private suggestKey (data: string): boolean {
        const s = hooks.suggest
        if (!s) {
            return false
        }
        if (data === '\x00') {
            if (!s.options(this).list) {
                return false
            }
            this.clearGhost()
            s.openList(this)
            return true
        }
        if (this.ghost === undefined) {
            return false
        }
        const o = s.options(this)
        if (isAcceptKey(data, o)) {
            const rest = this.ghost
            this.clearGhost()
            this.typeAsUser(rest)
            return true
        }
        if (data === '\x1b[Z' && (o.acceptTab || o.acceptRight)) {
            // Shift+Tab: the shell's own completion while gray text shows
            this.clearGhost()
            this.typeAsUser('\t')
            return true
        }
        return false
    }

    /** Input of the user here: followed for the suggestions, sent to the shell and to the broadcast group */
    private typeAsUser (data: string): void {
        this.trackInput(data, true)
        this.typeIntoShell(data)
        inputBroadcast.input(this, data)
    }

    /** Follows the command line; `byUser` false: typed by the extension or mirrored from another terminal */
    private trackInput (data: string, byUser: boolean): void {
        if (!byUser) {
            this.input.unsure()
            return
        }
        for (const done of this.input.input(data)) {
            if (done.record) {
                hooks.suggest?.record(this, done.line)
            }
        }
    }

    get isOpen (): boolean {
        return this.phase === 'open'
    }

    /** A ZModem transfer (sz / rz) runs in this terminal */
    get transferring (): boolean {
        return !!this.transfer
    }

    /** Cancels the running ZModem transfer (false: none) */
    cancelTransfer (): boolean {
        if (!this.transfer) {
            return false
        }
        this.transfer.cancel()
        return true
    }

    /** User name the current connection logged in with */
    /** The connection the shell runs on (while connected) */
    get connection (): SshConnection | undefined {
        return this.conn
    }

    get loginUser (): string | undefined {
        return this.conn?.username
    }

    /**
     * Types a secret followed by Enter — only if nothing was typed or printed since `activity`
     * (i.e. the prompt the user agreed to answer is still the last thing on screen).
     */
    typeSecretIfIdle (activity: number, secret: string): boolean {
        if (this.phase !== 'open' || !this.channel || this.activity !== activity || this.transfer) {
            return false
        }
        this.sudo.reset()
        this.channel.write(secret + '\r')
        return true
    }

    open (initialDimensions: vscode.TerminalDimensions | undefined): void {
        if (initialDimensions) {
            this.dims = initialDimensions
        }
        void this.start()
    }

    private isClosed (): boolean {
        return this.phase === 'closed'
    }

    private write (s: string): void {
        this.writeEmitter.fire(s)
    }

    /** Shell output on its way to the screen: keyword highlighting (the logs get it as it is) */
    private show (text: string): void {
        if (text) {
            const out = this.highlighter.feed(text, hooks.highlights?.(this))
            this.screenTail.feed(out)
            this.write(out)
        }
    }

    /**
     * AI-09: shows `lines` (dim) above the shell's current line, on this screen only: nothing goes
     * to the shell. Kept until the screen can take them: not during a full-screen program (vim,
     * top), a ZModem transfer, or while the cursor may be inside a line being edited.
     */
    note (lines: string[]): void {
        if (this.isClosed() || !lines.length) {
            return
        }
        this.notes.push(...lines)
        if (this.notes.length > MAX_NOTE_LINES) {
            this.notes.splice(0, this.notes.length - MAX_NOTE_LINES)
        }
        this.flushNotes()
    }

    private flushNotes (): void {
        if (!this.notes.length || this.phase !== 'open' || this.transfer || this.highlighter.alternateScreen) {
            return
        }
        if (this.input.text && !this.input.readyForGhost) {
            return
        }
        const ghost = this.ghost
        this.clearGhost()
        const lines = this.notes.splice(0)
        const current = this.screenTail.line
        this.write(noteSequence(lines, current, this.dims.columns))
        if (current === undefined) {
            // The note ended with a line break: the screen is on an empty line now
            this.screenTail.feed('\n')
        }
        if (ghost !== undefined) {
            this.showGhost()
        }
    }

    private line (s: string): void {
        this.clearGhost()
        this.write(`\r${TAG} ${s.replace(/\r?\n/g, '\r\n      ')}\r\n`)
    }

    private async start (): Promise<void> {
        this.phase = 'connecting'
        this.decoder = new TextDecoder('utf-8')
        this.osc = new OscScanner()
        this.highlighter = new OutputHighlighter()
        this.zmodemDetector = new ZmodemDetector()
        this.abort = new AbortController()

        let conn: SshConnection
        try {
            conn = this.manager.acquire(this.profile)
        } catch (e) {
            this.write(`\r\n${ERR} \x1b[31m${errorMessage(e)}\x1b[0m\r\n`)
            this.onSessionEnd({ cancelled: false })
            return
        }
        this.conn = conn

        const sub = conn.onMessage(m => this.line(m))
        try {
            if (conn.state !== 'connected') {
                this.line(t('Connecting to {0} ({1})…  [Ctrl+C] Cancel', this.profile.name, describeProfile(this.profile)))
            }
            await conn.connect(this.abort.signal)
            if (this.isClosed()) {
                return
            }
            const asked = this.dims
            const channel = await conn.openShell({ term: this.profile.term, cols: asked.columns, rows: asked.rows })
            this.channel = channel
            // VS Code may have resized the terminal while the shell was being opened (setDimensions had
            // no channel to tell): send the size it has now, or the shell wraps long lines at the old
            // width and redraws pasted commands over each other
            if (this.dims.columns !== asked.columns || this.dims.rows !== asked.rows) {
                channel.setWindow(this.dims.rows, this.dims.columns, 0, 0)
            }
            this.onShellReady(channel)
            hooks.shellOpened?.(this)
        } catch (e) {
            if (this.isClosed()) {
                return
            }
            if (isCancelled(e)) {
                this.line(t('Connection attempt cancelled'))
            } else {
                this.logger.error(`[${this.profile.name}] ${errorMessage(e)}`)
                this.write(`\r\n${ERR} \x1b[31m${errorMessage(e)}\x1b[0m\r\n`)
            }
            this.releaseConnection()
            this.onSessionEnd({ cancelled: isCancelled(e) })
        } finally {
            sub.dispose()
        }
    }

    /** The shell is open: resets the per-shell state, then types the start folder, login scripts and early input */
    private onShellReady (channel: ClientChannel): void {
        this.phase = 'open'
        this.wasOpen = true
        this.reconnectAttempts = 0
        this.attachChannel(channel)
        this._cwdReported = false
        this._shellTitle = undefined
        this.input = new InputLine()
        this.ghost = undefined

        this.changeToStartFolder(channel)
        this.loginScripts = this.profile.loginScripts.length ? new LoginScriptRunner(this.profile.loginScripts) : undefined
        for (const s of this.loginScripts?.start() ?? []) {
            channel.write(s)
        }
        for (const data of this.pendingInput.splice(0)) {
            channel.write(data)
        }
    }

    /** `cd` to the folder asked for, the remembered one or the profile's remote path (none: the home folder) */
    private changeToStartFolder (channel: ClientChannel): void {
        const dir = this.initialPath ?? (this.profile.rememberCwd ? hooks.rememberedCwd?.(this.profile) : undefined) ?? this.profile.remotePath
        const cdLine = dir ? typedCdLine(dir) : undefined
        if (dir && cdLine) {
            channel.write(cdLine)
            this._cwd = dir
        } else if (dir) {
            // SEC-16: a server-provided name with control characters would act as keystrokes
            this.logger.warn(`[${this.profile.name}] not changing to a folder whose name has control characters: ${JSON.stringify(dir)}`)
            this.line(t('The folder name has control characters, so the terminal starts in the home folder: {0}', JSON.stringify(dir)))
        }
    }

    private onOutput (channel: ClientChannel, data: Buffer): void {
        if (this.transfer) {
            this.transfer.feed(data)
            return
        }
        if (!hooks.zmodem) {
            this.onText(channel, data)
            return
        }
        const found = this.zmodemDetector.feed(data)
        if (found.before.length) {
            this.onText(channel, found.before)
        }
        if (found.start && !this.startTransfer(channel, found.start)) {
            this.onText(channel, Buffer.concat([found.start.raw, found.start.rest]))
        }
    }

    /** Hands the channel to a ZModem transfer; false when the UI layer doesn't take it */
    private startTransfer (channel: ClientChannel, start: ZmodemStart): boolean {
        const io: ZmodemIo = {
            write: d => this.channel === channel ? channel.write(d) : true,
            whenWritable: () => new Promise<void>(resolve => {
                const done = (): void => {
                    channel.off('drain', done)
                    channel.off('close', done)
                    resolve()
                }
                channel.on('drain', done)
                channel.on('close', done)
            }),
        }
        let over = false
        const transfer = hooks.zmodem!(this, start, io, rest => {
            // One transfer at a time: the one running is this one
            over = true
            this.transfer = undefined
            if (rest.length && this.channel === channel) {
                this.onOutput(channel, rest)
            }
        })
        if (!transfer) {
            return false
        }
        if (!over) {
            this.transfer = transfer
            this.sudo.reset()
            if (start.rest.length) {
                transfer.feed(start.rest)
            }
        }
        return true
    }

    private onText (channel: ClientChannel, data: Buffer): void {
        const text = this.decoder.decode(data, { stream: true })
        // The gray text goes before the shell's output reaches the screen (the cursor is where the shell left it)
        this.clearGhost()
        this.show(text)
        if (text) {
            this.activity++
        }
        if (this.notes.length) {
            this.flushNotes()
        }
        const ev = this.osc.feed(text)
        if (ev.cwd) {
            this._cwdReported = true
        }
        if (ev.cwd && ev.cwd !== this._cwd) {
            this._cwd = ev.cwd
            hooks.cwdChanged?.(this, ev.cwd)
        }
        if (ev.title !== undefined) {
            this._shellTitle = ev.title
        }
        if (text) {
            hooks.output?.(this, text)
        }
        if (hooks.portDetected) {
            for (const port of this.ports.feed(text)) {
                hooks.portDetected(this, port)
            }
        }
        const sudo = this.sudo.feed(text)
        if (sudo) {
            hooks.sudoPrompt?.(this, sudo, this.activity)
        }
        if (ev.title !== undefined && this.profile.dynamicTitle) {
            this.title = ev.title || this.profile.name
            this.nameEmitter.fire(this.namePrefix() + this.title)
        }
        if (this.loginScripts && !this.loginScripts.done) {
            for (const s of this.loginScripts.feed(text)) {
                channel.write(s)
            }
        }
        for (const line of this.input.output(text)) {
            hooks.suggest?.record(this, line)
        }
        this.showGhost()
    }

    private attachChannel (channel: ClientChannel): void {
        channel.on('data', (data: Buffer) => this.onOutput(channel, data))
        channel.stderr.on('data', (data: Buffer) => this.show(this.decoder.decode(data, { stream: true })))

        let closed = false
        const onEnd = () => {
            // Ignore channels we already replaced (reconnect) or closed ourselves
            if (closed || this.channel !== channel || this.isClosed()) {
                closed = true
                return
            }
            closed = true
            this.show(this.decoder.decode())
            this.channel = undefined
            this.endTransfer(t('the connection closed'))
            this.releaseConnection()
            inputBroadcast.leave(this, 'disconnected')
            const userEnded = this.userEndedSession()
            this.recentInput = ''
            if (!userEnded) {
                this.line(t('{0}: session ended', this.profile.name))
            }
            this.onSessionEnd({ cancelled: false, userEnded })
        }
        // The server may send EOF, CLOSE or both, in any order — whichever comes first (Tabby shell.ts)
        channel.on('close', onEnd)
        channel.on('exit', () => setTimeout(onEnd, 200))
    }

    /** The channel is gone: a running transfer stops without writing to it */
    private endTransfer (reason: string): void {
        const transfer = this.transfer
        this.transfer = undefined
        transfer?.cancel(reason, false)
    }

    /** Tabby's isSessionExplicitlyTerminated: Ctrl+D or `exit` as the last input. */
    private userEndedSession (): boolean {
        return this.recentInput.endsWith('\x04') || /(^|[\r\n])\s*(exit|logout)\r$/.test(this.recentInput)
    }

    /** Applies the host's onSessionEnd setting (TERM-10) after a session ended or a connect failed. */
    private onSessionEnd (opts: { cancelled: boolean, userEnded?: boolean }): void {
        const action = sessionEndAction(this.profile.onSessionEnd, {
            userEnded: opts.userEnded ?? false,
            cancelled: opts.cancelled,
            wasOpen: this.wasOpen,
            attempts: this.reconnectAttempts,
        })
        switch (action.kind) {
            case 'close':
                this.close()
                this.closeEmitter.fire()
                return
            case 'prompt':
                this.reconnectAttempts = 0
                this.showEndedPrompt()
                return
            case 'reconnect':
                this.reconnectAttempts = action.attempt
                this.phase = 'waiting'
                this.write(`\r\n\x1b[2m${t('Reconnecting in {0} seconds ({1}/{2})   [Enter] Connect now   [Any other key] Stop reconnecting', Math.round(action.delayMs / 1000), action.attempt, action.max)}\x1b[0m\r\n`)
                this.reconnectTimer = setTimeout(() => {
                    this.reconnectTimer = undefined
                    if (this.phase === 'waiting') {
                        void this.start()
                    }
                }, action.delayMs)
                return
        }
    }

    private clearReconnectTimer (): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = undefined
        }
    }

    private showEndedPrompt (): void {
        this.phase = 'ended'
        this.write(`\r\n\x1b[2m${t('[Enter] Reconnect   [Any other key] Close terminal')}\x1b[0m\r\n`)
    }

    private releaseConnection (): void {
        if (this.conn) {
            const c = this.conn
            this.conn = undefined
            c.unref()
        }
    }

    /** Closes this shell and opens a new one (reconnecting if the connection is gone). Tabby: restart-ssh-session */
    reconnect (): void {
        if (this.isClosed()) {
            return
        }
        this.clearReconnectTimer()
        this.reconnectAttempts = 0
        inputBroadcast.leave(this, 'disconnected')
        this.endTransfer(t('the connection closed'))
        const old = this.channel
        this.channel = undefined
        this.abort?.abort()
        old?.close()
        this.releaseConnection()
        this.write('\r\n')
        this.line(t('Reconnecting'))
        void this.start()
    }

    /** `mirror` false: input the extension types itself (snippets), never sent to a broadcast group */
    handleInput (data: string, mirror = true): void {
        switch (this.phase) {
            case 'open':
                if (this.transfer) {
                    // The shell is busy with sz / rz: only Ctrl+C (cancel the transfer) does something
                    if (data.includes('\x03')) {
                        this.transfer.cancel()
                    }
                    return
                }
                if (mirror && this.suggestKey(data)) {
                    return
                }
                if (mirror && hooks.drop?.(this, data)) {
                    return
                }
                if (mirror) {
                    this.typeAsUser(data)
                } else {
                    this.trackInput(data, false)
                    this.typeIntoShell(data)
                }
                return
            case 'connecting':
                if (data === '\x03') {
                    this.abort?.abort()
                    return
                }
                this.pendingInput.push(mapBackspace(data, this.profile.backspace))
                return
            case 'waiting':
                this.clearReconnectTimer()
                if (data === '\r') {
                    void this.start()
                } else {
                    this.reconnectAttempts = 0
                    this.showEndedPrompt()
                }
                return
            case 'ended':
                if (data === '\r') {
                    this.write('\r\n')
                    void this.start()
                } else {
                    this.closeEmitter.fire()
                }
                return
        }
    }

    /** Input typed in another terminal of the broadcast group */
    mirrorInput (data: string): void {
        if (this.phase === 'open' && !this.transfer) {
            this.trackInput(data, false)
            this.typeIntoShell(data)
        }
    }

    private typeIntoShell (data: string): void {
        this.activity++
        this.sudo.reset()
        this.recentInput = (this.recentInput + data).slice(-32)
        this.channel?.write(mapBackspace(data, this.profile.backspace))
    }

    /** Prints a note of the extension in this terminal (not sent to the shell) */
    notice (text: string): void {
        this.line(text)
    }

    /**
     * Puts `prefix` before the tab name ('' removes it); `name` is the name without markers (used until
     * the shell sets a title). Each `owner` has its own marker, so broadcast input and notifications
     * can mark the same tab.
     */
    setNamePrefix (prefix: string, name: string, owner = 'broadcast'): void {
        if (prefix) {
            this.namePrefixes.set(owner, prefix)
            nameMarkers.add(prefix)
        } else {
            this.namePrefixes.delete(owner)
        }
        this.nameEmitter.fire(this.namePrefix() + (this.title ?? name))
    }

    private namePrefix (): string {
        return [...this.namePrefixes.keys()].sort().map(k => this.namePrefixes.get(k)).join('')
    }

    setDimensions (dimensions: vscode.TerminalDimensions): void {
        this.clearGhost()
        this.dims = dimensions
        this.channel?.setWindow(dimensions.rows, dimensions.columns, 0, 0)
    }

    close (): void {
        this.phase = 'closed'
        inputBroadcast.leave(this, 'closed')
        this.endTransfer(t('the terminal closed'))
        this.clearReconnectTimer()
        this.abort?.abort()
        const ch = this.channel
        this.channel = undefined
        ch?.close()
        this.releaseConnection()
    }
}

/** Every marker ever put before a tab name (to strip them again) */
const nameMarkers = new Set<string>()

/** A tab name without the markers the extension put before it */
export function plainTerminalName (name: string): string {
    for (let found = true; found;) {
        found = false
        for (const marker of nameMarkers) {
            if (name.startsWith(marker)) {
                name = name.slice(marker.length)
                found = true
            }
        }
    }
    return name
}

/** The SSH pty behind a VS Code terminal, if it is one of ours. */
export function sshPtyFor (terminal: vscode.Terminal | undefined): SshPseudoterminal | undefined {
    const options = terminal?.creationOptions as vscode.ExtensionTerminalOptions | undefined
    return options?.pty instanceof SshPseudoterminal ? options.pty : undefined
}

export function sshTerminalOptions (profile: HostProfile, manager: ConnectionManager, logger: Logger, initialPath?: string): vscode.ExtensionTerminalOptions {
    return {
        name: profile.name,
        pty: new SshPseudoterminal(profile, manager, logger, initialPath),
        iconPath: new vscode.ThemeIcon(profile.icon ?? 'remote'),
        color: profile.color ? new vscode.ThemeColor(profile.color) : undefined,
        // An extension pty cannot be revived after a window reload, so don't let VS Code restore a dead tab
        isTransient: true,
    }
}

export function openSshTerminal (profile: HostProfile, manager: ConnectionManager, logger: Logger, initialPath?: string): vscode.Terminal {
    const terminal = vscode.window.createTerminal(sshTerminalOptions(profile, manager, logger, initialPath))
    terminal.show()
    return terminal
}
