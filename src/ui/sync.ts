/**
 * Local folder ↔ server folder links (`dari.sync`, user settings only — a repository cannot choose
 * where its files are uploaded): link wizard, upload on save, upload / download, compare.
 */
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled } from '../core/util'
import { HostProfile } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { sftpUri } from '../sftp/sftpFileSystem'
import { localPathInside } from '../sftp/safeNames'
import { DEFAULT_IGNORE, findLink, isIgnored, linkAt, linkToSetting, parseSyncLinks, remotePathFor, SyncLink } from '../sync/syncMap'
import { addRemoteFolder, askRemotePath, CommandContext, pickHost } from './common'
import type { Register } from './commands'

function config (): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION)
}

function links (): SyncLink[] {
    return parseSyncLinks(config().inspect('sync')?.globalValue)
}

async function saveLinks (list: SyncLink[]): Promise<void> {
    await config().update('sync', list.length ? list.map(linkToSetting) : undefined, vscode.ConfigurationTarget.Global)
}

function hostOf (ctx: CommandContext, link: SyncLink): HostProfile {
    const h = ctx.store.findByRef(link.host)
    if (!h) {
        throw new Error(t('Host "{0}" of the link to {1} is not in the host list', link.host, link.local))
    }
    return h
}

/** Local file → its link and the server URI */
function target (ctx: CommandContext, local: vscode.Uri): { link: SyncLink, host: HostProfile, relative: string, remote: vscode.Uri } | undefined {
    const found = findLink(links(), local.fsPath, process.platform)
    if (!found) {
        return undefined
    }
    const host = hostOf(ctx, found.link)
    return { ...found, host, remote: sftpUri(host.id, remotePathFor(found.link, found.relative)) }
}

function selection (clicked: unknown, selected: unknown): vscode.Uri[] {
    const list = Array.isArray(selected) && selected.length ? selected : clicked ? [clicked] : []
    const uris = list.filter((u): u is vscode.Uri => u instanceof vscode.Uri && u.scheme === 'file')
    const active = vscode.window.activeTextEditor?.document.uri
    return uris.length ? uris : active?.scheme === 'file' ? [active] : []
}

// ---- status bar flash after an upload on save ----

let flash: vscode.StatusBarItem | undefined
let flashTimer: ReturnType<typeof setTimeout> | undefined

function showFlash (text: string, tooltip: string, error = false): void {
    flash ??= vscode.window.createStatusBarItem('dari.sync', vscode.StatusBarAlignment.Left, 48)
    flash.name = t('SSH upload')
    flash.text = text
    flash.tooltip = tooltip
    flash.backgroundColor = error ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined
    flash.show()
    if (flashTimer) {
        clearTimeout(flashTimer)
    }
    flashTimer = setTimeout(() => flash?.hide(), error ? 15000 : 4000)
}

async function uploadFile (local: vscode.Uri, remote: vscode.Uri): Promise<void> {
    await vscode.workspace.fs.createDirectory(remote.with({ path: path.posix.dirname(remote.path) }))
    await vscode.workspace.fs.writeFile(remote, await vscode.workspace.fs.readFile(local))
}

/** Keeps `dari.hasSyncLinks` current for the Explorer menus */
function trackLinkContext (): vscode.Disposable {
    const update = (): void => {
        void vscode.commands.executeCommand('setContext', 'dari.hasSyncLinks', links().length > 0)
    }
    update()
    return vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration(`${CONFIG_SECTION}.sync`)) {
            update()
        }
    })
}

/**
 * Linked folders stand out in the Explorer: their own color (theme color
 * `dari.linkedFolderForeground`), a badge (⇅ upload on save, ↑ manual) and the target in the tooltip.
 */
class LinkedFolderDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
    private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>()
    readonly onDidChangeFileDecorations = this.emitter.event
    private shown: vscode.Uri[] = []
    private readonly sub: vscode.Disposable

    constructor () {
        this.shown = links().map(l => vscode.Uri.file(l.local))
        this.sub = vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(`${CONFIG_SECTION}.sync`)) {
                // Old and new folders both need a refresh
                const now = links().map(l => vscode.Uri.file(l.local))
                this.emitter.fire([...this.shown, ...now])
                this.shown = now
            }
        })
    }

    provideFileDecoration (uri: vscode.Uri): vscode.FileDecoration | undefined {
        if (uri.scheme !== 'file') {
            return undefined
        }
        const link = linkAt(links(), uri.fsPath, process.platform)
        if (!link) {
            return undefined
        }
        return new vscode.FileDecoration(
            link.uploadOnSave ? '⇅' : '↑',
            link.uploadOnSave
                ? t('Linked with {0}:{1} — saved files are uploaded', link.host, link.remote)
                : t('Linked with {0}:{1} — upload manually', link.host, link.remote),
            new vscode.ThemeColor('dari.linkedFolderForeground'),
        )
    }

    dispose (): void {
        this.sub.dispose()
        this.emitter.dispose()
    }
}

export function watchSaves (ctx: CommandContext): vscode.Disposable {
    const decorations = new LinkedFolderDecorations()
    return vscode.Disposable.from(trackLinkContext(), onSave(ctx), decorations, vscode.window.registerFileDecorationProvider(decorations))
}

function onSave (ctx: CommandContext): vscode.Disposable {
    return vscode.workspace.onDidSaveTextDocument(async doc => {
        if (doc.uri.scheme !== 'file') {
            return
        }
        let to
        try {
            to = target(ctx, doc.uri)
        } catch (e) {
            showFlash(`$(error) ${t('Upload failed')}`, errorMessage(e), true)
            return
        }
        if (!to || !to.link.uploadOnSave || !to.relative || isIgnored(to.relative, to.link.ignore)) {
            return
        }
        showFlash(`$(sync~spin) ${path.basename(doc.uri.fsPath)}`, t('Uploading to {0}…', `${to.host.name}:${to.remote.path}`))
        try {
            await uploadFile(doc.uri, to.remote)
            showFlash(`$(cloud-upload) ${t('Uploaded')}`, t('{0} → {1}', path.basename(doc.uri.fsPath), `${to.host.name}:${to.remote.path}`))
        } catch (e) {
            ctx.logger.warn(`upload on save failed: ${doc.uri.fsPath}: ${errorMessage(e)}`)
            showFlash(`$(error) ${t('Upload failed')}`, errorMessage(e), true)
            void vscode.window.showErrorMessage(t('SSH: could not upload {0} to {1}: {2}', path.basename(doc.uri.fsPath), to.host.name, errorMessage(e)))
        }
    })
}

// ---- commands ----

async function linkFolder (ctx: CommandContext, clicked: unknown): Promise<void> {
    let folder = clicked instanceof vscode.Uri && clicked.scheme === 'file' ? clicked : vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === 'file')?.uri
    if (folder && (await vscode.workspace.fs.stat(folder)).type & vscode.FileType.File) {
        folder = folder.with({ path: path.posix.dirname(folder.path) })
    }
    if (!folder) {
        const pick = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, title: t('Local folder to link') })
        folder = pick?.[0]
    }
    if (!folder) {
        return
    }
    const host = await pickHost(ctx, t('SSH: Link {0} with a server folder', path.basename(folder.fsPath)), { allowQuick: false })
    if (!host) {
        return
    }
    const remote = await askRemotePath(ctx, host, t('{0}: folder for {1}', host.name, path.basename(folder.fsPath)), undefined, { selectLabel: t('Link with this folder') })
    if (!remote) {
        return
    }
    const on = t('Upload on save (recommended)')
    const off = t('Only when I upload')
    const mode = await vscode.window.showQuickPick([on, off], { title: t('When should saved files go to the server?') })
    if (!mode) {
        return
    }
    const list = links().filter(l => !(path.resolve(l.local) === path.resolve(folder!.fsPath)))
    list.push({ local: folder.fsPath, host: host.name, remote, uploadOnSave: mode === on, ignore: DEFAULT_IGNORE })
    await saveLinks(list)
    const upload = t('Upload the folder now')
    const pick = await vscode.window.showInformationMessage(
        t('SSH: {0} is linked with {1}:{2}. {3}', path.basename(folder.fsPath), host.name, remote, mode === on ? t('Saved files are uploaded automatically.') : ''),
        upload,
    )
    if (pick === upload) {
        await transfer(ctx, [folder], 'upload')
    }
}

/** Every file below `uri` (or `uri` itself), relative paths with "/" */
async function listFiles (uri: vscode.Uri, link: SyncLink, base: string, token: vscode.CancellationToken): Promise<string[]> {
    const st = await vscode.workspace.fs.stat(uri)
    if (!(st.type & vscode.FileType.Directory)) {
        return isIgnored(base, link.ignore) ? [] : [base]
    }
    const out: string[] = []
    for (const [name, type] of await vscode.workspace.fs.readDirectory(uri)) {
        if (token.isCancellationRequested) {
            break
        }
        const rel = base ? `${base}/${name}` : name
        if (isIgnored(rel, link.ignore)) {
            continue
        }
        const child = vscode.Uri.joinPath(uri, name)
        if (type & vscode.FileType.Directory) {
            out.push(...await listFiles(child, link, rel, token))
        } else if (type & vscode.FileType.File) {
            out.push(rel)
        }
    }
    return out
}

async function transfer (ctx: CommandContext, uris: vscode.Uri[], direction: 'upload' | 'download'): Promise<void> {
    if (!uris.length) {
        throw new Error(t('Pick a file or folder inside a linked folder'))
    }
    for (const uri of uris) {
        const to = target(ctx, uri)
        if (!to) {
            const linkNow = t('Link with a server folder…')
            if (await vscode.window.showWarningMessage(t('{0} is not inside a folder linked with a server.', uri.fsPath), linkNow) === linkNow) {
                await linkFolder(ctx, uri)
            }
            return
        }
        const localRoot = vscode.Uri.file(to.link.local)
        const remoteRoot = sftpUri(to.host.id, to.link.remote)
        if (direction === 'download') {
            const ok = t('Download and overwrite')
            const answer = await vscode.window.showWarningMessage(
                t('Download {0} from {1}? Local files with the same name are overwritten.', to.relative || path.basename(to.link.local), to.host.name),
                { modal: true }, ok)
            if (answer !== ok) {
                return
            }
        }
        const done = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification, cancellable: true,
            title: direction === 'upload' ? t('SSH: uploading to {0}…', to.host.name) : t('SSH: downloading from {0}…', to.host.name),
        }, async (progress, token) => {
            const source = direction === 'upload' ? uri : to.remote
            const files = await listFiles(source, to.link, to.relative, token)
            let n = 0
            for (const rel of files) {
                if (token.isCancellationRequested) {
                    break
                }
                // SEC-18: never a file outside the linked folder, whatever the server calls it
                const inside = localPathInside(localRoot.fsPath, rel)
                if (!inside) {
                    ctx.logger.warn(`sync: skipped ${JSON.stringify(rel)}, it would be outside ${localRoot.fsPath}`)
                    continue
                }
                const local = vscode.Uri.file(inside)
                const remote = remoteRoot.with({ path: path.posix.join(remoteRoot.path, rel) })
                progress.report({ message: rel, increment: 100 / Math.max(files.length, 1) })
                if (direction === 'upload') {
                    await uploadFile(local, remote)
                } else {
                    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(local.fsPath)))
                    await vscode.workspace.fs.writeFile(local, await vscode.workspace.fs.readFile(remote))
                }
                n++
            }
            return n
        })
        void vscode.window.showInformationMessage(direction === 'upload'
            ? t('SSH: uploaded {0} file(s) to {1}.', done, to.host.name)
            : t('SSH: downloaded {0} file(s) from {1}.', done, to.host.name))
    }
}

async function compare (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    const [uri] = selection(clicked, selected)
    const to = uri && target(ctx, uri)
    if (!uri || !to) {
        throw new Error(t('Pick a file inside a folder linked with a server'))
    }
    await vscode.commands.executeCommand('vscode.diff', uri, to.remote, t('{0} (this PC ↔ {1})', path.basename(uri.fsPath), to.host.name))
}

async function manageLinks (ctx: CommandContext): Promise<void> {
    const list = links()
    if (!list.length) {
        const add = t('Link a folder…')
        if (await vscode.window.showInformationMessage(t('SSH: no local folders are linked with a server yet. Right-click a folder in the Explorer → "Link with Server Folder…".'), add) === add) {
            await linkFolder(ctx, undefined)
        }
        return
    }
    const remove = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Remove link') }
    const toggle = { iconPath: new vscode.ThemeIcon('sync'), tooltip: t('Upload on save on/off') }
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { index: number }>()
    const render = (): void => {
        qp.items = links().map((l, index) => ({
            label: `$(folder) ${path.basename(l.local)}  →  ${l.host}:${l.remote}`,
            description: l.uploadOnSave ? t('upload on save') : t('manual'),
            detail: l.local,
            buttons: [toggle, remove],
            index,
        }))
    }
    render()
    qp.title = t('SSH: Linked folders')
    qp.placeholder = t('Pick one to open its server folder in the Explorer; buttons switch upload on save or remove the link')
    qp.onDidTriggerItemButton(async e => {
        const all = links()
        if (e.button === remove) {
            all.splice(e.item.index, 1)
        } else {
            all[e.item.index] = { ...all[e.item.index], uploadOnSave: !all[e.item.index].uploadOnSave }
        }
        await saveLinks(all)
        render()
    })
    qp.onDidAccept(async () => {
        const l = links()[qp.selectedItems[0]?.index ?? -1]
        qp.hide()
        if (l) {
            await addRemoteFolder(ctx, hostOf(ctx, l), l.remote)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
}

export function registerSyncCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    const run = (fn: () => Promise<void>) => async () => {
        try {
            await fn()
        } catch (e) {
            if (!isCancelled(e)) {
                throw e
            }
        }
    }
    return [
        reg('linkFolder', t('Link with server folder'), clicked => linkFolder(ctx, clicked)),
        reg('uploadToServer', t('Upload to server'), (clicked, selected) => run(() => transfer(ctx, selection(clicked, selected), 'upload'))()),
        reg('downloadFromServer', t('Download from server'), (clicked, selected) => run(() => transfer(ctx, selection(clicked, selected), 'download'))()),
        reg('compareWithServer', t('Compare with server'), (clicked, selected) => compare(ctx, clicked, selected)),
        reg('manageLinks', t('Linked folders'), () => manageLinks(ctx)),
    ]
}
