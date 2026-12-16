/**
 * Host list: `dari.hosts` from user settings + hosts from ~/.ssh/config + quick-connect targets.
 * Replaces Tabby's ConfigService/ProfilesService for SSH profiles (DATA-06, DATA-13, DATA-22).
 */
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { Logger } from '../core/log'
import { t } from '../core/l10n'
import { errorMessage, randomId } from '../core/util'
import { expandPath, HostProfile, newHostId, PROFILE_DEFAULTS, resolveUsername } from './profile'
import { AuthProfile, detachAuthProfile, loadHostEntry, normalizeAuthProfiles, patchAuthProfileEntry } from './authProfiles'
import { QuickConnectTarget } from './quickConnect'
import { authProfilePasswordKey, hostPasswordTarget, passwordKey, SecretStore, staleSecretAction } from './secrets'
import { parseSshConfigHosts } from './sshConfigImport'
import { stripManagedBlock } from './sshConfigExport'
import { expandSshConfigIncludes, IncludeFs } from './sshConfigInclude'
import { resolveJumpChain } from '../ssh/transport'

export const CONFIG_SECTION = 'dari'

const includeFs: IncludeFs = {
    readFile: file => {
        try {
            return fs.readFileSync(file, 'utf8')
        } catch {
            return undefined
        }
    },
    listDir: dir => {
        try {
            return fs.readdirSync(dir)
        } catch {
            return []
        }
    },
}

export class ProfileStore implements vscode.Disposable {
    private settingsHosts: HostProfile[] = []
    private authProfileList: AuthProfile[] = []
    /** Missing auth profile ids last warned about, so a reload doesn't repeat the same warning */
    private warnedMissingAuth = ''
    private configHosts: HostProfile[] = []
    private quickHosts = new Map<string, HostProfile>()
    private watchedSshConfig = new Set<string>()
    private warnedPlaintext = false
    private reloading?: Promise<void>
    private readonly changeEmitter = new vscode.EventEmitter<void>()
    private readonly disposables: vscode.Disposable[] = []

    readonly onDidChange = this.changeEmitter.event

    constructor (
        private readonly secrets: SecretStore,
        private readonly logger: Logger,
    ) {
        this.disposables.push(vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(CONFIG_SECTION)) {
                void this.reload()
            }
        }))
    }

    private config (): vscode.WorkspaceConfiguration {
        return vscode.workspace.getConfiguration(CONFIG_SECTION)
    }

    /** Only the user (global) value — hosts are never read from workspace settings (SEC-01). */
    rawHosts (): unknown[] {
        const v = this.config().inspect<unknown[]>('hosts')?.globalValue
        return Array.isArray(v) ? v : []
    }

    sshConfigPath (): string {
        const configured = this.config().inspect<string>('sshConfigPath')?.globalValue
        return expandPath(configured || '~/.ssh/config', { home: os.homedir(), host: '' })
    }

    reload (): Promise<void> {
        // Coalesce bursts (config change + file watcher) into one reload
        if (!this.reloading) {
            this.reloading = this.doReload().finally(() => {
                this.reloading = undefined
            })
        }
        return this.reloading
    }

    private async doReload (): Promise<void> {
        const errors: string[] = []
        const plaintext: { index: number, host: HostProfile, password: string }[] = []
        const seen = new Set<string>()
        const hosts: HostProfile[] = []
        const defaults = this.config().inspect<unknown>('hostDefaults')?.globalValue
        const auth = normalizeAuthProfiles(this.config().inspect<unknown>('authProfiles')?.globalValue)
        this.authProfileList = auth.profiles
        const missingAuth: string[] = []
        this.rawHosts().forEach((raw, index) => {
            // DATA-28: built-in defaults <- hostDefaults <- auth profile <- host
            const r = loadHostEntry(raw, defaults, auth.profiles)
            if (!r.profile) {
                errors.push(`#${index + 1}: ${r.errors.join(', ')}`)
                return
            }
            if (seen.has(r.profile.id)) {
                errors.push(t('#{0}: duplicate id ({1})', index + 1, r.profile.id))
                return
            }
            seen.add(r.profile.id)
            hosts.push(r.profile)
            if (r.missingAuthProfile) {
                missingAuth.push(t('{0} (authentication profile {1})', r.profile.name, r.missingAuthProfile))
            }
            if (r.plaintextPassword) {
                plaintext.push({ index, host: r.profile, password: r.plaintextPassword })
            }
        })
        this.settingsHosts = hosts

        this.configHosts = []
        const importEnabled = this.config().inspect<boolean>('importSshConfig')?.globalValue ?? true
        const sshConfigFile = this.sshConfigPath()
        let watched: string[] = []
        if (importEnabled) {
            watched = [sshConfigFile]
            try {
                const text = await fsp.readFile(sshConfigFile, 'utf8')
                const expanded = expandSshConfigIncludes(text, sshConfigFile, includeFs, os.homedir())
                watched = expanded.files
                // Hosts Dari exported itself (DATA-26) are already in the list
                this.configHosts = parseSshConfigHosts(stripManagedBlock(expanded.text)).filter(h => !seen.has(h.id))
            } catch (e) {
                const code = (e as NodeJS.ErrnoException).code
                if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                    this.logger.warn(`could not read ~/.ssh/config: ${errorMessage(e)}`)
                }
            }
        }
        this.watchSshConfig(watched)

        if (errors.length) {
            this.logger.warn(`invalid dari.hosts entries: ${errors.join(' / ')}`)
            void vscode.window.showWarningMessage(t('SSH: Skipped invalid entries in dari.hosts ({0})', errors.join(' / ')), t('Open Settings')).then(pick => {
                if (pick) {
                    void vscode.commands.executeCommand('workbench.action.openSettingsJson')
                }
            })
        }
        if (auth.errors.length) {
            this.logger.warn(`invalid dari.authProfiles entries: ${auth.errors.join(' / ')}`)
            void vscode.window.showWarningMessage(t('SSH: Problems in dari.authProfiles ({0})', auth.errors.join(' / ')), t('Open Settings')).then(pick => {
                if (pick) {
                    void vscode.commands.executeCommand('workbench.action.openSettingsJson')
                }
            })
        }
        const missingKey = missingAuth.join(' / ')
        if (missingAuth.length) {
            this.logger.warn(`hosts point to authentication profiles that do not exist: ${missingKey}`)
            if (missingKey !== this.warnedMissingAuth) {
                void vscode.window.showWarningMessage(t('SSH: These hosts use an authentication profile that does not exist and cannot connect: {0}', missingKey))
            }
        }
        this.warnedMissingAuth = missingKey
        if (plaintext.length && !this.warnedPlaintext) {
            this.warnedPlaintext = true
            void this.offerPasswordMigration(plaintext)
        }
        this.changeEmitter.fire()
    }

    /** Polls ~/.ssh/config and every file it Includes; reloads the host list when one changes. */
    private watchSshConfig (files: string[]): void {
        const next = new Set(files)
        for (const f of this.watchedSshConfig) {
            if (!next.has(f)) {
                fs.unwatchFile(f)
            }
        }
        for (const f of next) {
            if (!this.watchedSshConfig.has(f)) {
                fs.watchFile(f, { interval: 5000 }, () => void this.reload())
            }
        }
        this.watchedSshConfig = next
    }

    /** SEC-02: move `password` fields out of settings.json into the OS keychain. */
    private async offerPasswordMigration (found: { index: number, host: HostProfile, password: string }[]): Promise<void> {
        const move = t('Move to Secure Storage')
        const pick = await vscode.window.showWarningMessage(
            t('SSH: {0} hosts have their password stored in plain text in settings.json ({1}).', found.length, found.map(f => f.host.name).join(', ')),
            { detail: t('Moving stores the passwords in the OS keychain (VS Code SecretStorage) and removes the password entries from settings.json.') },
            move,
        )
        if (pick !== move) {
            return
        }
        // SEC-38: under the key connections read (resolved user name, or the authentication profile)
        const migratable = new Set<number>()
        for (const f of found) {
            const key = this.passwordKeyOf(f.host)
            if (!key || (key.startsWith(authProfilePasswordKey('')) && await this.secrets.get(key) !== undefined)) {
                continue
            }
            await this.secrets.set(key, f.password)
            migratable.add(f.index)
        }
        const raw = this.rawHosts().map((h, i) => {
            if (!migratable.has(i) || typeof h !== 'object' || h === null) {
                return h
            }
            const { password: _password, ...rest } = h as Record<string, unknown>
            return rest
        })
        await this.config().update('hosts', raw, vscode.ConfigurationTarget.Global)
        const skipped = found.filter(f => !migratable.has(f.index)).map(f => f.host.name)
        void vscode.window.showInformationMessage(skipped.length
            ? t('SSH: Passwords moved. Hosts without a username ({0}) could not be moved.', skipped.join(', '))
            : t('SSH: Passwords moved to the OS keychain.'))
    }

    userHosts (): HostProfile[] {
        return this.settingsHosts
    }

    sshConfigHosts (): HostProfile[] {
        return this.configHosts
    }

    all (): HostProfile[] {
        return [...this.settingsHosts, ...this.configHosts, ...this.quickHosts.values()]
    }

    get (id: string): HostProfile | undefined {
        return this.all().find(h => h.id === id)
    }

    /** A host by id, or by name (my hosts first, then ~/.ssh/config aliases) — used for jump host references. */
    findByRef (ref: string): HostProfile | undefined {
        return this.get(ref)
            ?? this.settingsHosts.find(h => h.name === ref)
            ?? this.configHosts.find(h => h.name === ref)
    }

    /** Jump hosts for a profile, first hop first (CONN-02). */
    jumpChain (profile: HostProfile): HostProfile[] {
        return resolveJumpChain(profile, ref => this.findByRef(ref))
    }

    /** Changes fields of a host in user settings; `undefined` removes a field (UI-16). */
    async updateHost (id: string, patch: Record<string, unknown>): Promise<void> {
        await this.updateHosts(new Map([[id, patch]]))
    }

    /** Applies patches to several hosts in one settings write (`undefined` / empty removes a key). */
    async updateHosts (patches: Map<string, Record<string, unknown>>): Promise<void> {
        if (!patches.size) {
            return
        }
        const found = new Set<string>()
        const raw = this.rawHosts().map(h => {
            const id = (h as { id?: unknown })?.id
            const patch = typeof id === 'string' ? patches.get(id) : undefined
            if (!patch || typeof h !== 'object' || h === null) {
                return h
            }
            found.add(id as string)
            const next: Record<string, unknown> = { ...(h as Record<string, unknown>) }
            for (const [k, v] of Object.entries(patch)) {
                if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) {
                    delete next[k]
                } else {
                    next[k] = v
                }
            }
            return next
        })
        if (found.size !== patches.size) {
            throw new Error(t('Host not found in settings (edit ~/.ssh/config hosts in that file)'))
        }
        await this.config().update('hosts', raw, vscode.ConfigurationTarget.Global)
        await this.reload()
    }

    /** Raw settings entry of a host (for editing). */
    rawHost (id: string): Record<string, unknown> | undefined {
        const h = this.rawHosts().find(x => (x as { id?: unknown })?.id === id)
        return typeof h === 'object' && h !== null ? h as Record<string, unknown> : undefined
    }

    /** Adds a host to user settings; returns its id. */
    async addHost (fields: Record<string, unknown>): Promise<string> {
        const taken = new Set(this.all().map(h => h.id))
        const id = newHostId(typeof fields.name === 'string' ? fields.name : String(fields.host ?? ''), x => taken.has(x), randomId)
        const entry = { id, ...fields }
        await this.config().update('hosts', [...this.rawHosts(), entry], vscode.ConfigurationTarget.Global)
        await this.reload()
        return id
    }

    /** Appends ready-made entries (with ids), e.g. imported from Tabby. */
    async addHosts (entries: Record<string, unknown>[]): Promise<void> {
        if (!entries.length) {
            return
        }
        await this.config().update('hosts', [...this.rawHosts(), ...entries], vscode.ConfigurationTarget.Global)
        await this.reload()
    }

    /** Where a host's password is saved (the key connections use), or undefined without a user name */
    passwordKeyOf (p: HostProfile): string | undefined {
        return hostPasswordTarget(p, u => resolveUsername(u, process.env))?.key
    }

    async removeHost (id: string): Promise<void> {
        const host = this.settingsHosts.find(h => h.id === id)
        const raw = this.rawHosts().filter(h => (h as { id?: unknown })?.id !== id)
        await this.config().update('hosts', raw, vscode.ConfigurationTarget.Global)
        // DATA-21, SEC-38: forget its saved password (under the user name as it resolves, e.g. $USER),
        // unless another host logs in to the same account; a profile's password belongs to the profile (DATA-28)
        const oldKey = host ? this.passwordKeyOf(host) : undefined
        if (oldKey) {
            const action = staleSecretAction({
                oldKey,
                oldSaved: await this.secrets.get(oldKey) !== undefined,
                newSaved: false,
                usedElsewhere: this.all().some(h => h.id !== id && this.passwordKeyOf(h) === oldKey),
            })
            if (action === 'drop') {
                await this.secrets.delete(oldKey)
            }
        }
        await this.reload()
    }

    // ---- DATA-28: authentication profiles ----

    authProfiles (): AuthProfile[] {
        return this.authProfileList
    }

    getAuthProfile (id: string): AuthProfile | undefined {
        return this.authProfileList.find(p => p.id === id)
    }

    /** UI-40: groups of my hosts that are kept while empty (user value only, like dari.hosts) */
    savedGroups (): string[] {
        const v = this.config().inspect<unknown[]>('hostGroups')?.globalValue
        return Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : []
    }

    async setSavedGroups (groups: string[]): Promise<void> {
        await this.config().update('hostGroups', groups.length ? groups : undefined, vscode.ConfigurationTarget.Global)
        await this.reload()
    }

    /** Only the user (global) value, like dari.hosts */
    rawAuthProfiles (): unknown[] {
        const v = this.config().inspect<unknown[]>('authProfiles')?.globalValue
        return Array.isArray(v) ? v : []
    }

    private async writeAuthProfiles (raw: unknown[]): Promise<void> {
        await this.config().update('authProfiles', raw.length ? raw : undefined, vscode.ConfigurationTarget.Global)
        await this.reload()
    }

    /** Adds an authentication profile to user settings; returns its id. */
    async addAuthProfile (fields: Record<string, unknown>): Promise<string> {
        const taken = new Set(this.rawAuthProfiles().map(p => (p as { id?: unknown })?.id))
        const id = newHostId(typeof fields.name === 'string' ? fields.name : 'login', x => taken.has(x), randomId)
        await this.writeAuthProfiles([...this.rawAuthProfiles(), patchAuthProfileEntry({ id }, fields)])
        return id
    }

    /** Changes fields of a profile (`undefined` removes one). Every host that uses it changes with it. */
    async updateAuthProfile (id: string, patch: Record<string, unknown>): Promise<void> {
        let found = false
        const raw = this.rawAuthProfiles().map(p => {
            if (typeof p !== 'object' || p === null || (p as { id?: unknown }).id !== id) {
                return p
            }
            found = true
            return patchAuthProfileEntry(p as Record<string, unknown>, patch)
        })
        if (!found) {
            throw new Error(t('Authentication profile not found: {0}', id))
        }
        await this.writeAuthProfiles(raw)
    }

    /**
     * Deletes a profile and its saved password. Hosts that use it lose the reference; with `copy`,
     * the profile's login fields (and the saved password, when the user name is known) are copied
     * into them first, so they keep working.
     */
    async removeAuthProfile (id: string, copy: boolean): Promise<void> {
        const profile = this.getAuthProfile(id)
        const users = this.settingsHosts.filter(h => h.authProfile === id)
        if (profile && users.length) {
            const password = copy ? await this.secrets.get(authProfilePasswordKey(id)) : undefined
            if (password !== undefined) {
                for (const h of users) {
                    const user = resolveUsername(h.user, process.env)
                    if (user && h.authProfilePassword) {
                        await this.secrets.set(passwordKey(user, h.host, h.port), password)
                    }
                }
            }
            // Hosts first, so they never point to a profile that is already gone
            await this.config().update('hosts', detachAuthProfile(this.rawHosts(), profile, copy), vscode.ConfigurationTarget.Global)
        }
        await this.secrets.delete(authProfilePasswordKey(id))
        await this.writeAuthProfiles(this.rawAuthProfiles().filter(p => (p as { id?: unknown })?.id !== id))
    }

    /** Temporary profile for a quick-connect string (kept until the window reloads). */
    addQuick (target: QuickConnectTarget, label: string): HostProfile {
        const id = `quick-${target.host.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${target.port}-${(target.user ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
        const existing = this.quickHosts.get(id)
        if (existing) {
            return existing
        }
        const profile: HostProfile = {
            ...PROFILE_DEFAULTS,
            id,
            name: label,
            host: target.host,
            port: target.port,
            user: target.user,
            privateKeys: [],
            source: 'quick',
            unsupported: [],
        }
        this.quickHosts.set(id, profile)
        this.changeEmitter.fire()
        return profile
    }

    /**
     * DARI-02: puts a host that is not in the host list next to the quick-connect ones (GMTerminal
     * assets), replacing one with the same id. Kept until the window reloads or it is removed.
     */
    addTransient (profile: HostProfile): HostProfile {
        this.quickHosts.set(profile.id, profile)
        this.changeEmitter.fire()
        return profile
    }

    /** Removes transient hosts (those of a GMTerminal server that was removed) */
    removeTransient (ids: readonly string[]): void {
        let changed = false
        for (const id of ids) {
            changed = this.quickHosts.delete(id) || changed
        }
        if (changed) {
            this.changeEmitter.fire()
        }
    }

    dispose (): void {
        for (const f of this.watchedSshConfig) {
            fs.unwatchFile(f)
        }
        this.changeEmitter.dispose()
        for (const d of this.disposables) {
            d.dispose()
        }
    }
}

export function defaultKnownHostsPath (): string {
    return path.join(os.homedir(), '.ssh', 'known_hosts')
}
