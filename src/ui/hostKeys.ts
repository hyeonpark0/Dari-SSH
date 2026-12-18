/**
 * Host key manager (local side; nothing runs on the server but a connection that stops before login).
 *
 * "Manage Host Keys…" lists the trusted host keys of ~/.ssh/known_hosts and of the extension storage
 * with their fingerprints and the hosts that use them. Per entry: copy the fingerprint, re-check
 * (connect and compare the server's current key with the stored one, then replace it after
 * confirming — the "server was reinstalled" case) and remove. "Forget Host Key" on a host removes
 * all its keys like `ssh-keygen -R`. Every change to known_hosts is confirmed and keeps
 * `known_hosts.old`. A changed key is never accepted while connecting; that prompt only links here.
 *
 * `executeCommand('dari.manageHostKeys', { host | profileId, port?, action })` with action
 * `list` | `recheck` | `forget` | `replace` returns the result without showing anything.
 * SEC-26: outside test mode `forget` and `replace` ask first, as "Forget Host Key" and
 * "Re-check" do (and return nothing).
 */
import * as os from 'os'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { HostProfile, PROFILE_DEFAULTS } from '../config/profile'
import { defaultServerHostKeyAlgorithms, supportedAlgorithms } from '../ssh/algorithms'
import { HostKeyCatalog, HostKeyCheck, HostKeyRecord, preferredHostKeyAlgorithms, profilesForRecord, recordsForHost, recordTarget } from '../ssh/hostKeyCatalog'
import { knownHostName } from '../ssh/knownHosts'
import { runsUnattended } from '../core/unattended'
import { CommandContext, hostArg, resolveHost } from './common'
import type { Register } from './commands'

export type HostKeyAction = 'list' | 'recheck' | 'forget' | 'replace'

interface HostKeyArgs {
    action?: unknown
    profileId?: unknown
    host?: unknown
    port?: unknown
}

/** One stored entry as returned to executeCommand callers */
export interface HostKeyListItem {
    source: 'file' | 'extension'
    line: number
    hosts: string
    hashed: boolean
    marker?: string
    keyType: string
    fingerprint: string
    /** Ids of the host profiles the entry applies to */
    profiles: string[]
}

export interface HostKeyCheckResult {
    status: HostKeyCheck['status']
    current: { keyType: string, fingerprint: string }
    stored: { source: 'file' | 'extension', keyType: string, fingerprint: string, marker?: string }[]
}

export interface HostKeyReplaceResult extends HostKeyCheckResult {
    replaced: boolean
    removed: number
    backup?: string
}

function tildify (file: string): string {
    const home = os.homedir()
    return file.toLowerCase().startsWith(home.toLowerCase()) ? '~' + file.slice(home.length).replace(/\\/g, '/') : file
}

function addressOf (p: { host: string, port: number }): string {
    return p.port === 22 ? p.host : `${p.host}:${p.port}`
}

/** A profile for an address that is not in the host list (direct connection) */
function addressProfile (host: string, port: number): HostProfile {
    return {
        ...PROFILE_DEFAULTS,
        id: `hostkey:${host}:${port}`,
        name: addressOf({ host, port }),
        host,
        port,
        privateKeys: [],
        source: 'quick',
        unsupported: [],
    }
}

function targetFromArgs (ctx: CommandContext, a: HostKeyArgs): HostProfile | undefined {
    const profile = resolveHost(ctx, a)
    if (profile) {
        return profile
    }
    if (typeof a.host === 'string' && a.host.trim()) {
        const port = typeof a.port === 'number' ? a.port : 22
        return addressProfile(a.host.trim(), port)
    }
    return undefined
}

function toListItem (r: HostKeyRecord, profiles: HostProfile[]): HostKeyListItem {
    return {
        source: r.source,
        line: r.line,
        hosts: r.hosts,
        hashed: r.hashed,
        ...(r.marker ? { marker: r.marker } : {}),
        keyType: r.keyType,
        fingerprint: r.fingerprint,
        profiles: profilesForRecord(r, profiles).map(p => p.id),
    }
}

function toCheckResult (c: HostKeyCheck): HostKeyCheckResult {
    return {
        status: c.status,
        current: { keyType: c.current.type, fingerprint: c.current.fingerprint },
        stored: c.stored.map(r => ({ source: r.source, keyType: r.keyType, fingerprint: r.fingerprint, ...(r.marker ? { marker: r.marker } : {}) })),
    }
}

/** Connects (no login) and compares the key the server presents now with the stored ones. */
async function recheck (ctx: CommandContext, catalog: HostKeyCatalog, profile: HostProfile): Promise<HostKeyCheck> {
    const stored = await catalog.forHost(profile.host, profile.port)
    const prefer = preferredHostKeyAlgorithms(stored.filter(r => !r.marker).map(r => r.keyType), defaultServerHostKeyAlgorithms(), supportedAlgorithms('serverHostKey'))
    const key = await ctx.manager.probeHostKey(profile, prefer)
    ctx.logger.info(`host key re-check ${knownHostName(profile.host, profile.port)}: ${key.type} ${key.fingerprint}`)
    return catalog.compare(profile.host, profile.port, key)
}

// ---- without UI (executeCommand callers, E2E) ------------------------------------------------

async function runAction (ctx: CommandContext, catalog: HostKeyCatalog, action: HostKeyAction, profile: HostProfile | undefined): Promise<unknown> {
    if (action === 'list') {
        const records = await catalog.list()
        const shown = profile ? recordsForHost(records, profile.host, profile.port) : records
        return shown.map(r => toListItem(r, ctx.store.all()))
    }
    if (!profile) {
        throw new Error(t('Host key manager: give a host or profileId for "{0}"', action))
    }
    if (action === 'forget') {
        return catalog.forget(profile.host, profile.port)
    }
    const check = await recheck(ctx, catalog, profile)
    if (action === 'recheck') {
        return toCheckResult(check)
    }
    if (check.status === 'revoked') {
        throw new Error(t('{0} presents a revoked host key; it cannot be trusted', addressOf(profile)))
    }
    if (check.status === 'known') {
        return { ...toCheckResult(check), replaced: false, removed: 0 } satisfies HostKeyReplaceResult
    }
    const r = await catalog.replace(profile.host, profile.port, check.current.type, check.current.base64)
    ctx.logger.info(`host key of ${knownHostName(profile.host, profile.port)} replaced (${r.removed} entries removed)`)
    return { ...toCheckResult(check), replaced: true, removed: r.removed, ...(r.backup ? { backup: r.backup } : {}) } satisfies HostKeyReplaceResult
}

// ---- interactive -------------------------------------------------------------------------------

function sourceLabel (ctx: CommandContext, r: HostKeyRecord): string {
    return r.source === 'file' ? `${tildify(ctx.knownHosts.filePath)}:${r.line}` : t('Extension storage')
}

function recordHostsLabel (r: HostKeyRecord, users: HostProfile[]): string {
    if (!r.hashed) {
        return r.hosts
    }
    return users.length
        ? t('{0} (hashed entry)', knownHostName(users[0].host, users[0].port))
        : t('Hashed entry {0}…', r.hosts.slice(0, 14))
}

function storedLines (ctx: CommandContext, records: HostKeyRecord[]): string {
    if (!records.length) {
        return t('(none)')
    }
    return records.map(r => `${r.marker ? `@${r.marker} ` : ''}${r.keyType} ${r.fingerprint}  (${sourceLabel(ctx, r)})`).join('\n')
}

/** Which host to connect to when re-checking an entry: a host profile that uses it, else its address. */
function recheckTarget (r: HostKeyRecord, users: HostProfile[]): HostProfile | undefined {
    if (users.length) {
        return users[0]
    }
    const target = recordTarget(r)
    return target ? addressProfile(target.host, target.port) : undefined
}

async function copyFingerprint (fingerprint: string): Promise<void> {
    await vscode.env.clipboard.writeText(fingerprint)
    vscode.window.setStatusBarMessage(t('$(copy) Copied {0}', fingerprint), 4000)
}

async function recheckInteractive (ctx: CommandContext, catalog: HostKeyCatalog, profile: HostProfile): Promise<void> {
    const check = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('Checking the host key of {0}…', profile.name) },
        () => recheck(ctx, catalog, profile),
    )
    const where = addressOf(profile)
    const current = `${check.current.type} ${check.current.fingerprint}`
    if (check.status === 'known') {
        void vscode.window.showInformationMessage(t('The host key of {0} ({1}) matches the stored key.', profile.name, where), { modal: true, detail: current })
        return
    }
    if (check.status === 'revoked') {
        void vscode.window.showErrorMessage(t('{0} ({1}) presents a revoked host key', profile.name, where), {
            modal: true,
            detail: t('This key is marked as revoked in known_hosts and cannot be trusted.\n\n{0}', current),
        })
        return
    }
    let saved: string
    if (check.status === 'changed') {
        const replace = t('Replace key')
        const pick = await vscode.window.showWarningMessage(t('The host key of {0} ({1}) is different from the stored key', profile.name, where), {
            modal: true,
            detail: t('Stored:\n{0}\n\nServer now:\n{1}\n\nReplace it only if you know why it changed (for example, the server was reinstalled). Otherwise someone may be intercepting the connection.\n"Replace key" removes every stored key of {2} (the previous known_hosts is kept as {3}) and trusts the key the server shows now.', storedLines(ctx, check.stored), current, where, tildify(ctx.knownHosts.backupPath)),
        }, replace)
        if (pick !== replace) {
            return
        }
        const r = await catalog.replace(profile.host, profile.port, check.current.type, check.current.base64)
        saved = r.backup
            ? t('Replaced the host key of {0}. Previous known_hosts: {1}', where, tildify(r.backup))
            : t('Replaced the host key of {0}.', where)
    } else {
        const trust = t('Trust and save')
        const pick = await vscode.window.showWarningMessage(t('No stored key of this type for {0} ({1})', profile.name, where), {
            modal: true,
            detail: t('Server now:\n{0}\n\nStored:\n{1}\n\nCheck that this fingerprint matches the one your server administrator gave you. "Trust and save" adds it to {2}.', current, storedLines(ctx, check.stored), tildify(ctx.knownHosts.filePath)),
        }, trust)
        if (pick !== trust) {
            return
        }
        await ctx.knownHosts.add(profile.host, profile.port, check.current.type, check.current.base64)
        saved = t('Saved the host key of {0}.', where)
    }
    void vscode.window.showInformationMessage(saved)
}

async function removeInteractive (ctx: CommandContext, catalog: HostKeyCatalog, r: HostKeyRecord, users: HostProfile[]): Promise<boolean> {
    const remove = t('Remove')
    const where = r.source === 'file'
        ? t('It is removed from {0} (line {1}). ssh and other programs use this file too: they will ask about this server again on the next connection. The previous file is kept as {2}.', tildify(ctx.knownHosts.filePath), r.line, tildify(ctx.knownHosts.backupPath))
        : t('It is removed from the extension storage. The next connection asks about this server again.')
    const pick = await vscode.window.showWarningMessage(t('Remove this host key?'), {
        modal: true,
        detail: `${recordHostsLabel(r, users)}\n${r.marker ? `@${r.marker} ` : ''}${r.keyType} ${r.fingerprint}\n\n${where}`,
    }, remove)
    if (pick !== remove) {
        return false
    }
    const result = await catalog.remove(r)
    if (!result.removed) {
        throw new Error(t('The entry was not found any more; the file may have been changed by another program'))
    }
    return true
}

export async function forgetHostKeyInteractive (ctx: CommandContext, catalog: HostKeyCatalog, profile: HostProfile): Promise<void> {
    const where = addressOf(profile)
    const records = await catalog.forHost(profile.host, profile.port)
    if (!records.some(r => !r.marker)) {
        void vscode.window.showInformationMessage(t('No stored host key for {0} ({1}).', profile.name, where))
        return
    }
    const forget = t('Forget')
    const pick = await vscode.window.showWarningMessage(t('Forget the host key of {0} ({1})?', profile.name, where), {
        modal: true,
        detail: t('{0}\n\nEvery key stored for {1} is removed from {2} and from the extension storage, like "ssh-keygen -R" (revoked and cert-authority lines stay). The next connection asks you to check the fingerprint again. The previous file is kept as {3}.', storedLines(ctx, records), where, tildify(ctx.knownHosts.filePath), tildify(ctx.knownHosts.backupPath)),
    }, forget)
    if (pick !== forget) {
        return
    }
    const r = await catalog.forget(profile.host, profile.port)
    const parts = [t('Removed {0} host key entries of {1}.', r.removed, where)]
    if (r.patternOnly) {
        parts.push(t('{0} wildcard entries still match it and were left unchanged.', r.patternOnly))
    }
    void vscode.window.showInformationMessage(parts.join(' '))
}

interface KeyItem extends vscode.QuickPickItem {
    record?: HostKeyRecord
    users?: HostProfile[]
    recheck?: HostProfile
}

type KeyCommand = 'copy' | 'recheck' | 'remove'

/** The list; resolves with the chosen entry and the button pressed (undefined: the entry was accepted). */
function pickKey (title: string, items: KeyItem[], placeholder: string): Promise<{ item: KeyItem, command?: KeyCommand } | undefined> {
    const buttons: Record<KeyCommand, vscode.QuickInputButton> = {
        copy: { iconPath: new vscode.ThemeIcon('copy'), tooltip: t('Copy fingerprint') },
        recheck: { iconPath: new vscode.ThemeIcon('sync'), tooltip: t('Re-check now') },
        remove: { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Remove…') },
    }
    for (const item of items) {
        if (item.record) {
            item.buttons = [buttons.copy, ...(recheckTarget(item.record, item.users ?? []) ? [buttons.recheck] : []), buttons.remove]
        }
    }
    return new Promise(resolve => {
        const qp = vscode.window.createQuickPick<KeyItem>()
        let result: { item: KeyItem, command?: KeyCommand } | undefined
        qp.title = title
        qp.placeholder = placeholder
        qp.matchOnDescription = true
        qp.matchOnDetail = true
        qp.items = items
        qp.onDidTriggerItemButton(e => {
            const command = (Object.keys(buttons) as KeyCommand[]).find(k => buttons[k] === e.button)
            result = { item: e.item, command }
            qp.hide()
        })
        qp.onDidAccept(() => {
            const item = qp.selectedItems[0]
            if (item) {
                result = { item }
                qp.hide()
            }
        })
        qp.onDidHide(() => {
            qp.dispose()
            resolve(result)
        })
        qp.show()
    })
}

/** The list items: "Re-check now" for a focused host, then one entry per stored key */
function hostKeyItems (ctx: CommandContext, focus: HostProfile | undefined, records: HostKeyRecord[], profiles: HostProfile[]): KeyItem[] {
    const items: KeyItem[] = []
    if (focus) {
        items.push({
            label: t('$(sync) Re-check {0} now', focus.name),
            detail: t('Connects without logging in and compares the key the server shows with the stored one'),
            recheck: focus,
            alwaysShow: true,
        })
    }
    for (const r of records) {
        const users = profilesForRecord(r, profiles)
        const icon = r.marker === 'revoked' ? 'error' : r.marker === 'cert-authority' ? 'workspace-trusted' : 'key'
        items.push({
            label: `$(${icon}) ${recordHostsLabel(r, users)}`,
            description: `${r.marker ? `@${r.marker} ` : ''}${r.keyType}  ${r.fingerprint}`,
            detail: [sourceLabel(ctx, r), users.length ? t('Used by: {0}', users.map(p => p.name).join(', ')) : t('Not used by a host in the list')].join(' · '),
            record: r,
            users,
        })
    }
    return items
}

/** The action menu of one stored key (when it was accepted rather than a button pressed) */
async function pickRecordCommand (ctx: CommandContext, record: HostKeyRecord, users: HostProfile[], target: HostProfile | undefined): Promise<KeyCommand | undefined> {
    const actions: (vscode.QuickPickItem & { command: KeyCommand })[] = [
        { label: t('$(copy) Copy fingerprint'), description: record.fingerprint, command: 'copy' },
        ...(target ? [{ label: t('$(sync) Re-check now'), description: t('connects to {0} without logging in', addressOf(target)), command: 'recheck' as const }] : []),
        { label: t('$(trash) Remove…'), description: sourceLabel(ctx, record), command: 'remove' },
    ]
    return (await vscode.window.showQuickPick(actions, { title: recordHostsLabel(record, users), placeHolder: `${record.keyType} ${record.fingerprint}` }))?.command
}

async function manageInteractive (ctx: CommandContext, catalog: HostKeyCatalog, focus: HostProfile | undefined): Promise<void> {
    for (;;) {
        const profiles = ctx.store.all()
        const all = await catalog.list()
        const records = focus ? recordsForHost(all, focus.host, focus.port) : all
        const items = hostKeyItems(ctx, focus, records, profiles)
        if (!items.length) {
            void vscode.window.showInformationMessage(t('No host keys are stored yet ({0}).', tildify(ctx.knownHosts.filePath)))
            return
        }
        const title = focus ? t('SSH: Host keys of {0} ({1})', focus.name, addressOf(focus)) : t('SSH: Manage host keys')
        const picked = await pickKey(title, items, t('Type to filter by host, key type or fingerprint'))
        if (!picked) {
            return
        }
        const { item } = picked
        if (item.recheck) {
            await recheckInteractive(ctx, catalog, item.recheck)
            return
        }
        const record = item.record!
        const users = item.users ?? []
        const target = recheckTarget(record, users)
        const command = picked.command ?? await pickRecordCommand(ctx, record, users, target)
        if (command === 'copy') {
            await copyFingerprint(record.fingerprint)
            return
        }
        if (command === 'recheck' && target) {
            await recheckInteractive(ctx, catalog, target)
            return
        }
        if (command === 'remove') {
            await removeInteractive(ctx, catalog, record, users)
        }
        // Back to the list (after a removal, or when the action menu was closed)
    }
}

export function registerHostKeyCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    const catalog = new HostKeyCatalog(ctx.knownHosts)
    return [
        reg('manageHostKeys', t('Manage host keys'), async (arg?: unknown): Promise<unknown> => {
            const a: HostKeyArgs = arg && typeof arg === 'object' ? arg as HostKeyArgs : {}
            const target = targetFromArgs(ctx, a)
            if (a.action === 'list' || a.action === 'recheck' || a.action === 'forget' || a.action === 'replace') {
                if (runsUnattended(ctx.testMode, a.action, ['list', 'recheck']) || !target) {
                    return runAction(ctx, catalog, a.action, target)
                }
                await (a.action === 'forget' ? forgetHostKeyInteractive(ctx, catalog, target) : recheckInteractive(ctx, catalog, target))
                return undefined
            }
            await manageInteractive(ctx, catalog, target)
            return undefined
        }),
        reg('forgetHostKey', t('Forget host key'), async (arg?: unknown): Promise<void> => {
            const profile = await hostArg(ctx, arg, t('SSH: Forget host key'))
            if (profile) {
                await forgetHostKeyInteractive(ctx, catalog, profile)
            }
        }),
    ]
}
