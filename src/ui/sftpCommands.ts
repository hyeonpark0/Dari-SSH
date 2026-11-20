/**
 * Explorer context commands for sftp:// files (SFTP-27…31).
 * Tabby's SFTP panel actions (download, upload, chmod, copy path) on the VS Code explorer.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { harmlessArgs } from '../core/unattended'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { openSshTerminal } from '../terminal/sshPty'
import { DownloadArchiveArgs, downloadFolderArchive, offerArchiveUpload, UploadArchiveArgs, uploadFolderArchive } from './archiveTransfer'
import { CommandContext } from './common'
import type { Register } from './commands'

/** Explorer passes (clicked, allSelected); the palette passes nothing (use the active editor). */
function targets (clicked: unknown, selected: unknown): vscode.Uri[] {
    const list = Array.isArray(selected) && selected.length ? selected : clicked ? [clicked] : []
    const uris = list.filter((u): u is vscode.Uri => u instanceof vscode.Uri && u.scheme === SFTP_SCHEME)
    if (!uris.length) {
        const active = vscode.window.activeTextEditor?.document.uri
        if (active?.scheme === SFTP_SCHEME) {
            return [active]
        }
        throw new Error(t('Select a remote (sftp) file or folder in the Explorer'))
    }
    return uris
}

async function isDirectory (uri: vscode.Uri): Promise<boolean> {
    return ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) !== 0
}

async function exists (uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri)
        return true
    } catch {
        return false
    }
}

/** Copies with progress; asks before overwriting. Works across file systems (sftp ↔ local). */
/** Copies with a progress notification, asking before overwriting; returns how many were copied */
export async function copyAll (pairs: { from: vscode.Uri, to: vscode.Uri }[], title: string): Promise<number> {
    let overwriteAll = false
    let done = 0
    const overwrite = t('Overwrite')
    const overwriteAllLabel = t('Overwrite all')
    const skip = t('Skip')
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        for (const { from, to } of pairs) {
            if (token.isCancellationRequested) {
                break
            }
            const name = posixPath.basename(from.path)
            if (!overwriteAll && await exists(to)) {
                const pick = await vscode.window.showWarningMessage(t('{0} already exists. Overwrite it?', name), { modal: true }, overwrite, overwriteAllLabel, skip)
                if (pick === overwriteAllLabel) {
                    overwriteAll = true
                } else if (pick !== overwrite) {
                    continue
                }
            }
            progress.report({ message: name, increment: 100 / pairs.length })
            await vscode.workspace.fs.copy(from, to, { overwrite: true })
            done++
        }
    })
    return done
}

async function download (clicked: unknown, selected: unknown): Promise<void> {
    const sources = targets(clicked, selected)
    const dest = await vscode.window.showOpenDialog({
        title: t('Select a folder to download to'),
        canSelectFiles: false,
        canSelectFolders: true,
        openLabel: t('Save here'),
    })
    if (!dest?.length) {
        return
    }
    const pairs = sources.map(from => ({ from, to: vscode.Uri.joinPath(dest[0], posixPath.basename(from.path)) }))
    const n = await copyAll(pairs, t('SFTP download'))
    const reveal = t('Open folder')
    const pick = await vscode.window.showInformationMessage(t('SFTP: downloaded {0} item(s).', n), reveal)
    if (pick === reveal) {
        await vscode.commands.executeCommand('revealFileInOS', pairs[0].to)
    }
}

async function upload (ctx: CommandContext, clicked: unknown, selected: unknown, folders: boolean): Promise<void> {
    const [target] = targets(clicked, selected)
    const dir = await isDirectory(target) ? target : target.with({ path: posixPath.dirname(target.path) })
    const files = await vscode.window.showOpenDialog({
        title: folders ? t('Folders to upload → {0}', dir.path) : t('Files to upload → {0}', dir.path),
        canSelectFiles: !folders,
        canSelectFolders: folders,
        canSelectMany: true,
        openLabel: t('Upload'),
    })
    if (!files?.length) {
        return
    }
    if (folders && await offerArchiveUpload(ctx, files, dir)) {
        return
    }
    const pairs = files.map(from => ({ from, to: vscode.Uri.joinPath(dir, posixPath.basename(from.path)) }))
    const n = await copyAll(pairs, t('SFTP upload → {0}', dir.path))
    void vscode.window.showInformationMessage(t('SFTP: uploaded {0} item(s) to {1}.', n, dir.path))
}

async function chmod (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    const uris = targets(clicked, selected)
    const current = await ctx.fs.permissions(uris[0])
    const value = await vscode.window.showInputBox({
        title: uris.length > 1
            ? t('Change permissions (chmod): {0} items', uris.length)
            : t('Change permissions (chmod): {0}', posixPath.basename(uris[0].path)),
        prompt: t('Octal permissions (e.g. 644 = rw-r--r--, 755 = rwxr-xr-x)'),
        value: current.toString(8).padStart(3, '0'),
        ignoreFocusOut: true,
        validateInput: v => (/^[0-7]{3,4}$/.test(v.trim()) ? undefined : t('3 or 4 octal digits (e.g. 644)')),
    })
    if (value === undefined) {
        return
    }
    for (const uri of uris) {
        await ctx.fs.chmod(uri, parseInt(value.trim(), 8))
    }
}

async function openTerminalHere (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    const [uri] = targets(clicked, selected)
    const profile = ctx.store.get(uri.authority)
    if (!profile) {
        throw new Error(t('Unknown host: {0}', uri.authority))
    }
    const dir = await isDirectory(uri) ? uri.path : posixPath.dirname(uri.path)
    openSshTerminal(profile, ctx.manager, ctx.logger, dir)
}

export function registerSftpCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('download', t('Download'), (clicked, selected) => download(clicked, selected)),
        reg('upload', t('Upload'), (clicked, selected) => upload(ctx, clicked, selected, false)),
        reg('uploadFolder', t('Upload folder'), (clicked, selected) => upload(ctx, clicked, selected, true)),
        // SEC-26: local and remote targets, `merge` and `exclude` only in test mode (the dialogs ask otherwise)
        reg('downloadArchive', t('Download as archive'), (clicked, _selected, args) =>
            downloadFolderArchive(ctx, clicked, harmlessArgs(ctx.testMode, (args ?? {}) as DownloadArchiveArgs, []))),
        reg('uploadArchive', t('Upload as archive'), (clicked, _selected, args) =>
            uploadFolderArchive(ctx, clicked, harmlessArgs(ctx.testMode, (args ?? {}) as UploadArchiveArgs, ['host']))),
        reg('chmod', t('Change permissions'), (clicked, selected) => chmod(ctx, clicked, selected)),
        reg('copyRemotePath', t('Copy remote path'), async (clicked, selected) => {
            const paths = targets(clicked, selected).map(u => u.path)
            await vscode.env.clipboard.writeText(paths.join('\n'))
        }),
        reg('openTerminalHere', t('Open terminal here'), (clicked, selected) => openTerminalHere(ctx, clicked, selected)),
    ]
}
