/**
 * "Follow File (tail -f)": a terminal tab that shows new lines of a remote file as they are written
 * (also used for `docker logs -f`).
 * Keys: / filter (text or /regex/), Enter adds a time mark, c clears, Ctrl+C stops (Enter restarts,
 * q closes). The command runs on an exec channel with a PTY, so closing the tab stops tail on the
 * server too. Nothing is installed: tail is on every server.
 */
import { posix as posixPath } from 'path'
import { StringDecoder } from 'string_decoder'
import type { ClientChannel } from 'ssh2'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled } from '../core/util'
import { HostProfile } from '../config/profile'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { sh } from '../sftp/shellFs'
import { SshConnection } from '../ssh/connection'
import { FollowFilter, followScript, parseFilter } from '../terminal/follow'
import { askRemotePath, CommandContext, pickHost } from './common'
import type { Register } from './commands'

const DIM = '\x1b[2m'
const RESET = '\x1b[0m'
/** Wide, so the server never wraps long log lines itself */
const PTY_COLS = 1000

class FollowPty implements vscode.Pseudoterminal {
    private readonly writeEmitter = new vscode.EventEmitter<string>()
    private readonly closeEmitter = new vscode.EventEmitter<void>()
    readonly onDidWrite = this.writeEmitter.event
    readonly onDidClose = this.closeEmitter.event
    private readonly filter = new FollowFilter()
    private conn?: SshConnection
    private channel?: ClientChannel
    private running = false
    /** Ctrl+C before the channel was there (still connecting or starting): stop as soon as it is */
    private stopPending = false
    private closed = false
    private prompting = false
    private rows = 30

    /**
     * `script` runs under sh -c on the server and streams forever (tail -F, docker logs -f);
     * `label` names what is followed (a path, a container) in messages.
     */
    constructor (private readonly ctx: CommandContext, private readonly profile: HostProfile, private readonly script: string, private readonly label: string) { }

    open (dims: vscode.TerminalDimensions | undefined): void {
        this.rows = dims?.rows ?? this.rows
        this.info(t('Following {0} on {1} — / filter · Enter mark · c clear · Ctrl+C stop', this.label, this.profile.name))
        void this.start()
    }

    setDimensions (dims: vscode.TerminalDimensions): void {
        this.rows = dims.rows
    }

    private write (text: string): void {
        if (text && !this.closed) {
            this.writeEmitter.fire(text)
        }
    }

    private info (text: string): void {
        this.write(`${DIM}${text}${RESET}\r\n`)
    }

    private async start (): Promise<void> {
        if (this.running || this.closed) {
            return
        }
        this.running = true
        this.stopPending = false
        try {
            if (!this.conn || this.conn.state === 'disconnected') {
                this.conn?.unref()
                this.conn = this.ctx.manager.acquire(this.profile, { shared: true })
            }
            if (this.conn.state !== 'connected') {
                await this.conn.connect()
            }
            const channel = await this.conn.openExec(sh(this.script), { pty: { cols: PTY_COLS, rows: this.rows } })
            if (this.closed) {
                channel.close()
                return
            }
            this.channel = channel
            const decoder = new StringDecoder('utf8')
            const onData = (d: Buffer): void => this.write(this.filter.feed(decoder.write(d)))
            channel.on('data', onData)
            channel.stderr.on('data', onData)
            let code: number | null = null
            channel.on('exit', (c: number | null) => {
                code = c
            })
            channel.on('close', () => {
                this.write(this.filter.feed(decoder.end()) + this.filter.flush())
                if (this.channel === channel) {
                    this.channel = undefined
                    this.stopped(code === null ? t('Stopped following') : t('Ended (exit code {0})', String(code)))
                }
            })
            if (this.stopPending) {
                this.stop()
            }
        } catch (e) {
            this.stopped(isCancelled(e) ? t('Connection cancelled') : errorMessage(e))
        }
    }

    private stopped (why: string): void {
        this.running = false
        this.write('\r\n')
        this.info(t('{0}. Enter: follow again · q: close', why))
    }

    private stop (): void {
        const channel = this.channel
        if (!channel) {
            this.stopPending = this.running
            return
        }
        // Ctrl+C through the PTY, then hang up: the command ends on the server
        channel.write('\x03')
        channel.close()
    }

    private async askFilter (): Promise<void> {
        if (this.prompting) {
            return
        }
        this.prompting = true
        try {
            const input = await vscode.window.showInputBox({
                title: t('Filter {0}', this.label),
                prompt: t('Show only lines containing this text (case-insensitive), or /regular expression/. Empty: show everything'),
                value: this.filter.filter?.source ?? '',
                validateInput: v => {
                    try {
                        parseFilter(v)
                        return undefined
                    } catch (e) {
                        return errorMessage(e)
                    }
                },
            })
            if (input === undefined) {
                return
            }
            const matcher = parseFilter(input)
            this.filter.setFilter(matcher)
            this.write('\r\n')
            this.info(matcher ? t('── filter: {0} ──', matcher.source) : t('── filter off ──'))
        } finally {
            this.prompting = false
        }
    }

    handleInput (data: string): void {
        if (!this.running) {
            if (data === '\r') {
                void this.start()
            } else if (data === 'q' || data === '\x03') {
                this.closeEmitter.fire()
            }
            return
        }
        switch (data) {
            case '\x03':
            case 'q':
                this.stop()
                return
            case '/':
                void this.askFilter()
                return
            case '\r':
                this.write(`\r\n${DIM}──── ${new Date().toLocaleTimeString(vscode.env.language)} ────${RESET}\r\n`)
                return
            case 'c':
                this.write('\x1b[2J\x1b[3J\x1b[H')
        }
    }

    close (): void {
        this.stop()
        this.closed = true
        this.conn?.unref()
        this.conn = undefined
        this.writeEmitter.dispose()
    }
}

/** A terminal tab that streams the output of `script` (see FollowPty) */
export function openStreamTerminal (ctx: CommandContext, profile: HostProfile, opts: { script: string, label: string, name: string, icon?: string }): vscode.Terminal {
    const terminal = vscode.window.createTerminal({
        name: opts.name,
        pty: new FollowPty(ctx, profile, opts.script, opts.label),
        iconPath: new vscode.ThemeIcon(opts.icon ?? 'output'),
        isTransient: true,
    })
    terminal.show()
    return terminal
}

export function openFollowTerminal (ctx: CommandContext, profile: HostProfile, remotePath: string): vscode.Terminal {
    return openStreamTerminal(ctx, profile, {
        script: followScript(remotePath),
        label: remotePath,
        name: t('tail {0} ({1})', posixPath.basename(remotePath), profile.name),
    })
}

async function followFile (ctx: CommandContext, clicked: unknown): Promise<void> {
    const uri = clicked instanceof vscode.Uri ? clicked : vscode.window.activeTextEditor?.document.uri
    if (uri?.scheme === SFTP_SCHEME) {
        const profile = ctx.store.get(uri.authority)
        if (!profile) {
            throw new Error(t('Unknown host: {0}', uri.authority))
        }
        openFollowTerminal(ctx, profile, uri.path)
        return
    }
    const profile = await pickHost(ctx, t('SSH: Follow file (tail -f)'), { allowQuick: false })
    if (!profile) {
        return
    }
    const remote = await askRemotePath(ctx, profile, t('{0}: file to follow', profile.name), '/var/log', { mode: 'file', selectLabel: t('Follow this file') })
    if (remote) {
        openFollowTerminal(ctx, profile, remote)
    }
}

export function registerFollowCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('followFile', t('Follow file (tail -f)'), clicked => followFile(ctx, clicked))]
}
