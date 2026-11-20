/**
 * ZModem in SSH terminals (Tabby term/features/zmodem.ts): `sz file` on the server offers to save the
 * file(s) on this PC, `rz` offers a file picker and sends the files. The protocol is in
 * src/terminal/zmodem*.ts; this plugs it into the pty (terminal hook), asks where to save / what to send,
 * shows progress and prints one summary line in the terminal.
 *
 * lrzsz must already be on the server — nothing is installed. Received files go to a temporary file
 * first (so a slow save dialog cannot make sz time out) and are moved into place at the end; nothing is
 * overwritten without asking.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { harmlessArgs } from '../core/unattended'
import { shellQuote } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { formatBytes } from '../ssh/serverStatus'
import { plainTerminalName, SshPseudoterminal, sshPtyFor, ZmodemTransfer } from '../terminal/sshPty'
import { FileOffer, ReceiveFolder, safeFileName, uniqueFileName, ZmodemStart } from '../terminal/zmodem'
import {
    FileSink, FileSource, limitUndecided, TransferProgress, TransferResult, UNDECIDED_LIMIT, ZmodemIo, ZmodemReceiver, ZmodemSender,
} from '../terminal/zmodemSession'
import type { Register } from './commands'

export type ExistsPolicy = 'ask' | 'replace' | 'rename' | 'skip'

/** A file of a finished transfer (what the commands return) */
export interface ZmodemFileResult {
    name: string
    size?: number
    bytes: number
    status: 'done' | 'skipped' | 'failed'
    /** Received: where it was saved on this PC */
    path?: string
}

export interface ZmodemResult extends Omit<TransferResult, 'files'> {
    terminal: string
    files: ZmodemFileResult[]
}

/** What a command decided before typing sz / rz (instead of asking when the transfer starts) */
type Plan =
    | { kind: 'send', files: string[], resolve: (r: ZmodemResult) => void }
    | { kind: 'receive', folder: string, onExists: ExistsPolicy, resolve: (r: ZmodemResult) => void }

const plans = new Map<SshPseudoterminal, Plan>()
/** sz / rz should start this soon after a command typed it */
const START_TIMEOUT_MS = 15000

function enabled (): boolean {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('terminal.zmodem', true)
}

function terminalName (pty: SshPseudoterminal): string {
    const terminal = vscode.window.terminals.find(term => sshPtyFor(term) === pty)
    return terminal ? plainTerminalName(terminal.name) : pty.profile.name
}

/** Where dialogs start: the (first local) workspace folder, else Downloads, else the home folder */
export function defaultFolder (): string {
    const workspace = vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === 'file')
    if (workspace) {
        return workspace.uri.fsPath
    }
    const downloads = path.join(os.homedir(), 'Downloads')
    return fs.existsSync(downloads) ? downloads : os.homedir()
}

function seconds (ms: number): string {
    return (ms / 1000).toFixed(1)
}

/** "a.txt, b.txt, c.txt +2" */
function names (files: { name: string }[]): string {
    const shown = files.slice(0, 3).map(f => f.name).join(', ')
    return files.length > 3 ? `${shown} +${files.length - 3}` : shown
}

function summary (r: ZmodemResult, folder?: string): string {
    if (r.status === 'cancelled') {
        return t('ZModem: transfer cancelled')
    }
    const done = r.files.filter(f => f.status === 'done')
    const skipped = r.files.filter(f => f.status === 'skipped')
    const failed = r.files.filter(f => f.status === 'failed')
    const parts: string[] = []
    if (done.length) {
        parts.push(r.kind === 'receive'
            ? t('ZModem: received {0} ({1} in {2} s)', names(done), formatBytes(r.bytes), seconds(r.ms))
            : t('ZModem: sent {0} ({1} in {2} s)', names(done), formatBytes(r.bytes), seconds(r.ms)))
        if (r.kind === 'receive' && folder) {
            parts.push(t('saved in {0}', folder))
        }
    } else if (r.status === 'done') {
        parts.push(t('ZModem: no files transferred'))
    }
    if (skipped.length) {
        parts.push(r.kind === 'receive'
            ? t('skipped {0}', names(skipped))
            : t('skipped {0} (rz refused it, e.g. the file already exists on the server)', names(skipped)))
    }
    if (failed.length) {
        parts.push(t('failed {0}', names(failed)))
    }
    if (r.status === 'failed') {
        parts.push(done.length ? t('stopped: {0}', r.error ?? '') : t('ZModem: transfer failed: {0}', r.error ?? ''))
    }
    return parts.join(' — ')
}

/** Progress notification with a Cancel button; resolves when the transfer ends */
function showProgress (pty: SshPseudoterminal, title: string, total: () => number | undefined): {
    report: (p: TransferProgress) => void
    end: () => void
} {
    let report: (p: TransferProgress) => void = () => undefined
    let end: () => void = () => undefined
    const ended = new Promise<void>(resolve => (end = resolve))
    const started = Date.now()
    void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
        token.onCancellationRequested(() => pty.cancelTransfer())
        let last = 0
        let reported = 0
        report = p => {
            const now = Date.now()
            if (now - last < 200) {
                return
            }
            last = now
            const rate = formatBytes(p.bytes / Math.max(0.001, (now - started) / 1000))
            const of = p.fileSize !== undefined ? t('{0} of {1}', formatBytes(p.fileBytes), formatBytes(p.fileSize)) : formatBytes(p.fileBytes)
            const which = p.count ? `${p.file} (${p.index}/${p.count})` : p.file
            const all = total()
            const percent = all ? Math.min(100, (p.bytes / all) * 100) : undefined
            progress.report({ message: t('{0} — {1}, {2}/s', which, of, rate), increment: percent !== undefined ? percent - reported : undefined })
            if (percent !== undefined) {
                reported = percent
            }
        }
        return ended
    })
    return { report: p => report(p), end: () => end() }
}

// ---- receiving -------------------------------------------------------------------------------

interface Incoming {
    offer: FileOffer
    name: string
    tmp: string
    /** Where it goes (undefined: discard), decided while it is being received */
    target: Promise<string | undefined>
}

function fileSink (file: string): FileSink {
    const stream = fs.createWriteStream(file)
    let error: Error | undefined
    stream.on('error', e => (error = e))
    return {
        write: chunk => {
            if (error) {
                throw error
            }
            stream.write(chunk)
        },
        close: () => new Promise<void>((resolve, reject) => stream.end(() => (error ? reject(error) : resolve()))),
        abort: () => new Promise<void>(resolve => {
            stream.destroy()
            fs.rm(file, { force: true }, () => resolve())
        }),
    }
}

async function exists (file: string): Promise<boolean> {
    try {
        await fs.promises.stat(file)
        return true
    } catch {
        return false
    }
}

/** `name` in `folder`, asking (or following `policy`) when it exists; undefined = skip */
async function targetIn (folder: string, name: string, policy: ExistsPolicy): Promise<string | undefined> {
    const target = path.join(folder, name)
    if (!await exists(target)) {
        return target
    }
    let choice = policy
    if (choice === 'ask') {
        const replace = t('Replace')
        const keep = t('Keep both')
        const skip = t('Skip')
        const pick = await vscode.window.showWarningMessage(t('{0} already exists in {1}.', name, folder), { modal: true }, replace, keep, skip)
        choice = pick === replace ? 'replace' : pick === keep ? 'rename' : 'skip'
    }
    if (choice === 'replace') {
        return target
    }
    if (choice === 'rename') {
        const taken = new Set(await fs.promises.readdir(folder).catch(() => [] as string[]))
        return path.join(folder, uniqueFileName(name, n => taken.has(n) || fs.existsSync(path.join(folder, n))))
    }
    return undefined
}

async function moveInto (tmp: string, target: string): Promise<void> {
    try {
        await fs.promises.rename(tmp, target)
    } catch {
        // Another drive: copy, then remove the temporary file
        await fs.promises.copyFile(tmp, target)
        await fs.promises.rm(tmp, { force: true })
    }
}

function startReceive (pty: SshPseudoterminal, io: ZmodemIo, done: (rest: Buffer) => void, plan?: Extract<Plan, { kind: 'receive' }>): ZmodemTransfer {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-zmodem-'))
    const incoming: Incoming[] = []
    let total: number | undefined
    /** Dialogs one after another */
    let dialogs: Promise<unknown> = Promise.resolve()
    /** The folder for the files after the first decision (SEC-25: only as many as the user agreed to) */
    const receiveFolder = new ReceiveFolder(plan?.folder)
    /** SEC-40: bytes of files whose destination is not decided yet */
    const undecided = { used: 0, limit: UNDECIDED_LIMIT }
    let endedWith: TransferResult['status'] | undefined
    const host = pty.profile.name
    const progress = showProgress(pty, t('ZModem: receiving from {0}', host), () => total)

    const decide = (offer: FileOffer, name: string): Promise<string | undefined> => {
        const next = dialogs.then(async (): Promise<string | undefined> => {
            if (endedWith === 'cancelled') {
                return undefined
            }
            const folder = receiveFolder.next()
            if (folder) {
                return targetIn(folder, name, plan?.onExists ?? 'ask')
            }
            if ((offer.filesLeft ?? 1) > 1) {
                const picked = await vscode.window.showOpenDialog({
                    title: t('ZModem: save {0} files from {1} to…', offer.filesLeft ?? 0, host),
                    defaultUri: vscode.Uri.file(defaultFolder()),
                    canSelectFiles: false,
                    canSelectFolders: true,
                    openLabel: t('Save here'),
                })
                if (!picked?.length) {
                    session.cancel()
                    return undefined
                }
                receiveFolder.approve(picked[0].fsPath, offer.filesLeft ?? 1)
                return targetIn(picked[0].fsPath, name, 'ask')
            }
            // The save dialog itself asks before replacing a file
            const picked = await vscode.window.showSaveDialog({
                title: t('ZModem: save {0} from {1}', name, host),
                defaultUri: vscode.Uri.file(path.join(defaultFolder(), name)),
                saveLabel: t('Save'),
            })
            if (!picked) {
                if (!session.isOver && (offer.filesLeft ?? 1) <= 1) {
                    session.cancel()
                }
                return undefined
            }
            receiveFolder.approve(path.dirname(picked.fsPath), 1)
            return picked.fsPath
        })
        dialogs = next.catch(() => undefined)
        return next
    }

    const session = new ZmodemReceiver({
        io,
        progress: p => progress.report(p),
        onEnd: (result, rest) => {
            endedWith = result.status
            progress.end()
            void finishReceive(result).then(r => {
                pty.notice(summary(r, receiveFolder.folder))
                done(rest)
                plan?.resolve(r)
            })
        },
    }, {
        open: async (offer, index) => {
            if (total === undefined && offer.bytesLeft !== undefined) {
                total = offer.bytesLeft
            }
            const name = safeFileName(offer.name)
            const tmp = path.join(tmpDir, `${index}`)
            const target = decide(offer, name)
            let decided = false
            void target.finally(() => (decided = true)).catch(() => undefined)
            incoming.push({ offer, name, tmp, target })
            // SEC-40: while the save dialog is open, at most UNDECIDED_LIMIT bytes wait in temporary files
            return limitUndecided(fileSink(tmp), undecided, () => !decided, () => session.cancel(
                t('ZModem: the server sent more than {0} before you chose where to save. Choose sooner, or use SFTP for large files.', formatBytes(UNDECIDED_LIMIT))))
        },
    })

    const finishReceive = async (result: TransferResult): Promise<ZmodemResult> => {
        const files: ZmodemFileResult[] = []
        for (let i = 0; i < result.files.length; i++) {
            const f = result.files[i]
            const item = incoming[i]
            const entry: ZmodemFileResult = { name: item?.name ?? f.name, size: f.size, bytes: f.bytes, status: f.status }
            if (f.status === 'done' && item) {
                try {
                    const target = await item.target
                    if (target) {
                        await moveInto(item.tmp, target)
                        entry.path = target
                    } else {
                        entry.status = 'skipped'
                    }
                } catch (e) {
                    entry.status = 'failed'
                    void vscode.window.showErrorMessage(t('ZModem: could not save {0}: {1}', item.name, e instanceof Error ? e.message : String(e)))
                }
            }
            files.push(entry)
        }
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
        return { ...result, terminal: terminalName(pty), files }
    }

    session.start()
    return session
}

// ---- sending ---------------------------------------------------------------------------------

async function fileSource (file: string): Promise<FileSource> {
    const stat = await fs.promises.stat(file)
    if (!stat.isFile()) {
        throw new Error(t('{0} is not a file', file))
    }
    const handle = await fs.promises.open(file, 'r')
    return {
        name: path.basename(file),
        size: stat.size,
        mtime: stat.mtime,
        read: async (offset, length) => {
            const buf = Buffer.alloc(length)
            const { bytesRead } = await handle.read(buf, 0, length, offset)
            return buf.subarray(0, bytesRead)
        },
        close: () => handle.close(),
    }
}

function startSend (pty: SshPseudoterminal, start: ZmodemStart, io: ZmodemIo, done: (rest: Buffer) => void, plan?: Extract<Plan, { kind: 'send' }>): ZmodemTransfer {
    let total: number | undefined
    let progress: ReturnType<typeof showProgress> | undefined
    const session = new ZmodemSender({
        io,
        progress: p => progress?.report(p),
        onEnd: (result, rest) => {
            progress?.end()
            const r: ZmodemResult = { ...result, terminal: terminalName(pty), files: result.files.map(f => ({ ...f })) }
            pty.notice(summary(r))
            done(rest)
            plan?.resolve(r)
        },
    }, start.header)

    void (async () => {
        let files = plan?.files
        if (!files) {
            const picked = await vscode.window.showOpenDialog({
                title: t('ZModem: send files to {0} (rz)', pty.profile.name),
                defaultUri: vscode.Uri.file(defaultFolder()),
                canSelectMany: true,
                canSelectFiles: true,
                canSelectFolders: false,
                openLabel: t('Send'),
            })
            files = picked?.map(u => u.fsPath)
        }
        if (!files?.length) {
            session.skipAll()
            return
        }
        let sources: FileSource[]
        try {
            sources = await Promise.all(files.map(fileSource))
        } catch (e) {
            session.cancel(e instanceof Error ? e.message : String(e))
            return
        }
        total = sources.reduce((n, s) => n + s.size, 0)
        progress = showProgress(pty, t('ZModem: sending to {0}', pty.profile.name), () => total)
        await session.run(sources)
    })()
    return session
}

// ---- hook and commands -----------------------------------------------------------------------

/** Terminal hook: a ZModem start was seen in a terminal's output */
export function zmodemHook (pty: SshPseudoterminal, start: ZmodemStart, io: ZmodemIo, done: (rest: Buffer) => void): ZmodemTransfer | undefined {
    if (!enabled()) {
        return undefined
    }
    const plan = plans.get(pty)
    const mine = plan?.kind === start.kind ? plan : undefined
    if (mine) {
        plans.delete(pty)
    }
    pty.notice(start.kind === 'receive'
        ? t('ZModem: the server sends files (sz)   [Ctrl+C] Cancel')
        : t('ZModem: the server is waiting for files (rz)   [Ctrl+C] Cancel'))
    return start.kind === 'receive'
        ? startReceive(pty, io, done, mine?.kind === 'receive' ? mine : undefined)
        : startSend(pty, start, io, done, mine?.kind === 'send' ? mine : undefined)
}

/** Command arguments; SEC-26: outside test mode only `terminal` and `paths` (the dialogs still ask) */
interface ZmodemArgs {
    /** Tab name (without markers); default: the active terminal */
    terminal?: string
    /** Send: local files (default: a file picker) */
    files?: string[]
    /** Receive: files on the server, quoted for the shell (default: asked, typed as is) */
    paths?: string[]
    /** Receive: local folder (default: a folder picker) */
    folder?: string
    /** Receive: a file that exists in the folder (default: ask) */
    onExists?: ExistsPolicy
}

function parseAnyArgs (arg: unknown): ZmodemArgs {
    // From a terminal menu the argument is a terminal or a URI, not options
    return arg && typeof arg === 'object' && !('processId' in arg) && !(arg instanceof vscode.Uri) ? arg as ZmodemArgs : {}
}

function targetPty (args: ZmodemArgs): SshPseudoterminal {
    const terminal = args.terminal !== undefined
        ? vscode.window.terminals.find(term => sshPtyFor(term) && plainTerminalName(term.name) === args.terminal)
        : vscode.window.activeTerminal
    const pty = sshPtyFor(terminal)
    if (!pty) {
        throw new Error(args.terminal !== undefined ? t('No SSH terminal named {0}', args.terminal) : t('Not an SSH terminal'))
    }
    if (!pty.isOpen) {
        throw new Error(t('The shell of {0} is not open', pty.profile.name))
    }
    if (pty.transferring || plans.has(pty)) {
        throw new Error(t('A ZModem transfer is already running in {0}', pty.profile.name))
    }
    return pty
}

/** Types `command` into the shell and waits for the transfer it starts */
function runPlanned (pty: SshPseudoterminal, command: string, plan: Plan): Promise<ZmodemResult> {
    return new Promise<ZmodemResult>((resolve, reject) => {
        const timer = setTimeout(() => {
            if (plans.get(pty) === planned) {
                plans.delete(pty)
                reject(new Error(t('{0} did not start a ZModem transfer on {1}. Is lrzsz installed on the server?', command.split(' ')[0], pty.profile.name)))
            }
        }, START_TIMEOUT_MS)
        const planned: Plan = { ...plan, resolve: r => {
            clearTimeout(timer)
            resolve(r)
        } } as Plan
        plans.set(pty, planned)
        pty.handleInput(command + '\r', false)
    })
}

export function registerZmodemCommands (reg: Register, testMode: boolean): vscode.Disposable[] {
    // SEC-26: local files and folders (and what to do with existing files) only in test mode
    const parseArgs = (arg: unknown): ZmodemArgs => harmlessArgs(testMode, parseAnyArgs(arg), ['terminal', 'paths'])
    return [
        reg('zmodemSend', t('Send files with ZModem'), async (arg: unknown): Promise<ZmodemResult | undefined> => {
            if (!enabled()) {
                throw new Error(t('ZModem is turned off (setting dari.terminal.zmodem)'))
            }
            const args = parseArgs(arg)
            const pty = targetPty(args)
            let files = args.files
            if (!files) {
                const picked = await vscode.window.showOpenDialog({
                    title: t('ZModem: send files to {0} (rz)', pty.profile.name),
                    defaultUri: vscode.Uri.file(defaultFolder()),
                    canSelectMany: true,
                    canSelectFiles: true,
                    canSelectFolders: false,
                    openLabel: t('Send'),
                })
                files = picked?.map(u => u.fsPath)
            }
            if (!files?.length) {
                return undefined
            }
            for (const f of files) {
                if (!(await fs.promises.stat(f)).isFile()) {
                    throw new Error(t('{0} is not a file', f))
                }
            }
            return runPlanned(pty, 'rz', { kind: 'send', files, resolve: () => undefined })
        }),
        reg('zmodemReceive', t('Receive files with ZModem'), async (arg: unknown): Promise<ZmodemResult | undefined> => {
            if (!enabled()) {
                throw new Error(t('ZModem is turned off (setting dari.terminal.zmodem)'))
            }
            const args = parseArgs(arg)
            const pty = targetPty(args)
            let words = args.paths?.map(p => shellQuote(p)).join(' ')
            if (words === undefined) {
                words = (await vscode.window.showInputBox({
                    title: t('ZModem: receive files from {0} (sz)', pty.profile.name),
                    prompt: t('Files on the server, as you would type them in the shell (relative to its current folder; wildcards work)'),
                    ignoreFocusOut: true,
                }))?.trim()
            }
            if (!words) {
                return undefined
            }
            let folder = args.folder
            if (!folder) {
                const picked = await vscode.window.showOpenDialog({
                    title: t('ZModem: save the files from {0} to…', pty.profile.name),
                    defaultUri: vscode.Uri.file(defaultFolder()),
                    canSelectFiles: false,
                    canSelectFolders: true,
                    openLabel: t('Save here'),
                })
                folder = picked?.[0]?.fsPath
            }
            if (!folder) {
                return undefined
            }
            return runPlanned(pty, `sz -- ${words}`, { kind: 'receive', folder, onExists: args.onExists ?? 'ask', resolve: () => undefined })
        }),
        reg('zmodemCancel', t('Cancel the ZModem transfer'), (arg: unknown): boolean => {
            const args = parseArgs(arg)
            const terminal = args.terminal !== undefined
                ? vscode.window.terminals.find(term => sshPtyFor(term) && plainTerminalName(term.name) === args.terminal)
                : vscode.window.activeTerminal
            return sshPtyFor(terminal)?.cancelTransfer() ?? false
        }),
    ]
}
