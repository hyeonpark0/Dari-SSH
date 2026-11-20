/**
 * DATA-25: "Import from Tabby" — reads Tabby's config.yaml and adds its SSH profiles to dari.hosts.
 */
import * as fs from 'fs'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { randomId } from '../core/util'
import { convertTabbyConfig, defaultTabbyConfigPath, hasLoginScripts, withoutLoginScripts } from '../config/tabbyImport'
import { CommandContext } from './common'
import type { Register } from './commands'

interface HostPick extends vscode.QuickPickItem {
    entry: Record<string, unknown>
}

async function findConfig (): Promise<string | undefined> {
    const guess = defaultTabbyConfigPath(process.platform, process.env)
    if (fs.existsSync(guess)) {
        return guess
    }
    const picked = await vscode.window.showOpenDialog({
        title: t('Select Tabby\'s config.yaml'),
        canSelectMany: false,
        filters: { YAML: ['yaml', 'yml'] },
        openLabel: t('Import'),
    })
    return picked?.[0]?.fsPath
}

async function importFromTabby (ctx: CommandContext): Promise<void> {
    const file = await findConfig()
    if (!file) {
        return
    }
    const all = ctx.store.all()
    const ids = new Set(all.map(h => h.id))
    const result = convertTabbyConfig(
        await fs.promises.readFile(file, 'utf8'),
        id => ids.has(id),
        (host, port, user) => all.some(h => h.host === host && h.port === port && (h.user ?? '') === (user ?? '')),
        randomId,
    )
    if (result.encrypted) {
        throw new Error(t('Tabby\'s settings are encrypted (vault). Turn off "Encrypt config file" in Tabby → Settings → Vault, then import again.'))
    }
    for (const s of result.skipped) {
        ctx.logger.info(`Tabby import: skipped ${s.name} (${s.reason})`)
    }
    if (!result.hosts.length) {
        void vscode.window.showInformationMessage(result.skipped.length
            ? t('SSH: no new SSH profiles in {0} ({1} already in the host list or without an address).', file, result.skipped.length)
            : t('SSH: no SSH profiles in {0}.', file))
        return
    }
    const picks = await vscode.window.showQuickPick<HostPick>(result.hosts.map(entry => ({
        label: String(entry.name),
        description: `${entry.user ? `${String(entry.user)}@` : ''}${String(entry.host)}${entry.port ? `:${String(entry.port)}` : ''}`,
        detail: [entry.group, entry.jumpHost ? t('via {0}', String(entry.jumpHost)) : undefined, hasLoginScripts(entry) ? t('has login scripts') : undefined].filter(Boolean).join(' · ') || undefined,
        picked: true,
        entry,
    })), { title: t('Import from Tabby: {0}', file), canPickMany: true, placeHolder: t('Profiles to import') })
    if (!picks?.length) {
        return
    }
    let entries = picks.map(p => p.entry)
    // SEC-33: login scripts often hold passwords; settings.json is plain text and synced
    const scripted = entries.filter(hasLoginScripts)
    if (scripted.length) {
        const keep = t('Import with login scripts')
        const drop = t('Import without login scripts')
        const answer = await vscode.window.showWarningMessage(
            t('{0} of the profiles have login scripts: {1}', scripted.length, scripted.map(e => String(e.name)).join(', ')),
            {
                modal: true,
                detail: t('Login scripts often type a password (su, enable). Dari SSH keeps them in settings.json, which is plain text and is uploaded by Settings Sync. Import them only if they hold no passwords.'),
            },
            drop,
            keep,
        )
        if (!answer) {
            return
        }
        if (answer === drop) {
            entries = entries.map(withoutLoginScripts)
        }
    }
    await ctx.store.addHosts(entries)
    const shown = t('Show log')
    const pick = await vscode.window.showInformationMessage(
        t('SSH: imported {0} host(s) from Tabby. Saved passwords stay in Tabby; you are asked for them on the first connection.', picks.length),
        ...(result.skipped.length ? [shown] : []),
    )
    if (pick === shown) {
        ctx.showLog()
    }
}

export function registerImportCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('importTabby', t('Import from Tabby'), () => importFromTabby(ctx))]
}
