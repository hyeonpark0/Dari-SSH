/**
 * Other extensions that get in the way: the pre-rename build of this extension
 * (idevel.vscode-ssh-tool, "SSH Tool") registers the same sftp:// file system and its own SSH
 * sidebar. When it activates first, registering sftp:// fails — that must not stop the rest of
 * the extension, and the user should learn why and how to fix it.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { errorMessage } from '../core/util'

export const OLD_EXTENSION_ID = 'idevel.vscode-ssh-tool'

/** Registers the file system; returns false (and explains) when another extension owns the scheme. */
export function registerFileSystemSafely (
    scheme: string, provider: vscode.FileSystemProvider, logger: Logger, subscriptions: vscode.Disposable[],
): boolean {
    try {
        subscriptions.push(vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true }))
        return true
    } catch (e) {
        logger.error(`cannot register the ${scheme}:// file system: ${errorMessage(e)}`)
        if (!vscode.extensions.getExtension(OLD_EXTENSION_ID)) {
            void vscode.window.showErrorMessage(t('SSH: another extension already handles {0}:// addresses, so remote folders and files of this extension are unavailable. Terminals and port forwarding still work.', scheme))
        }
        return false
    }
}

/** Offers to uninstall the old "SSH Tool" build when it is still installed. */
export async function warnAboutOldExtension (fileSystemOk: boolean): Promise<void> {
    if (!vscode.extensions.getExtension(OLD_EXTENSION_ID)) {
        return
    }
    const uninstall = t('Uninstall old version')
    const pick = await vscode.window.showWarningMessage(
        fileSystemOk
            ? t('SSH: the old version of this extension (SSH Tool, {0}) is still installed. It adds a second SSH sidebar and can take over sftp:// addresses. Uninstall it?', OLD_EXTENSION_ID)
            : t('SSH: the old version of this extension (SSH Tool, {0}) took over sftp:// addresses, so remote folders and files don\'t work here. Uninstall it and reload the window.', OLD_EXTENSION_ID),
        uninstall,
    )
    if (pick !== uninstall) {
        return
    }
    await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', OLD_EXTENSION_ID)
    const reload = t('Reload window')
    if (await vscode.window.showInformationMessage(t('SSH: the old version was uninstalled. Reload the window to finish.'), reload) === reload) {
        await vscode.commands.executeCommand('workbench.action.reloadWindow')
    }
}
