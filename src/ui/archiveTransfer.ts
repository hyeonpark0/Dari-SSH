/**
 * Folder download / upload as one tar stream (`dari.downloadArchive`, `dari.uploadArchive`, and the
 * offer in "Upload Folder…" for folders with many files). The server's own tar does the work.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { isFtpHost } from '../config/profile'
import { CancelledError, isCancelled, shellQuote } from '../core/util'
import { HostProfile } from '../config/profile'
import { formatBytes } from '../ssh/serverStatus'
import { SshConnection } from '../ssh/connection'
import { SFTP_SCHEME, sftpUri } from '../sftp/sftpFileSystem'
import { countEntries } from '../sftp/tarLocal'
import {
    ARCHIVE_SUGGEST_ENTRIES, downloadArchive, DownloadResult, parseTarProbe, Progress, splitRemoteFolder, TAR_PROBE, TarProbe,
    TarTransferError, uploadArchive,
} from '../sftp/tarTransfer'
import { DEFAULT_IGNORE } from '../sync/syncMap'
import { askRemotePath, CommandContext, pickHost, reportError, withConnection } from './common'

/** Options for tests: given values skip the matching dialog (SEC-26: outside test mode only the upload `host`) */
export interface DownloadArchiveArgs {
    /** Extract into this local folder (as <to>/<folder name>) */
    to?: string
    /** Save the archive as this file instead */
    saveAs?: string
    exclude?: string[]
    /** Merge into an existing local folder without asking */
    merge?: boolean
}

export interface UploadArchiveArgs {
    /** Host id or name */
    host?: string
    /** Remote folder the local folder goes into (as <remote>/<folder name>) */
    remote?: string
    exclude?: string[]
    merge?: boolean
}

export interface ArchiveTransferSummary {
    direction: 'download' | 'upload'
    files: number
    directories: number
    symlinks: number
    /** File data bytes */
    bytes: number
    /** Bytes over SSH */
    transferred: number
    seconds: number
    /** Local folder / archive file, or remote folder */
    target: string
    linksNotCreated: string[]
    /** SEC-37: links not created because they point outside the downloaded folder */
    linksOutside: string[]
    warnings: string
}

function profileOf (ctx: CommandContext, uri: vscode.Uri): HostProfile {
    const profile = ctx.store.get(uri.authority)
    if (!profile) {
        throw new Error(t('Unknown host: {0}', uri.authority))
    }
    return profile
}

/** Names to leave out (optional; nothing picked = everything) */
async function pickExclusions (title: string): Promise<string[] | undefined> {
    const picked = await vscode.window.showQuickPick(DEFAULT_IGNORE.map(p => ({ label: p })), {
        title,
        placeHolder: t('Leave out (optional) — press Enter to include everything'),
        canPickMany: true,
        ignoreFocusOut: true,
    })
    return picked?.map(p => p.label)
}

async function probe (conn: SshConnection): Promise<TarProbe> {
    const r = await conn.exec(TAR_PROBE, { maxBytes: 64 * 1024 })
    return parseTarProbe(r.stdout.toString('utf8'))
}

/**
 * Probes the server's tar and logs what it found. Without tar, explains it and offers the
 * file-by-file `sftpFallback`, then returns undefined.
 */
async function probeTar (ctx: CommandContext, profile: HostProfile, conn: SshConnection, title: string, sftpFallback: () => Promise<unknown>): Promise<TarProbe | undefined> {
    const tar = await probe(conn)
    ctx.logger.info(`${profile.name}: tar ${tar.tar ? tar.flavor : 'missing'}, gzip ${tar.gzip ? 'yes' : 'no'}`)
    if (!tar.tar) {
        await reportTransferError(ctx, title, new TarTransferError('missing', 'tar'), sftpFallback)
        return undefined
    }
    return tar
}

/** Logs a finished transfer of `from` */
function logTransfer (ctx: CommandContext, profile: HostProfile, from: string, s: ArchiveTransferSummary): void {
    ctx.logger.info(`${profile.name}: archive ${s.direction} ${from} → ${s.target}: ${s.files} files, ${s.bytes} bytes, ${s.transferred} over SSH, ${s.seconds.toFixed(2)} s`)
}

function progressMessage (p: Progress, started: number, direction: 'download' | 'upload'): string {
    const secs = Math.max(0.001, (Date.now() - started) / 1000)
    const rate = formatBytes(p.transferred / secs)
    return direction === 'download'
        ? t('{0} received · {1} items · {2}/s', formatBytes(p.transferred), p.entries, rate)
        : t('{0} sent · {1} items · {2}/s', formatBytes(p.transferred), p.entries, rate)
}

/** Runs `fn` with a cancellable notification; the message is refreshed at most 5 times a second */
function withTransferProgress<T> (title: string, direction: 'download' | 'upload', fn: (signal: AbortSignal, onProgress: (p: Progress) => void) => Promise<T>): Thenable<T> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        const abort = new AbortController()
        token.onCancellationRequested(() => abort.abort())
        const started = Date.now()
        let last = 0
        return fn(abort.signal, p => {
            const now = Date.now()
            if (now - last > 200) {
                last = now
                progress.report({ message: progressMessage(p, started, direction) })
            }
        })
    })
}

async function exists (uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri)
        return true
    } catch {
        return false
    }
}

async function confirmMerge (where: string): Promise<boolean> {
    const merge = t('Merge')
    const pick = await vscode.window.showWarningMessage(
        t('{0} already exists. Merge the folder into it?', where),
        { modal: true, detail: t('Files with the same names are replaced; other files stay.') },
        merge,
    )
    return pick === merge
}

/** Explains a failed transfer; offers the file-by-file SFTP transfer when tar can't do it */
async function reportTransferError (ctx: CommandContext, what: string, e: unknown, sftpFallback: () => Promise<unknown>): Promise<void> {
    if (isCancelled(e)) {
        return
    }
    if (!(e instanceof TarTransferError)) {
        reportError(ctx, what, e)
        return
    }
    ctx.logger.error(`${what}: ${e.kind}: ${e.message}`)
    const messages: Record<TarTransferError['kind'], string> = {
        missing: t('The server has no tar command.'),
        remoteDiskFull: t('The disk on the server is full: {0}', e.message),
        localDiskFull: t('The disk on this computer is full: {0}', e.message),
        permission: t('Permission denied on the server: {0}', e.message),
        unsafe: t('Stopped: the archive has an unsafe path (absolute, "..", or through a symlink): {0}', e.message),
        other: t('tar failed on the server: {0}', e.message),
    }
    const fallback = t('Transfer file by file (SFTP)')
    const showLog = t('Show log')
    const actions = e.kind === 'missing' || e.kind === 'other' ? [fallback, showLog] : [showLog]
    const pick = await vscode.window.showErrorMessage(t('SSH: {0} — {1}', what, messages[e.kind]), ...actions)
    if (pick === fallback) {
        await sftpFallback()
    } else if (pick === showLog) {
        ctx.showLog()
    }
}

function summaryMessage (s: ArchiveTransferSummary): string {
    return t('{0} files, {1} ({2} over SSH) in {3} s', s.files, formatBytes(s.bytes), formatBytes(s.transferred), s.seconds.toFixed(1))
}

// ---------------------------------------------------------------- download

async function remoteFolderArg (ctx: CommandContext, clicked: unknown): Promise<vscode.Uri | undefined> {
    if (clicked instanceof vscode.Uri && clicked.scheme === SFTP_SCHEME) {
        return clicked
    }
    const profile = await pickHost(ctx, t('Download a folder as an archive: pick a host'), { allowQuick: true })
    if (!profile) {
        return undefined
    }
    const remote = await askRemotePath(ctx, profile, t('Folder to download'))
    return remote ? sftpUri(profile.id, remote) : undefined
}

export async function downloadFolderArchive (ctx: CommandContext, clicked: unknown, args: DownloadArchiveArgs = {}): Promise<ArchiveTransferSummary | undefined> {
    const uri = await remoteFolderArg(ctx, clicked)
    if (!uri) {
        return undefined
    }
    const profile = profileOf(ctx, uri)
    const title = t('Download {0} as an archive', splitRemoteFolder(uri.path).name)

    let mode: 'extract' | 'save' | undefined = args.saveAs ? 'save' : args.to ? 'extract' : undefined
    if (!mode) {
        const picked = await vscode.window.showQuickPick([
            { label: t('$(folder) Extract into a local folder…'), mode: 'extract' as const, detail: t('Like Download, but the whole folder comes as one stream') },
            { label: t('$(file-zip) Save as .tar.gz…'), mode: 'save' as const, detail: t('Keep the archive as one file') },
        ], { title, ignoreFocusOut: true })
        mode = picked?.mode
    }
    if (!mode) {
        return undefined
    }
    const exclude = args.exclude ?? await pickExclusions(title)
    if (!exclude) {
        return undefined
    }

    const sftpDownload = (): Promise<unknown> => Promise.resolve(vscode.commands.executeCommand('dari.download', uri))
    return withConnection(ctx, profile, async conn => {
        const tar = await probeTar(ctx, profile, conn, title, sftpDownload)
        if (!tar) {
            return undefined
        }
        const remotePath = await resolveRealPath(conn, uri)
        const { name } = splitRemoteFolder(remotePath)
        const dest = await pickDownloadDest(args, mode, name, tar.gzip, title)
        if (!dest) {
            return undefined
        }

        const started = Date.now()
        try {
            const r = await withTransferProgress(title, 'download', (signal, onProgress) => downloadArchive(
                command => conn.openExec(command), remotePath, { gzip: tar.gzip, exclude, signal, onProgress },
                mode === 'extract' ? { kind: 'extract', dest, exclude } : { kind: 'save', file: dest },
            ))
            const summary = downloadSummary(r, started, mode === 'extract' ? path.join(dest, name) : dest)
            logTransfer(ctx, profile, uri.path, summary)
            void showDownloadDone(ctx, summary, mode === 'save')
            return summary
        } catch (e) {
            if (e instanceof CancelledError) {
                void vscode.window.showWarningMessage(mode === 'extract'
                    ? t('Download cancelled. Files already written stay in {0}.', path.join(dest, name))
                    : t('Download cancelled.'))
                return undefined
            }
            await reportTransferError(ctx, title, e, sftpDownload)
            return undefined
        }
    })
}

/** The folder tar should pack: for a symlinked folder the one it points to (tar would pack the link itself) */
async function resolveRealPath (conn: SshConnection, uri: vscode.Uri): Promise<string> {
    if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.SymbolicLink)) {
        return uri.path
    }
    const real = await conn.exec(`cd -- ${shellQuote(uri.path)} && pwd -P`)
    const resolved = real.stdout.toString('utf8').trim()
    return real.code === 0 && resolved.startsWith('/') && resolved !== '/' ? resolved : uri.path
}

/**
 * Where the download goes: the local folder to extract into (after the merge question when
 * <folder>/<name> exists), or the archive file to save; undefined when cancelled.
 */
async function pickDownloadDest (args: DownloadArchiveArgs, mode: 'extract' | 'save', name: string, gzip: boolean, title: string): Promise<string | undefined> {
    if (mode === 'extract') {
        const dest = args.to ?? (await vscode.window.showOpenDialog({
            title: t('Select a folder to download to'), canSelectFiles: false, canSelectFolders: true, openLabel: t('Save here'),
        }))?.[0]?.fsPath
        if (!dest) {
            return undefined
        }
        const into = path.join(dest, name)
        if (fs.existsSync(into) && !args.merge && !await confirmMerge(into)) {
            return undefined
        }
        return dest
    }
    const fileName = `${name}${gzip ? '.tar.gz' : '.tar'}`
    return args.saveAs ?? (await vscode.window.showSaveDialog({
        title,
        defaultUri: vscode.Uri.file(path.join(vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === 'file')?.uri.fsPath ?? os.homedir(), fileName)),
        filters: { [t('Archive')]: [gzip ? 'gz' : 'tar'] },
    }))?.fsPath
}

function downloadSummary (r: DownloadResult, started: number, target: string): ArchiveTransferSummary {
    const x = r.extracted
    return {
        direction: 'download',
        files: x?.files ?? r.entries,
        directories: x?.directories ?? 0,
        symlinks: x?.symlinks ?? 0,
        bytes: x?.bytes ?? r.transferred,
        transferred: r.transferred,
        seconds: (Date.now() - started) / 1000,
        target,
        linksNotCreated: x?.linksNotCreated ?? [],
        linksOutside: x?.linksOutside ?? [],
        warnings: r.warnings,
    }
}

async function showDownloadDone (ctx: CommandContext, s: ArchiveTransferSummary, saved: boolean): Promise<void> {
    if (s.linksNotCreated.length) {
        void vscode.window.showWarningMessage(t('{0} symbolic link(s) could not be created (on Windows this needs Developer Mode or administrator rights): {1}',
            s.linksNotCreated.length, s.linksNotCreated.slice(0, 5).join(', ')))
    }
    if (s.linksOutside.length) {
        ctx.logger.warn(`tar: links pointing outside the downloaded folder were not created: ${s.linksOutside.join(', ')}`)
        void vscode.window.showWarningMessage(t('{0} symbolic link(s) point outside the downloaded folder and were not created: {1}',
            s.linksOutside.length, s.linksOutside.slice(0, 5).join(', ')))
    }
    if (s.warnings) {
        ctx.logger.warn(`tar: ${s.warnings}`)
        void vscode.window.showWarningMessage(t('tar reported problems on the server (some files may be missing): {0}', s.warnings.split('\n')[0]))
    }
    const reveal = t('Open folder')
    const pick = await vscode.window.showInformationMessage(saved
        ? t('Saved {0}: {1}', path.basename(s.target), summaryMessage(s))
        : t('Downloaded {0}: {1}', path.basename(s.target), summaryMessage(s)), reveal)
    if (pick === reveal) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(s.target))
    }
}

// ---------------------------------------------------------------- upload

async function localFolderArg (clicked: unknown): Promise<string | undefined> {
    if (clicked instanceof vscode.Uri && clicked.scheme === 'file') {
        if ((await vscode.workspace.fs.stat(clicked)).type & vscode.FileType.Directory) {
            return clicked.fsPath
        }
        throw new Error(t('{0} is not a folder', clicked.fsPath))
    }
    const picked = await vscode.window.showOpenDialog({ title: t('Folder to upload as an archive'), canSelectFiles: false, canSelectFolders: true, openLabel: t('Upload') })
    return picked?.[0]?.fsPath
}

export async function uploadFolderArchive (ctx: CommandContext, clicked: unknown, args: UploadArchiveArgs = {}): Promise<ArchiveTransferSummary | undefined> {
    const folder = await localFolderArg(clicked)
    if (!folder) {
        return undefined
    }
    const name = path.basename(folder)
    const title = t('Upload {0} as an archive', name)
    const profile = args.host
        ? ctx.store.findByRef(args.host)
        : await pickHost(ctx, title, { allowQuick: true })
    if (!profile) {
        if (args.host) {
            throw new Error(t('Unknown host: {0}', args.host))
        }
        return undefined
    }
    const remote = args.remote ?? await askRemotePath(ctx, profile, t('Upload {0} into which folder?', name))
    if (!remote) {
        return undefined
    }
    const exclude = args.exclude ?? await pickExclusions(title)
    if (!exclude) {
        return undefined
    }
    return uploadInto(ctx, profile, folder, remote, exclude, args.merge ?? false)
}

async function uploadInto (ctx: CommandContext, profile: HostProfile, folder: string, remoteDir: string, exclude: string[], merge: boolean): Promise<ArchiveTransferSummary | undefined> {
    const name = path.basename(folder)
    const title = t('Upload {0} as an archive', name)
    const targetUri = sftpUri(profile.id, posixPath.join(remoteDir, name))
    const sftpUpload = async (): Promise<void> => {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('SFTP upload → {0}', remoteDir) },
            () => Promise.resolve(vscode.workspace.fs.copy(vscode.Uri.file(folder), targetUri, { overwrite: true })))
        ctx.fs.notifyChanged(targetUri, true)
    }
    return withConnection(ctx, profile, async conn => {
        const tar = await probeTar(ctx, profile, conn, title, sftpUpload)
        if (!tar) {
            return undefined
        }
        if (!merge && await exists(targetUri) && !await confirmMerge(targetUri.path)) {
            return undefined
        }
        const started = Date.now()
        try {
            const r = await withTransferProgress(title, 'upload', (signal, onProgress) =>
                uploadArchive(command => conn.openExec(command), folder, remoteDir, { gzip: tar.gzip, exclude, signal, onProgress }))
            const summary: ArchiveTransferSummary = {
                direction: 'upload',
                files: r.stats.files,
                directories: r.stats.directories,
                symlinks: r.stats.symlinks,
                bytes: r.stats.bytes,
                transferred: r.transferred,
                seconds: (Date.now() - started) / 1000,
                target: targetUri.path,
                linksNotCreated: [],
                linksOutside: [],
                warnings: r.stats.skipped.length ? t('{0} item(s) were not readable or not regular files: {1}', r.stats.skipped.length, r.stats.skipped.slice(0, 5).join(', ')) : '',
            }
            logTransfer(ctx, profile, folder, summary)
            if (summary.warnings) {
                void vscode.window.showWarningMessage(summary.warnings)
            }
            void vscode.window.showInformationMessage(t('Uploaded {0} to {1}: {2}', name, remoteDir, summaryMessage(summary)))
            return summary
        } catch (e) {
            if (e instanceof CancelledError) {
                void vscode.window.showWarningMessage(t('Upload cancelled. Files already extracted stay in {0}.', targetUri.path))
                return undefined
            }
            await reportTransferError(ctx, title, e, sftpUpload)
            return undefined
        } finally {
            ctx.fs.notifyChanged(targetUri, true)
        }
    })
}

/**
 * "Upload Folder…" with folders of many files: offers the archive upload instead.
 * Returns true when the folders were handled here (uploaded as archives, or the user cancelled).
 */
export async function offerArchiveUpload (ctx: CommandContext, folders: vscode.Uri[], dir: vscode.Uri): Promise<boolean> {
    const host = ctx.store.get(dir.authority)
    if (host && isFtpHost(host)) {
        // tar runs on the server over SSH; FTP hosts get the folders file by file
        return false
    }
    const local = folders.filter(f => f.scheme === 'file')
    if (!local.length || local.length !== folders.length) {
        return false
    }
    let biggest = { folder: local[0], count: 0 }
    for (const f of local) {
        const count = await countEntries(f.fsPath, ARCHIVE_SUGGEST_ENTRIES)
        if (count > biggest.count) {
            biggest = { folder: f, count }
        }
    }
    if (biggest.count < ARCHIVE_SUGGEST_ENTRIES) {
        return false
    }
    const archive = t('Upload as archive')
    const files = t('File by file')
    const pick = await vscode.window.showInformationMessage(
        t('{0} has {1} or more files and folders. Send it as one archive (tar)?', path.basename(biggest.folder.fsPath), ARCHIVE_SUGGEST_ENTRIES),
        { modal: true, detail: t('Much faster for many small files. Uses tar on the server; symlinks and permissions are kept.') },
        archive, files,
    )
    if (pick === files) {
        return false
    }
    if (pick !== archive) {
        return true
    }
    const profile = profileOf(ctx, dir)
    for (const f of local) {
        try {
            await uploadInto(ctx, profile, f.fsPath, dir.path, [], false)
        } catch (e) {
            reportError(ctx, t('Upload {0} as an archive', path.basename(f.fsPath)), e)
        }
    }
    return true
}
