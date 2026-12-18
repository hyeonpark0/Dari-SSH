/**
 * DATA-28: "Manage Authentication Profiles" — add, edit, rename and delete the named login details
 * in `dari.authProfiles` with quick picks and input boxes, and save or delete a profile's password.
 * Hosts pick a profile in the host editor; the merge itself is in config/authProfiles.ts.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { AuthProfile, checkAuthProfileName, hostsUsingAuthProfile } from '../config/authProfiles'
import { AUTH_MODES, AuthMode, HostProfile } from '../config/profile'
import { authProfilePasswordKey } from '../config/secrets'
import { authLabels, CommandContext } from './common'
import type { Register } from './commands'
import { openHostEditor } from './hostEditor'
import { pickPrivateKeyFiles } from './keyFilePicker'

/**
 * Command arguments for tests; without them the command asks with quick picks. SEC-26: outside
 * test mode they only open the profile's menu (`id`) or the add steps (`add`), nothing changes unasked.
 */
export interface AuthProfileArgs {
    action: 'add' | 'update' | 'setPassword' | 'forgetPassword' | 'delete'
    id?: string
    name?: string
    user?: string
    auth?: AuthMode
    privateKeys?: string[]
    agentForward?: boolean
    password?: string
    /** For delete: copy the profile's login details into the hosts that use it (default: just detach them) */
    copyToHosts?: boolean
}

type Item = vscode.QuickPickItem & { key: string }

function authLabel (mode: AuthMode | undefined): string {
    return authLabels()[mode ?? 'auto'].label.replace(/\$\([^)]+\)\s*/, '')
}

/** `deploy · Private key · 2 keys` */
export function describeAuthProfile (p: AuthProfile): string {
    const parts = [p.user ?? t('(user asked when connecting)'), authLabel(p.auth)]
    if (p.privateKeys?.length) {
        parts.push(t('{0} key(s)', p.privateKeys.length))
    }
    if (p.agentForward) {
        parts.push(t('Agent forwarding'))
    }
    return parts.join(' · ')
}

function usedBy (ctx: CommandContext, id: string): { id: string, name: string }[] {
    return hostsUsingAuthProfile(ctx.store.rawHosts(), id)
}

function requireProfile (ctx: CommandContext, id: string | undefined): AuthProfile {
    const p = id ? ctx.store.getAuthProfile(id) : undefined
    if (!p) {
        throw new Error(t('Authentication profile not found: {0}', String(id)))
    }
    return p
}

async function askName (ctx: CommandContext, title: string, value?: string, exceptId?: string): Promise<string | undefined> {
    const v = await vscode.window.showInputBox({
        title,
        prompt: t('Name of the authentication profile (e.g. "deploy key", "admin password")'),
        value: value ?? '',
        ignoreFocusOut: true,
        validateInput: s => checkAuthProfileName(s, ctx.store.authProfiles(), exceptId),
    })
    return v?.trim()
}

async function askUser (title: string, value?: string): Promise<string | undefined> {
    return vscode.window.showInputBox({
        title,
        prompt: t('User name (leave empty to be asked when connecting; environment variables such as $USER work)'),
        value: value ?? '',
        ignoreFocusOut: true,
    })
}

async function askAuth (title: string, current?: AuthMode): Promise<AuthMode | undefined> {
    const labels = authLabels()
    const pick = await vscode.window.showQuickPick(AUTH_MODES.map(m => ({ ...labels[m], mode: m, picked: m === (current ?? 'auto') })), { title, placeHolder: t('Authentication method') })
    return pick?.mode
}

/** Picks the profile's key files; cancelled with keys set: asks whether to clear the list */
async function askPrivateKeys (ctx: CommandContext, title: string, p: AuthProfile): Promise<void> {
    const paths = await pickPrivateKeyFiles(t('Select private key files (cancel to be asked whether to clear the key list)'))
    if (paths) {
        await ctx.store.updateAuthProfile(p.id, { privateKeys: paths })
    } else if (p.privateKeys?.length) {
        const clear = t('Clear the key list (auto-detect)')
        if (await vscode.window.showQuickPick([clear, t('Leave as is')], { title }) === clear) {
            await ctx.store.updateAuthProfile(p.id, { privateKeys: undefined })
        }
    }
}

async function askAgentForward (ctx: CommandContext, title: string, p: AuthProfile): Promise<void> {
    const on = t('Turn on')
    const choice = await vscode.window.showQuickPick([on, t('Turn off')], {
        title,
        placeHolder: t('Lets the server use your SSH agent (keys). Only turn this on for servers you trust'),
    })
    if (choice) {
        await ctx.store.updateAuthProfile(p.id, { agentForward: choice === on ? true : undefined })
    }
}

/** One of the hosts using the profile, to open in the host editor */
async function pickUsingHost (ctx: CommandContext, title: string, hosts: { id: string, name: string }[]): Promise<HostProfile | undefined> {
    const host = await vscode.window.showQuickPick(hosts.map(h => ({ label: `$(vm) ${h.name}`, id: h.id })), {
        title, placeHolder: hosts.length ? t('Pick a host to open it in the host editor') : t('No host uses this profile yet. Pick it in a host\'s editor'),
    })
    return host && ctx.store.get(host.id)
}

async function savePassword (ctx: CommandContext, p: AuthProfile, password?: string): Promise<boolean> {
    const pw = password ?? await vscode.window.showInputBox({
        title: t('SSH: Save password for the authentication profile {0}', p.name),
        prompt: t('Saved for the authentication profile {0}: every host that uses it logs in with this password', p.name),
        password: true,
        ignoreFocusOut: true,
    })
    if (pw === undefined) {
        return false
    }
    await ctx.secrets.set(authProfilePasswordKey(p.id), pw)
    await ctx.ui.clearDeclined(authProfilePasswordKey(p.id))
    return true
}

/** Deletes a profile; asks first, listing the hosts that still use it. Returns false when cancelled. */
async function deleteProfile (ctx: CommandContext, p: AuthProfile, scripted?: { copyToHosts?: boolean }): Promise<boolean> {
    const hosts = usedBy(ctx, p.id)
    let copy = scripted?.copyToHosts === true
    if (!scripted) {
        const del = t('Delete')
        const copyAndDelete = t('Copy into the hosts and delete')
        const pick = hosts.length
            ? await vscode.window.showWarningMessage(
                t('The authentication profile {0} is used by {1} host(s): {2}. Delete it anyway?', p.name, hosts.length, hosts.map(h => h.name).join(', ')),
                {
                    modal: true,
                    detail: t('"Copy into the hosts" writes the user, authentication method, keys and saved password into each host so they keep working. "Delete" leaves the hosts without these login details.'),
                },
                copyAndDelete, del,
            )
            : await vscode.window.showWarningMessage(t('Delete the authentication profile {0} and its saved password?', p.name), { modal: true }, del)
        if (!pick) {
            return false
        }
        copy = pick === copyAndDelete
    }
    await ctx.store.removeAuthProfile(p.id, copy)
    return true
}

/** Field menu for one profile; loops until Esc or the profile is deleted. */
async function editProfile (ctx: CommandContext, id: string): Promise<void> {
    for (;;) {
        const p = ctx.store.getAuthProfile(id)
        if (!p) {
            return
        }
        const title = t('SSH: Authentication profile {0}', p.name)
        const hasPassword = await ctx.secrets.get(authProfilePasswordKey(p.id)) !== undefined
        const hosts = usedBy(ctx, p.id)
        const items: Item[] = [
            { key: 'name', label: t('Name'), description: p.name },
            { key: 'user', label: t('User'), description: p.user ?? t('(none)') },
            { key: 'auth', label: t('Authentication method'), description: authLabel(p.auth) },
            { key: 'privateKeys', label: t('Private keys'), description: p.privateKeys?.join(', ') ?? t('(none)') },
            { key: 'agentForward', label: t('Agent forwarding'), description: p.agentForward ? t('On') : t('Off') },
            { key: 'setPassword', label: hasPassword ? t('$(key) Change saved password…') : t('$(key) Save password…') },
            ...(hasPassword ? [{ key: 'forgetPassword', label: t('$(close) Delete saved password') }] : []),
            { key: 'hosts', label: t('$(vm) Hosts using this profile'), description: hosts.length ? hosts.map(h => h.name).join(', ') : t('(none)') },
            { key: 'delete', label: t('$(trash) Delete profile…') },
        ]
        const pick = await vscode.window.showQuickPick(items, { title, placeHolder: t('Item to change (Esc: done)') })
        if (!pick) {
            return
        }
        switch (pick.key) {
            case 'name': {
                const name = await askName(ctx, title, p.name, p.id)
                if (name) {
                    await ctx.store.updateAuthProfile(p.id, { name })
                }
                break
            }
            case 'user': {
                const user = await askUser(title, p.user)
                if (user !== undefined) {
                    await ctx.store.updateAuthProfile(p.id, { user: user.trim() || undefined })
                }
                break
            }
            case 'auth': {
                const auth = await askAuth(title, p.auth)
                if (auth) {
                    await ctx.store.updateAuthProfile(p.id, { auth: auth === 'auto' ? undefined : auth })
                }
                break
            }
            case 'privateKeys':
                await askPrivateKeys(ctx, title, p)
                break
            case 'agentForward':
                await askAgentForward(ctx, title, p)
                break
            case 'setPassword':
                if (await savePassword(ctx, p)) {
                    void vscode.window.showInformationMessage(t('SSH: Saved the password of the authentication profile {0}.', p.name))
                }
                break
            case 'forgetPassword':
                await ctx.secrets.delete(authProfilePasswordKey(p.id))
                void vscode.window.showInformationMessage(t('SSH: Deleted the password saved for the authentication profile {0}.', p.name))
                break
            case 'hosts': {
                const profile = await pickUsingHost(ctx, title, hosts)
                if (profile) {
                    openHostEditor(ctx, ctx.extensionUri, profile)
                    return
                }
                break
            }
            case 'delete':
                if (await deleteProfile(ctx, p)) {
                    return
                }
                break
        }
    }
}

async function addProfile (ctx: CommandContext): Promise<string | undefined> {
    const title = (n: number) => t('SSH: Add authentication profile ({0}/{1})', n, 3)
    const name = await askName(ctx, title(1))
    if (!name) {
        return undefined
    }
    const user = await askUser(title(2))
    if (user === undefined) {
        return undefined
    }
    const auth = await askAuth(title(3))
    if (!auth) {
        return undefined
    }
    return ctx.store.addAuthProfile({ name, user: user.trim() || undefined, auth: auth === 'auto' ? undefined : auth })
}

/** Without arguments: the profile list. With {@link AuthProfileArgs}: does that one thing and returns the profile id. */
async function manageAuthProfiles (ctx: CommandContext, arg: unknown): Promise<string | undefined> {
    const a = arg as AuthProfileArgs | undefined
    if (a && typeof a === 'object' && typeof a.action === 'string') {
        if (runsUnattended(ctx.testMode, a.action, [])) {
            return scripted(ctx, a)
        }
        // SEC-26: the same steps as from the list
        const id = a.action === 'add' ? await addProfile(ctx) : ctx.store.getAuthProfile(a.id ?? '')?.id
        if (id) {
            await editProfile(ctx, id)
            return id
        }
        if (a.action === 'add') {
            return undefined
        }
    }
    for (;;) {
        const profiles = [...ctx.store.authProfiles()].sort((x, y) => x.name.localeCompare(y.name))
        const items: (Item & { id?: string })[] = [
            { key: 'add', label: t('$(add) Add authentication profile…'), detail: t('A named set of login details (user, method, keys, password) that many hosts can use') },
            ...profiles.map(p => {
                const n = usedBy(ctx, p.id).length
                return { key: 'edit', id: p.id, label: `$(account) ${p.name}`, description: describeAuthProfile(p), detail: n ? t('Used by {0} host(s)', n) : t('Not used by any host') }
            }),
        ]
        const pick = await vscode.window.showQuickPick(items, { title: t('SSH: Authentication profiles'), placeHolder: t('Pick a profile to change it (Esc: done)') })
        if (!pick) {
            return undefined
        }
        const id = pick.key === 'add' ? await addProfile(ctx) : pick.id
        if (id) {
            await editProfile(ctx, id)
        }
    }
}

async function scripted (ctx: CommandContext, a: AuthProfileArgs): Promise<string | undefined> {
    const fields = (): Record<string, unknown> => ({
        name: a.name, user: a.user, auth: a.auth === 'auto' ? undefined : a.auth, privateKeys: a.privateKeys, agentForward: a.agentForward || undefined,
    })
    switch (a.action) {
        case 'add': {
            const problem = checkAuthProfileName(a.name ?? '', ctx.store.authProfiles())
            if (problem) {
                throw new Error(problem)
            }
            const id = await ctx.store.addAuthProfile(fields())
            if (a.password !== undefined) {
                await savePassword(ctx, requireProfile(ctx, id), a.password)
            }
            return id
        }
        case 'update': {
            const p = requireProfile(ctx, a.id)
            const patch = Object.fromEntries(Object.entries(fields()).filter(([k]) => k in a))
            if (typeof patch.name === 'string') {
                const problem = checkAuthProfileName(patch.name, ctx.store.authProfiles(), p.id)
                if (problem) {
                    throw new Error(problem)
                }
            }
            await ctx.store.updateAuthProfile(p.id, patch)
            return p.id
        }
        case 'setPassword': {
            const p = requireProfile(ctx, a.id)
            await savePassword(ctx, p, a.password)
            return p.id
        }
        case 'forgetPassword': {
            const p = requireProfile(ctx, a.id)
            await ctx.secrets.delete(authProfilePasswordKey(p.id))
            return p.id
        }
        case 'delete': {
            const p = requireProfile(ctx, a.id)
            await deleteProfile(ctx, p, { copyToHosts: a.copyToHosts })
            return p.id
        }
    }
    throw new Error(t('Unknown action: {0}', String(a.action)))
}

export function registerAuthProfileCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('manageAuthProfiles', t('Manage authentication profiles'), arg => manageAuthProfiles(ctx, arg))]
}
