/**
 * Text a command prints on the server (a unit's status, its files…), shown in a read-only tab.
 */
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { sh } from '../sftp/shellFs'
import { CommandContext, withConnection } from './common'
import { showOutput } from './outputDocument'

/**
 * Runs `command` and shows what it printed in a tab titled `title`; returns the text. Nothing on
 * stdout is an error: its stderr (or exit code) is thrown.
 */
export async function showRemoteText (ctx: CommandContext, profile: HostProfile, command: string, title: string, language: string): Promise<string> {
    const r = await withConnection(ctx, profile, conn => conn.exec(sh(command), { maxBytes: 4 * 1024 * 1024 }))
    const text = r.stdout.toString('utf8')
    if (!text.trim()) {
        throw new Error(r.stderr.trim() || t('exit code {0}', String(r.code)))
    }
    await showOutput(title, text, language)
    return text
}
