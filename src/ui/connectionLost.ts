/**
 * UI-35: when the connection behind open remote folders or files drops (network, server restart,
 * keepalive timeout), say so and offer to reconnect — otherwise the explorer just shows errors.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { CommandContext, reportError } from './common'

export function watchLostConnections (ctx: CommandContext): vscode.Disposable {
    const asking = new Set<string>()
    return ctx.fs.onDidLoseConnection(async hostId => {
        const ofHost = (uri: vscode.Uri): boolean => uri.scheme === SFTP_SCHEME && uri.authority === hostId
        const roots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri).filter(ofHost)
        const docs = vscode.workspace.textDocuments.map(d => d.uri).filter(ofHost)
        if ((!roots.length && !docs.length) || asking.has(hostId)) {
            return
        }
        asking.add(hostId)
        const name = ctx.store.get(hostId)?.name ?? hostId
        ctx.logger.warn(`connection to ${name} lost while remote files were open`)
        const reconnect = t('Reconnect')
        let pick: string | undefined
        try {
            pick = await vscode.window.showWarningMessage(
                t('SSH: the connection to {0} was lost. Its remote files cannot be read or saved until it reconnects.', name),
                reconnect,
            )
        } finally {
            asking.delete(hostId)
        }
        if (pick === reconnect) {
            try {
                await ctx.fs.reconnect(hostId, [...roots, ...docs])
            } catch (e) {
                reportError(ctx, t('Reconnect'), e)
            }
        }
    })
}
