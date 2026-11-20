/**
 * SEC-29: "Replace Trusted FTPS Certificate…" on an FTPS host (host list menu, Command Palette, and
 * the button of the "certificate has CHANGED" dialog). The work is in FtpConnections.
 *
 * `executeCommand('dari.replaceFtpCertificate', { profileId, action: 'check' })` returns what the
 * server shows and what is trusted, without dialogs and without changing anything. There is no
 * argument that replaces a certificate without the confirmation.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { CommandContext, pickHost, resolveHost } from './common'
import type { Register } from './commands'

function isFtpsHost (p: HostProfile): boolean {
    return p.protocol === 'ftps' || p.protocol === 'ftps-implicit'
}

export function registerFtpCertificateCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('replaceFtpCertificate', t('Replace trusted FTPS certificate'), async (arg?: unknown): Promise<unknown> => {
            const ftp = ctx.fs.ftp
            if (!ftp) {
                return undefined
            }
            let profile = resolveHost(ctx, arg)
            if (!profile) {
                if (!ctx.store.all().some(isFtpsHost)) {
                    void vscode.window.showInformationMessage(t('There are no FTPS hosts in the host list.'))
                    return undefined
                }
                profile = await pickHost(ctx, t('FTP: Replace trusted certificate'), { allowQuick: false, filter: isFtpsHost })
            }
            if (!profile) {
                return undefined
            }
            if (!isFtpsHost(profile)) {
                throw new Error(t('{0} is not an FTPS host', profile.name))
            }
            if (arg && typeof arg === 'object' && (arg as { action?: unknown }).action === 'check') {
                return ftp.certificateStatus(profile)
            }
            return ftp.replaceCertificate(profile)
        }),
    ]
}
