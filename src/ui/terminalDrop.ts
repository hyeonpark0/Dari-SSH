/**
 * Files and folders dropped on an SSH terminal are uploaded into the shell's current folder
 * (TERM-30) instead of their local paths being typed. `dari.terminal.dropUpload`: `ask` (default;
 * pick: upload here / another folder / type the paths), `upload` (one confirmation naming the items
 * and the folder, then upload) or `off` (VS Code's usual behavior: the path is typed).
 *
 * VS Code hands a terminal only the first of several dropped items, so TERM-32 also takes drops on
 * a host in the SSH host list (which gets all of them): they go into the current folder of that
 * host's open terminal, or a folder the user picks.
 *
 * When the current folder is known, "upload here" is the first, preselected choice: Enter uploads.
 *
 * SEC-27: a pasted local path that exists counts as a drop, and the server picks the current folder
 * (OSC 7 or the title), so nothing is uploaded before the user confirms.
 *
 * Uploads go over SFTP like the Explorer's upload (same overwrite questions; a folder with many
 * files is offered as one tar archive). Nothing is installed on the server.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { sftpUri } from '../sftp/sftpFileSystem'
import { DropUploadMode, dropItemNames, droppedPaths, dropUploadMode, expandHome, remoteTarget, titleFolder, uriList } from '../terminal/dropUpload'
import { SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import { offerArchiveUpload } from './archiveTransfer'
import { askRemotePath, CommandContext, reportError } from './common'
import { copyAll } from './sftpCommands'

function mode (): DropUploadMode {
    return dropUploadMode(vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('terminal.dropUpload', 'ask'))
}

/** The shell's current folder: reported by the shell (OSC 7), or read from a `user@host: dir` title */
export async function currentFolder (ctx: CommandContext, pty: SshPseudoterminal): Promise<string | undefined> {
    if (pty.cwdReported && pty.cwd) {
        return pty.cwd
    }
    const fromTitle = titleFolder(pty.shellTitle)
    if (!fromTitle) {
        return undefined
    }
    if (!fromTitle.dir.startsWith('~')) {
        return fromTitle.dir
    }
    // ~ is the home of the user in the title; only the login user's home is known
    if (fromTitle.user !== pty.loginUser) {
        return undefined
    }
    try {
        return expandHome(fromTitle.dir, await ctx.fs.homeDirectory(pty.profile.id))
    } catch {
        return undefined
    }
}

function describe (paths: string[]): string {
    const first = path.basename(paths[0]) || paths[0]
    return paths.length === 1 ? first : t('{0} and {1} more', first, paths.length - 1)
}

/** All the dropped names (up to a few) for the confirmation, so a pasted path is easy to spot */
function listNames (paths: string[]): string {
    const { names, more } = dropItemNames(paths)
    return more ? t('{0} and {1} more', names.join(', '), more) : names.join(', ')
}

interface FolderChoice {
    /** The current folder of the terminal, when known */
    known: string | undefined
    /** Where the folder picker starts when the user picks another folder */
    start: string | undefined
    /** `upload`: one confirmation; `ask`: also another folder */
    mode: DropUploadMode
    /** The dropped paths can be typed instead (a terminal drop) */
    canType: boolean
    /** Title of the question */
    title: string
}

/** Where to upload; undefined: cancelled, or 'type' to type the paths as VS Code would */
async function chooseFolder (ctx: CommandContext, profile: HostProfile, paths: string[], c: FolderChoice): Promise<string | 'type' | undefined> {
    const pickTitle = t('Upload {0} into which folder of {1}?', describe(paths), profile.name)
    const pickFolder = () => askRemotePath(ctx, profile, pickTitle, c.known ?? c.start, { selectLabel: t('Upload here') })
    if (!c.known && (c.mode === 'upload' || !c.canType)) {
        return pickFolder()
    }
    type Item = vscode.QuickPickItem & { action: 'here' | 'other' | 'type' }
    // SEC-27: the folder the shell is in is chosen by the server; upload there only once confirmed
    const here: Item[] = c.known
        ? [{
            label: `$(cloud-upload) ${t('Upload {0} item(s) to {1}', paths.length, c.known)}`,
            description: t('current folder of the shell'),
            detail: listNames(paths),
            action: 'here',
        }]
        : []
    const items: Item[] = [
        ...here,
        // `upload` is a single confirmation; `ask` also offers another folder
        ...(c.mode === 'ask' ? [{ label: `$(folder-opened) ${t('Upload to another folder…')}`, action: 'other' as const }] : []),
        ...(c.canType ? [{ label: `$(terminal) ${t('Type the path instead')}`, description: t('as VS Code does without Dari SSH'), action: 'type' as const }] : []),
    ]
    // TERM-32: the current folder is the first item and preselected, so Enter uploads there
    const pick = await vscode.window.showQuickPick(items, {
        title: c.title,
        placeHolder: c.known ? t('Enter uploads to {0}', c.known) : undefined,
    })
    if (!pick) {
        return undefined
    }
    if (pick.action === 'here') {
        return c.known
    }
    if (pick.action === 'type') {
        return 'type'
    }
    return pickFolder()
}

/** Uploads the dropped items into `dir`; returns how many were copied file by file (not as archives) */
export async function uploadDropped (ctx: CommandContext, profile: HostProfile, paths: string[], dir: string): Promise<number> {
    const hostId = profile.id
    const folders = paths.filter(p => {
        try {
            return fs.statSync(p).isDirectory()
        } catch {
            return false
        }
    })
    let rest = paths
    if (folders.length && await offerArchiveUpload(ctx, folders.map(f => vscode.Uri.file(f)), sftpUri(hostId, dir))) {
        // the folders went as archives (which report themselves) or the question was closed
        rest = paths.filter(p => !folders.includes(p))
    }
    const pairs = rest.map(p => ({ from: vscode.Uri.file(p), to: sftpUri(hostId, remoteTarget(dir, p)) }))
    const n = pairs.length ? await copyAll(pairs, t('SSH: uploading to {0}:{1}', profile.name, dir)) : 0
    ctx.logger.info(`Dropped on ${profile.name}: ${paths.join(', ')} → ${dir} (${n} uploaded file by file)`)
    if (n) {
        void vscode.window.showInformationMessage(t('SSH: uploaded {0} item(s) to {1}:{2}.', n, profile.name, dir))
    }
    return n
}

/** The pty's `drop` hook: true when `data` is dropped paths and is handled here */
export function handleDrop (ctx: CommandContext, pty: SshPseudoterminal, data: string): boolean {
    const m = mode()
    if (m === 'off') {
        return false
    }
    const paths = droppedPaths(data, p => fs.existsSync(p))
    if (!paths) {
        return false
    }
    void (async () => {
        try {
            const dir = await chooseFolder(ctx, pty.profile, paths, {
                known: await currentFolder(ctx, pty),
                start: pty.cwd,
                mode: m,
                canType: true,
                title: t('SSH: {0} dropped on the terminal of {1}', describe(paths), pty.profile.name),
            })
            if (dir === 'type') {
                pty.handleInput(data, false)
            } else if (dir) {
                await uploadDropped(ctx, pty.profile, paths, dir)
            }
        } catch (e) {
            reportError(ctx, t('Upload {0}', describe(paths)), e)
        }
    })()
    return true
}

/** The current folder of an open SSH terminal of `hostId`: the active terminal first, then the newest */
async function terminalFolder (ctx: CommandContext, hostId: string): Promise<{ known: string | undefined, start: string | undefined }> {
    const ptys = [vscode.window.activeTerminal, ...[...vscode.window.terminals].reverse()]
        .map(sshPtyFor)
        .filter((p): p is SshPseudoterminal => p?.profile.id === hostId)
    for (const pty of ptys) {
        const known = await currentFolder(ctx, pty)
        if (known) {
            return { known, start: known }
        }
    }
    return { known: undefined, start: ptys[0]?.cwd }
}

/**
 * TERM-32: local files and folders dropped on a host in the host list (a `text/uri-list`), all of
 * them, go into the current folder of that host's open terminal once confirmed (Enter), or into a
 * folder the user picks. Returns the folder uploaded into, or undefined.
 */
export async function dropOnHost (ctx: CommandContext, profile: HostProfile, list: string): Promise<string | undefined> {
    const paths = [...new Set(uriList(list)
        .map(u => vscode.Uri.parse(u))
        .filter(u => u.scheme === 'file')
        .map(u => u.fsPath)
        .filter(p => fs.existsSync(p)))]
    if (!paths.length) {
        void vscode.window.showInformationMessage(t('SSH: only files and folders of this computer can be dropped on a host to upload them.'))
        return undefined
    }
    try {
        const dir = await chooseFolder(ctx, profile, paths, {
            ...await terminalFolder(ctx, profile.id),
            mode: 'ask',
            canType: false,
            title: t('SSH: {0} dropped on {1}', describe(paths), profile.name),
        })
        if (!dir || dir === 'type') {
            return undefined
        }
        await uploadDropped(ctx, profile, paths, dir)
        return dir
    } catch (e) {
        reportError(ctx, t('Upload {0}', describe(paths)), e)
        return undefined
    }
}
