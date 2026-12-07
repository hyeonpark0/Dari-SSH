/**
 * Other extensions that get in the way: earlier builds of this extension under other ids — the
 * pre-rename "SSH Tool" (idevel.vscode-ssh-tool), and Dari SSH under the publishers it had before
 * the Marketplace one, kopensource (idevel.dari-ssh, then hyeonpark0.dari-ssh) — register the
 * same sftp:// file system and their own SSH sidebar. When one activates first, registering sftp:// fails — that must not stop the rest of
 * the extension, and the user should learn why and how to fix it.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { errorMessage } from '../core/util'

/** This extension's id (publisher.name in package.json) */
export const EXTENSION_ID = 'kopensource.dari-ssh'

export const OLD_EXTENSIONS: readonly { id: string, name: string }[] = [
    { id: 'hyeonpark0.dari-ssh', name: 'Dari SSH' },
    { id: 'idevel.dari-ssh', name: 'Dari SSH' },
    { id: 'idevel.vscode-ssh-tool', name: 'SSH Tool' },
]

function installedOldExtensions (): { id: string, name: string }[] {
    return OLD_EXTENSIONS.filter(e => vscode.extensions.getExtension(e.id))
}

/** Registers the file system; returns false (and explains) when another extension owns the scheme. */
export function registerFileSystemSafely (
    scheme: string, provider: vscode.FileSystemProvider, logger: Logger, subscriptions: vscode.Disposable[],
): boolean {
    try {
        subscriptions.push(vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true }))
        return true
    } catch (e) {
        logger.error(`cannot register the ${scheme}:// file system: ${errorMessage(e)}`)
        if (!installedOldExtensions().length) {
            void vscode.window.showErrorMessage(t('SSH: another extension already handles {0}:// addresses, so remote folders and files of this extension are unavailable. Terminals and port forwarding still work.', scheme))
        }
        return false
    }
}

/** Offers to uninstall earlier builds of this extension that are still installed. */
export async function warnAboutOldExtension (fileSystemOk: boolean): Promise<void> {
    const old = installedOldExtensions()
    if (!old.length) {
        return
    }
    const names = old.map(e => `${e.name}, ${e.id}`).join('; ')
    const uninstall = t('Uninstall old version')
    const pick = await vscode.window.showWarningMessage(
        fileSystemOk
            ? t('SSH: the old version of this extension ({0}) is still installed. It adds a second SSH sidebar and can take over sftp:// addresses. Uninstall it?', names)
            : t('SSH: the old version of this extension ({0}) took over sftp:// addresses, so remote folders and files don\'t work here. Uninstall it and reload the window.', names),
        uninstall,
    )
    if (pick !== uninstall) {
        return
    }
    for (const e of old) {
        await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', e.id)
    }
    const reload = t('Reload window')
    if (await vscode.window.showInformationMessage(t('SSH: the old version was uninstalled. Reload the window to finish.'), reload) === reload) {
        await vscode.commands.executeCommand('workbench.action.reloadWindow')
    }
}
