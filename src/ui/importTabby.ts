/**
 * DATA-25: "Import from Tabby" — reads Tabby's config.yaml and adds its SSH profiles to dari.hosts.
 */
import * as fs from 'fs'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { randomId } from '../core/util'
import { convertTabbyConfig, defaultTabbyConfigPath } from '../config/tabbyImport'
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
        detail: [entry.group, entry.jumpHost ? t('via {0}', String(entry.jumpHost)) : undefined].filter(Boolean).join(' · ') || undefined,
        picked: true,
        entry,
    })), { title: t('Import from Tabby: {0}', file), canPickMany: true, placeHolder: t('Profiles to import') })
    if (!picks?.length) {
        return
    }
    await ctx.store.addHosts(picks.map(p => p.entry))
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
