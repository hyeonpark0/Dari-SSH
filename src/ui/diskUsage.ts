/**
 * "Disk Usage…": what fills a remote folder, largest first, measured on the server (du), so
 * nothing is downloaded. Open a folder to go down, ".." to go up; per entry: open a terminal
 * there, copy the path, delete (with a confirmation that shows the size). Results are kept while
 * the list is open, so going back up is instant.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import { sftpUri, SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { sh } from '../sftp/shellFs'
import { bar, canDelete, deleteCommand, DiskEntry, diskUsageScript, DiskUsage, formatKb, normalizeDir, parseDiskUsage } from '../ssh/diskUsage'
import { askRemotePath, CommandContext, hostArg, withConnection } from './common'
import type { Register } from './commands'

async function measure (ctx: CommandContext, profile: HostProfile, dir: string, signal: AbortSignal): Promise<DiskUsage> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec(sh(diskUsageScript(dir)), { signal, maxBytes: 16 * 1024 * 1024 })
        return parseDiskUsage(dir, r.stdout.toString('utf8'), r.stderr)
    })
}

interface EntryPick extends vscode.QuickPickItem {
    entry?: DiskEntry
    up?: string
}

function summary (u: DiskUsage): string {
    const parts = [t('{0} in total', formatKb(u.totalKb))]
    if (u.disk) {
        parts.push(t('disk {0}: {1} of {2} used, {3} free', u.disk.mount, formatKb(u.disk.usedKb), formatKb(u.disk.sizeKb), formatKb(u.disk.availKb)))
    }
    if (u.unreadable) {
        parts.push(t('{0} folders could not be read (no permission)', String(u.unreadable)))
    }
    return parts.join(' · ')
}

async function confirmDelete (profile: HostProfile, e: DiskEntry): Promise<boolean> {
    const yes = t('Delete')
    const question = e.dir
        ? t('Delete the folder {0} and everything in it ({1}) on {2}?', e.path, formatKb(e.kb), profile.name)
        : t('Delete the file {0} ({1}) on {2}?', e.path, formatKb(e.kb), profile.name)
    return await vscode.window.showWarningMessage(question, { modal: true, detail: t('It is removed on the server right away (rm -rf); there is no trash to restore it from.') }, yes) === yes
}

async function showDiskUsage (ctx: CommandContext, profile: HostProfile, startDir: string): Promise<void> {
    const qp = vscode.window.createQuickPick<EntryPick>()
    qp.matchOnDescription = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Measure again') }
    qp.buttons = [refresh]
    const terminal: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('terminal'), tooltip: t('Open terminal here') }
    const copy: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: t('Copy path') }
    const trash: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Delete…') }
    const cache = new Map<string, DiskUsage>()
    let dir = normalizeDir(startDir)
    let abort: AbortController | undefined
    let disposed = false
    /** Hidden on purpose (delete confirmation), shown again afterwards */
    let suspended = false

    const render = (u: DiskUsage): void => {
        qp.title = t('Disk usage: {0} ({1})', u.path, profile.name)
        qp.placeholder = summary(u)
        const items: EntryPick[] = []
        if (u.path !== '/') {
            items.push({ label: '$(arrow-up) ..', description: posixPath.dirname(u.path), up: posixPath.dirname(u.path), alwaysShow: true })
        }
        const total = Math.max(u.totalKb, 1)
        for (const e of u.entries) {
            items.push({
                label: `$(${e.mount ? 'database' : e.dir ? 'folder' : 'file'}) ${plainLabel(e.name)}`,
                description: e.mount ? t('another disk — open it to measure') : formatKb(e.kb),
                detail: e.mount ? undefined : `${bar(e.kb / total)} ${Math.round(e.kb / total * 100)}%`,
                buttons: [...e.dir ? [terminal] : [], copy, ...canDelete(e.path) ? [trash] : []],
                entry: e,
            })
        }
        qp.items = items
    }

    const open = async (target: string, force = false): Promise<void> => {
        abort?.abort()
        dir = normalizeDir(target)
        const cached = force ? undefined : cache.get(dir)
        if (cached) {
            render(cached)
            return
        }
        const mine = new AbortController()
        abort = mine
        qp.title = t('Disk usage: {0} ({1})', dir, profile.name)
        qp.items = []
        qp.placeholder = t('Measuring {0} on the server… (large folders take a while)', dir)
        qp.busy = true
        try {
            const u = await measure(ctx, profile, dir, mine.signal)
            cache.set(u.path, u)
            if (abort === mine && !disposed) {
                render(u)
            }
        } catch (e) {
            if (abort === mine && !disposed && !mine.signal.aborted) {
                qp.placeholder = t('Could not measure {0}: {1}', dir, errorMessage(e))
            }
        } finally {
            if (abort === mine) {
                qp.busy = false
            }
        }
    }

    const remove = async (e: DiskEntry): Promise<void> => {
        suspended = true
        qp.hide()
        let r
        try {
            if (!await confirmDelete(profile, e)) {
                return
            }
            r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Deleting {0}…', e.path) }, () =>
                withConnection(ctx, profile, conn => conn.exec(sh(deleteCommand(e.path)))))
        } finally {
            suspended = false
            if (!disposed) {
                qp.show()
            }
        }
        ctx.fs.notifyDeleted(sftpUri(profile.id, e.path))
        // Sizes above it changed: measure them again when visited
        for (const key of [...cache.keys()]) {
            if (e.path === key || e.path.startsWith(key === '/' ? '/' : `${key}/`) || key.startsWith(`${e.path}/`)) {
                cache.delete(key)
            }
        }
        if (r.code !== 0) {
            void vscode.window.showErrorMessage(t('Could not delete everything in {0}: {1}', e.path, r.stderr.trim().split('\n').slice(0, 3).join(' / ') || t('exit code {0}', String(r.code))))
        } else {
            void vscode.window.setStatusBarMessage(`$(check) ${t('Deleted {0} ({1})', e.path, formatKb(e.kb))}`, 5000)
        }
        await open(dir, true)
    }

    qp.onDidTriggerButton(b => b === refresh && void open(dir, true))
    qp.onDidTriggerItemButton(ev => {
        const e = ev.item.entry
        if (!e) {
            return
        }
        if (ev.button === copy) {
            void vscode.env.clipboard.writeText(e.path)
            void vscode.window.setStatusBarMessage(t('Copied {0}', e.path), 3000)
        } else if (ev.button === terminal) {
            void vscode.commands.executeCommand('dari.openTerminalHere', sftpUri(profile.id, e.path))
        } else if (ev.button === trash) {
            remove(e).catch(err => void vscode.window.showErrorMessage(errorMessage(err)))
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (!pick) {
            return
        }
        if (pick.up) {
            void open(pick.up)
        } else if (pick.entry?.dir || pick.entry?.mount) {
            void open(pick.entry.path)
        } else if (pick.entry) {
            void vscode.commands.executeCommand('vscode.open', sftpUri(profile.id, pick.entry.path))
        }
        qp.value = ''
    })
    const closed = new Promise<void>(resolve => qp.onDidHide(() => {
        if (!suspended) {
            disposed = true
            abort?.abort()
            qp.dispose()
            resolve()
        }
    }))
    qp.show()
    void open(dir)
    await closed
}

/** A folder from the explorer (sftp://), or a host and a folder picked on it */
async function diskUsage (ctx: CommandContext, arg: unknown): Promise<void> {
    if (arg instanceof vscode.Uri && arg.scheme === SFTP_SCHEME) {
        const profile = ctx.store.get(arg.authority)
        if (!profile) {
            throw new Error(t('Unknown host: {0}', arg.authority))
        }
        const stat = await vscode.workspace.fs.stat(arg)
        await showDiskUsage(ctx, profile, stat.type & vscode.FileType.Directory ? arg.path : posixPath.dirname(arg.path))
        return
    }
    const profile = await hostArg(ctx, arg, t('SSH: Disk usage'), false)
    if (!profile) {
        return
    }
    const path = typeof (arg as { path?: unknown } | undefined)?.path === 'string'
        ? (arg as { path: string }).path
        : await askRemotePath(ctx, profile, t('{0}: folder to measure', profile.name), '/', { selectLabel: t('Measure this folder') })
    if (path) {
        await showDiskUsage(ctx, profile, path)
    }
}

export function registerDiskUsageCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('diskUsage', t('Disk usage'), arg => diskUsage(ctx, arg))]
}
