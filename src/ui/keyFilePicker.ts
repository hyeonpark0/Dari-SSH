/**
 * Private key file picker shared by "Add host", the host editor and the authentication profiles.
 */
import * as os from 'os'
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'

/** Opens ~/.ssh and returns the chosen files' paths; undefined when cancelled or nothing was picked. */
export async function pickPrivateKeyFiles (title = t('Select private key files')): Promise<string[] | undefined> {
    const files = await vscode.window.showOpenDialog({
        title,
        defaultUri: vscode.Uri.file(posixPath.join(os.homedir().replace(/\\/g, '/'), '.ssh')),
        canSelectMany: true,
        openLabel: t('Use these keys'),
    })
    return files?.length ? files.map(f => f.fsPath) : undefined
}
