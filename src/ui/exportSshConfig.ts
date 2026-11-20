/**
 * DATA-26: "Export Hosts to SSH Config…" — writes Dari hosts as OpenSSH `Host` blocks to the
 * clipboard, a new document, or a managed block in ~/.ssh/config (or another file) that is
 * replaced in place on the next export. The generation itself is in config/sshConfigExport.ts.
 */
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { describeProfile, HostProfile } from '../config/profile'
import { buildSshConfigExport, ExportedHost, MANAGED_BEGIN, upsertManagedBlock } from '../config/sshConfigExport'
import { CommandContext } from './common'
import type { Register } from './commands'
import { GroupNode, HostNode, SectionNode } from './hostTree'

export type ExportDestination = 'clipboard' | 'document' | 'file'

/** Command arguments (tests, keybindings): host ids, where to, and the file for "file" (SEC-26: test mode only) */
export interface ExportArgs {
    hosts?: string[]
    destination?: ExportDestination
    file?: string
}

export interface ExportResult {
    hosts: ExportedHost[]
    text: string
    file?: string
    backup?: string
    /** The file already had a Dari SSH block, which was replaced */
    replaced?: boolean
}

interface HostPick extends vscode.QuickPickItem {
    profile?: HostProfile
}

function tildify (file: string): string {
    const home = os.homedir()
    return file.startsWith(home + path.sep) ? `~${file.slice(home.length).replace(/\\/g, '/')}` : file
}

function byGroupThenName (a: HostProfile, b: HostProfile): number {
    return (a.group ?? '').localeCompare(b.group ?? '') || a.name.localeCompare(b.name)
}

/** Hosts the command was started on: a host, a group or a section of the host list, or ids */
function hostsFromArg (ctx: CommandContext, arg: unknown): HostProfile[] | undefined {
    if (arg instanceof HostNode) {
        return [arg.profile]
    }
    if (arg instanceof GroupNode || arg instanceof SectionNode) {
        return [...arg.hosts].sort(byGroupThenName)
    }
    const ids = (arg as ExportArgs | undefined)?.hosts
    if (Array.isArray(ids)) {
        return ids.map(id => {
            const p = ctx.store.get(id)
            if (!p) {
                throw new Error(t('Host not found: {0}', id))
            }
            return p
        })
    }
    return undefined
}

async function pickHosts (ctx: CommandContext): Promise<HostProfile[] | undefined> {
    const mine = [...ctx.store.userHosts()].sort(byGroupThenName)
    const fromConfig = [...ctx.store.sshConfigHosts()].sort(byGroupThenName)
    if (!mine.length && !fromConfig.length) {
        void vscode.window.showInformationMessage(t('SSH: there are no hosts to export.'))
        return undefined
    }
    const items: HostPick[] = []
    let group: string | undefined
    for (const p of mine) {
        if (!items.length || (p.group ?? '') !== group) {
            group = p.group ?? ''
            items.push({ label: group || t('My hosts'), kind: vscode.QuickPickItemKind.Separator })
        }
        items.push({ label: p.name, description: describeProfile(p), picked: true, profile: p })
    }
    if (fromConfig.length) {
        items.push({ label: '~/.ssh/config', kind: vscode.QuickPickItemKind.Separator })
        for (const p of fromConfig) {
            items.push({
                label: p.name,
                description: describeProfile(p),
                detail: t('Already in ~/.ssh/config, so not ticked (it would be there twice)'),
                picked: false,
                profile: p,
            })
        }
    }
    const picks = await vscode.window.showQuickPick(items, {
        title: t('Export Hosts to SSH Config'),
        placeHolder: t('Hosts to export (jump hosts they use are added)'),
        canPickMany: true,
        matchOnDescription: true,
    })
    return picks?.flatMap(p => (p.profile ? [p.profile] : []))
}

interface DestinationPick extends vscode.QuickPickItem {
    destination: ExportDestination
    file?: string
}

async function pickDestination (ctx: CommandContext): Promise<{ destination: ExportDestination, file?: string } | undefined> {
    const configFile = ctx.store.sshConfigPath()
    const pick = await vscode.window.showQuickPick<DestinationPick>([
        {
            label: t('$(file-code) Update {0}', tildify(configFile)),
            detail: t('Adds or replaces the Dari SSH block; the rest of the file stays as it is and a backup is kept'),
            destination: 'file',
            file: configFile,
        },
        { label: t('$(folder-opened) Another file…'), detail: t('For example a file you Include from ~/.ssh/config'), destination: 'file' },
        { label: t('$(clippy) Copy to clipboard'), destination: 'clipboard' },
        { label: t('$(new-file) Open as a new document'), destination: 'document' },
    ], { title: t('Export Hosts to SSH Config') })
    if (!pick) {
        return undefined
    }
    if (pick.destination === 'file' && !pick.file) {
        const uri = await vscode.window.showSaveDialog({
            title: t('File to put the Dari SSH block in (the rest of the file is kept)'),
            defaultUri: vscode.Uri.file(path.join(path.dirname(configFile), 'dari.conf')),
            saveLabel: t('Export'),
        })
        return uri ? { destination: 'file', file: uri.fsPath } : undefined
    }
    return { destination: pick.destination, file: pick.file }
}

/** Puts the hosts into the managed block of `file`: backup first, everything else kept. */
async function writeManagedBlock (file: string, hostsText: string): Promise<{ backup?: string, replaced: boolean }> {
    let current: string | undefined
    try {
        current = await fsp.readFile(file, 'utf8')
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw e
        }
    }
    const update = upsertManagedBlock(current ?? '', hostsText)
    if (current === undefined) {
        // ssh refuses config files others can write; ~/.ssh itself is 700
        await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        await fsp.writeFile(file, update.text, { mode: 0o600, flag: 'wx' })
        return { replaced: false }
    }
    const backup = `${file}.dari-backup`
    await fsp.copyFile(file, backup)
    await fsp.writeFile(file, update.text)
    return { backup, replaced: update.replaced }
}

async function documentLanguage (): Promise<string> {
    return (await vscode.languages.getLanguages()).includes('ssh_config') ? 'ssh_config' : 'plaintext'
}

async function exportHosts (ctx: CommandContext, arg: unknown): Promise<ExportResult | undefined> {
    const args = (arg && typeof arg === 'object' && !(arg instanceof HostNode) && !(arg instanceof GroupNode) && !(arg instanceof SectionNode))
        ? arg as ExportArgs
        : undefined
    const selected = hostsFromArg(ctx, arg) ?? await pickHosts(ctx)
    if (!selected?.length) {
        return undefined
    }
    const chosen = new Set(selected.map(p => p.id))
    const out = buildSshConfigExport(selected, {
        lookup: ref => ctx.store.findByRef(ref),
        // ~/.ssh/config already defines these aliases
        reserved: ctx.store.sshConfigHosts().filter(p => !chosen.has(p.id)).map(p => p.name),
    })
    // SEC-26: writing a file without the picker only in test mode; clipboard and document need no question
    const target = args?.destination && runsUnattended(ctx.testMode, args.destination, ['clipboard', 'document'])
        ? { destination: args.destination, file: args.file ?? (args.destination === 'file' ? ctx.store.sshConfigPath() : undefined) }
        : await pickDestination(ctx)
    if (!target) {
        return undefined
    }
    const jumps = out.hosts.filter(h => h.addedAsJump).map(h => h.name)
    const jumpNote = jumps.length ? ` ${t('Jump hosts they use were added: {0}.', jumps.join(', '))}` : ''
    const count = out.hosts.length
    ctx.logger.info(`export to ssh config: ${out.hosts.map(h => `${h.name} → ${h.alias}`).join(', ')} (${target.destination}${target.file ? ` ${target.file}` : ''})`)

    if (target.destination === 'clipboard') {
        await vscode.env.clipboard.writeText(out.text)
        void vscode.window.showInformationMessage(t('SSH: copied {0} host(s) as SSH config.', count) + jumpNote)
        return { hosts: out.hosts, text: out.text }
    }
    if (target.destination === 'document') {
        const doc = await vscode.workspace.openTextDocument({ language: await documentLanguage(), content: out.text })
        await vscode.window.showTextDocument(doc)
        return { hosts: out.hosts, text: out.text }
    }
    const file = target.file!
    const written = await writeManagedBlock(file, out.text)
    const open = t('Open file')
    void vscode.window.showInformationMessage(
        (written.replaced
            ? t('SSH: updated {0} host(s) in the Dari SSH block of {1}.', count, tildify(file))
            : t('SSH: exported {0} host(s) to {1}.', count, tildify(file))) + jumpNote,
        open,
    ).then(async pick => {
        if (pick === open) {
            const doc = await vscode.workspace.openTextDocument(file)
            const line = doc.getText().split(/\r?\n/).findIndex(l => l.trim() === MANAGED_BEGIN)
            await vscode.window.showTextDocument(doc, { selection: new vscode.Range(Math.max(line, 0), 0, Math.max(line, 0), 0) })
        }
    })
    return { hosts: out.hosts, text: out.text, file, ...written }
}

export function registerExportCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('exportSshConfig', t('Export Hosts to SSH Config'), arg => exportHosts(ctx, arg))]
}
