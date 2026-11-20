/**
 * SFTP-25: browse the server's folders in a QuickPick instead of typing a path.
 * Typing a path (/…, ~/…, ../…) and pressing Enter jumps there; any other text filters the list.
 */
import * as vscode from 'vscode'
import { errorMessage, plainLabel } from '../core/util'
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { sftpUri } from '../sftp/sftpFileSystem'
import { BrowseMode, BrowserEntry, BrowserItem, browserItems, typedPath } from '../sftp/remoteBrowser'
import type { CommandContext } from './common'

interface Pick extends vscode.QuickPickItem {
    item?: BrowserItem
}

export interface BrowseOptions {
    title: string
    mode: BrowseMode
    /** Folder to start in; defaults to the host's remotePath, then the home folder */
    start?: string
    /** Label of the "use the current folder" entry in folder mode */
    selectLabel?: string
}

function toPick (item: BrowserItem, selectLabel: string): Pick {
    switch (item.kind) {
        case 'select': return { label: `$(check) ${selectLabel}`, description: item.path, item, alwaysShow: true }
        case 'up': return { label: '$(arrow-up) ..', description: item.path, item, alwaysShow: true }
        case 'home': return { label: `$(home) ${t('Home folder')}`, description: item.path, item }
        case 'directory': return { label: `$(folder) ${plainLabel(item.name)}`, item }
        case 'file': return { label: `$(file) ${plainLabel(item.name)}`, item }
    }
}

export async function browseRemote (ctx: CommandContext, profile: HostProfile, opts: BrowseOptions): Promise<string | undefined> {
    const home = await ctx.fs.homeDirectory(profile.id)
    const selectLabel = opts.selectLabel ?? t('Open this folder')
    const qp = vscode.window.createQuickPick<Pick>()
    qp.ignoreFocusOut = true
    qp.matchOnDescription = true
    qp.placeholder = t('Type to filter, or type a path (/, ~/, ../) and press Enter')
    let current = opts.start ?? profile.remotePath ?? home

    const isDirectory = async (path: string): Promise<boolean | undefined> => {
        try {
            return ((await ctx.fs.stat(sftpUri(profile.id, path))).type & vscode.FileType.Directory) !== 0
        } catch {
            return undefined
        }
    }

    const show = async (path: string): Promise<void> => {
        qp.busy = true
        try {
            const list = await ctx.fs.readDirectory(sftpUri(profile.id, path))
            const entries: BrowserEntry[] = list.map(([name, type]) => ({
                name,
                type: type & vscode.FileType.Directory ? 'directory' : type & vscode.FileType.File ? 'file' : 'other',
            }))
            current = path
            qp.title = `${opts.title}: ${current}`
            qp.value = ''
            qp.items = browserItems(current, entries, opts.mode, home).map(i => toPick(i, selectLabel))
        } catch (e) {
            qp.items = [
                { label: `$(error) ${t('Cannot open {0}: {1}', path, errorMessage(e))}`, alwaysShow: true },
                ...browserItems(current, [], opts.mode, home).map(i => toPick(i, selectLabel)),
            ]
        } finally {
            qp.busy = false
        }
    }

    return new Promise<string | undefined>(resolve => {
        let done = false
        const finish = (value: string | undefined): void => {
            if (!done) {
                done = true
                resolve(value)
                qp.hide()
            }
        }
        qp.onDidAccept(async () => {
            const typed = typedPath(current, qp.value, home)
            if (typed) {
                const dir = await isDirectory(typed)
                if (dir) {
                    await show(typed)
                } else if (dir === false && opts.mode === 'file') {
                    finish(typed)
                } else {
                    qp.items = [
                        { label: `$(error) ${dir === false ? t('{0} is not a folder', typed) : t('{0} does not exist', typed)}`, alwaysShow: true },
                        ...qp.items.filter(i => i.item),
                    ]
                }
                return
            }
            const item = qp.selectedItems[0]?.item
            if (!item) {
                return
            }
            if (item.kind === 'select' || item.kind === 'file') {
                finish(item.path)
            } else {
                await show(item.path)
            }
        })
        qp.onDidHide(() => {
            finish(undefined)
            qp.dispose()
        })
        qp.show()
        void show(current)
    })
}
