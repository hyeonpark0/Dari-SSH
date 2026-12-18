/**
 * "Manage User Keys…" (SEC-13), like Xshell's User Key Manager: the SSH key pairs of ~/.ssh and
 * the key files hosts point to, with type, size, fingerprint, comment, whether they are
 * encrypted and have a saved passphrase, and which hosts use them. Per key: copy / export the
 * public key, use it in a host, install it on a server (hands off to "Set Up Key Login" or
 * "Authorized Keys"), set / change / remove the passphrase, forget the saved passphrase, reveal,
 * delete (to the trash). Plus "Generate a new key" (ed25519, RSA 4096, ECDSA) and "Import a key
 * file". Everything happens on this computer.
 *
 * `executeCommand('dari.manageKeys', { action, … })` for scripts and tests, without UI:
 * - `list` → KeyListItem[]
 * - `generate` with `type` (ed25519 | rsa | ecdsa), optional `bits`, `name`, `comment`, `passphrase` → KeyListItem
 * - `import` with `from`, optional `name` → KeyListItem
 * - `copyPublicKey` with `path` → the public key line (also on the clipboard)
 * - `exportPublicKey` with `path`, `to` → `to`
 * - `changePassphrase` with `path`, `oldPassphrase?`, `newPassphrase?` (empty: none) → KeyListItem
 * - `forgetPassphrase` with `path` → `{ forgotten }`
 * - `useInHost` with `path`, `profileId` → the host's privateKeys
 * - `delete` with `path`, `trash?` (default true) → `{ deleted }` (the files removed)
 *
 * SEC-26: outside test mode only `list` and `copyPublicKey` run without UI. The others show what
 * the list shows: the key's action menu for a `path`, the generate / import steps otherwise.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { HostProfile } from '../config/profile'
import { passphraseKey } from '../config/secrets'
import {
    authProfileKeyUsers, canChangePassphrase, changeKeyPassphrase, defaultKeyName, generateKeyPair, hostKeyUsers, importKeyFile, KeyFileInfo, KeyUser, keyNameProblem, KeyUse,
    listKeys, loadKeyFile, replaceKeyFile, samePath, sshDirectory, WrongPassphraseError, writeKeyPair,
} from '../ssh/keyManager'
import { NewKeyType, publicKeyLine } from '../ssh/keySetup'
import { addAuthorizedKey } from './authorizedKeys'
import { CommandContext, pickHost, resolveHost } from './common'
import { setupKeyAuth } from './keySetup'
import type { Register } from './commands'

/** One key as returned to executeCommand callers */
export interface KeyListItem {
    path: string
    name: string
    inSshDir: boolean
    exists: boolean
    format: string
    type?: string
    label?: string
    bits?: number
    fingerprint?: string
    comment: string
    encrypted: boolean
    passphraseSaved: boolean
    publicKey?: string
    error?: string
    users: KeyUse[]
}

interface KeyArgs {
    action?: unknown
    path?: unknown
    type?: unknown
    bits?: unknown
    name?: unknown
    comment?: unknown
    passphrase?: unknown
    from?: unknown
    to?: unknown
    oldPassphrase?: unknown
    newPassphrase?: unknown
    profileId?: unknown
    trash?: unknown
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

function home (): string {
    return os.homedir()
}

function sshDir (): string {
    return sshDirectory(home())
}

/** ~ form for settings (portable between machines with different home paths) */
function tildify (p: string): string {
    const h = home()
    return p.toLowerCase().startsWith(h.toLowerCase() + path.sep.toLowerCase()) ? '~' + p.slice(h.length).replace(/\\/g, '/') : p
}

/**
 * Everything that logs in with key files, for the "used by" column: hosts (`dari.hosts` and
 * ~/.ssh/config) and authentication profiles (DATA-28).
 */
function keyUsersOf (ctx: CommandContext): KeyUser[] {
    return [...hostKeyUsers(ctx.store.all(), home()), ...authProfileKeyUsers(ctx.store.authProfiles(), home())]
}

function userName (u: KeyUse): string {
    return u.kind === 'authProfile' ? t('{0} (authentication profile)', u.name) : u.name
}

function load (ctx: CommandContext): KeyFileInfo[] {
    return listKeys(sshDir(), keyUsersOf(ctx), home())
}

function loadOne (ctx: CommandContext, file: string): KeyFileInfo {
    return loadKeyFile(path.resolve(file), sshDir(), keyUsersOf(ctx), home())
}

async function passphraseSaved (ctx: CommandContext, k: KeyFileInfo): Promise<boolean> {
    return k.secretKey !== undefined && await ctx.secrets.get(k.secretKey) !== undefined
}

async function toItem (ctx: CommandContext, k: KeyFileInfo): Promise<KeyListItem> {
    return {
        path: k.path,
        name: k.name,
        inSshDir: k.inSshDir,
        exists: k.exists,
        format: k.format,
        ...(k.type ? { type: k.type, label: k.label, bits: k.bits, fingerprint: k.fingerprint } : {}),
        comment: k.comment,
        encrypted: k.encrypted,
        passphraseSaved: await passphraseSaved(ctx, k),
        ...(k.publicKey ? { publicKey: k.publicKey } : {}),
        ...(k.error ? { error: k.error } : {}),
        users: k.users,
    }
}

function defaultComment (): string {
    return `${os.userInfo().username}@${os.hostname()}`
}

function needKey (ctx: CommandContext, a: KeyArgs): KeyFileInfo {
    const file = str(a.path)
    if (!file) {
        throw new Error(t('Key manager: give the "path" of a key'))
    }
    const k = loadOne(ctx, file)
    if (!k.exists) {
        throw new Error(t('{0}: {1}', file, k.error ?? ''))
    }
    return k
}

/** The public key line: from the key, else from its .pub file */
function publicKeyOf (k: KeyFileInfo): string {
    if (k.publicKey && !k.publicMismatch) {
        return k.publicKey
    }
    try {
        const line = publicKeyLine(fs.readFileSync(k.path + '.pub', 'utf8'))
        if (line && !k.publicMismatch) {
            return line
        }
    } catch {
        // no .pub
    }
    throw new Error(t('The public key of {0} is not known (an encrypted key without a .pub file)', k.name))
}

async function copyPublicKey (k: KeyFileInfo): Promise<string> {
    const line = publicKeyOf(k)
    await vscode.env.clipboard.writeText(line)
    vscode.window.setStatusBarMessage(t('$(copy) Copied the public key of {0}', k.name), 4000)
    return line
}

function exportPublicKey (k: KeyFileInfo, to: string): string {
    fs.writeFileSync(to, publicKeyOf(k) + '\n')
    return to
}

/** Re-encrypts the file and moves a saved passphrase to the new file contents */
async function setPassphrase (ctx: CommandContext, k: KeyFileInfo, oldPassphrase: string | undefined, newPassphrase: string | undefined): Promise<KeyFileInfo> {
    const before = fs.readFileSync(k.path)
    const changed = changeKeyPassphrase(before, oldPassphrase, newPassphrase)
    const wasSaved = await passphraseSaved(ctx, k)
    replaceKeyFile(k.path, changed.privateKey)
    if (k.secretKey) {
        await ctx.secrets.delete(k.secretKey)
    }
    if (wasSaved && newPassphrase) {
        await ctx.secrets.set(passphraseKey(changed.privateKey), newPassphrase)
    }
    ctx.logger.info(`key manager: ${newPassphrase ? 'passphrase set on' : 'passphrase removed from'} ${k.path}`)
    return loadOne(ctx, k.path)
}

async function forgetPassphrase (ctx: CommandContext, k: KeyFileInfo): Promise<boolean> {
    if (!await passphraseSaved(ctx, k)) {
        return false
    }
    await ctx.secrets.delete(k.secretKey!)
    return true
}

async function useInHost (ctx: CommandContext, k: KeyFileInfo, profile: HostProfile): Promise<string[]> {
    if (profile.source !== 'settings') {
        throw new Error(t('Host not found in settings (edit ~/.ssh/config hosts in that file)'))
    }
    const entry = tildify(k.path)
    const already = hostKeyUsers([profile], home())[0].keys.some(p => samePath(p, k.path))
    const keys = already ? profile.privateKeys : [...profile.privateKeys, entry]
    if (!already) {
        await ctx.store.updateHost(profile.id, { privateKeys: keys })
        ctx.logger.info(`key manager: ${profile.name} uses ${entry}`)
    }
    return keys
}

async function deleteKey (ctx: CommandContext, k: KeyFileInfo, trash: boolean): Promise<string[]> {
    const files = [k.path, ...(fs.existsSync(k.path + '.pub') ? [k.path + '.pub'] : [])]
    for (const f of files) {
        await vscode.workspace.fs.delete(vscode.Uri.file(f), { useTrash: trash })
    }
    if (k.secretKey) {
        await ctx.secrets.delete(k.secretKey)
    }
    ctx.logger.info(`key manager: deleted ${files.join(', ')}${trash ? ' (trash)' : ''}`)
    return files
}

function newKeyType (v: unknown): NewKeyType {
    if (v === undefined || v === 'ed25519' || v === 'rsa' || v === 'ecdsa') {
        return v ?? 'ed25519'
    }
    throw new Error(t('Key manager: type must be ed25519, rsa or ecdsa'))
}

// ---- without UI (executeCommand callers, E2E) ------------------------------------------------

async function runAction (ctx: CommandContext, a: KeyArgs): Promise<unknown> {
    switch (a.action) {
        case 'list':
            return Promise.all(load(ctx).map(k => toItem(ctx, k)))
        case 'generate': {
            const type = newKeyType(a.type)
            const dir = sshDir()
            const name = str(a.name) ?? defaultKeyName(dir, type)
            const problem = keyNameProblem(name)
            if (problem) {
                throw new Error(problem)
            }
            const bits = typeof a.bits === 'number' ? a.bits : undefined
            const file = path.join(dir, name)
            writeKeyPair(file, generateKeyPair(type, str(a.comment) ?? defaultComment(), str(a.passphrase), bits))
            ctx.logger.info(`key manager: created ${file}`)
            return toItem(ctx, loadOne(ctx, file))
        }
        case 'import': {
            const from = str(a.from)
            if (!from) {
                throw new Error(t('Key manager: give the file to import ("from")'))
            }
            const file = importKeyFile(from, sshDir(), str(a.name))
            ctx.logger.info(`key manager: imported ${from} as ${file}`)
            return toItem(ctx, loadOne(ctx, file))
        }
        case 'copyPublicKey':
            return copyPublicKey(needKey(ctx, a))
        case 'exportPublicKey': {
            const to = str(a.to)
            if (!to) {
                throw new Error(t('Key manager: give the file to write ("to")'))
            }
            return exportPublicKey(needKey(ctx, a), to)
        }
        case 'changePassphrase': {
            const k = needKey(ctx, a)
            return toItem(ctx, await setPassphrase(ctx, k, str(a.oldPassphrase), str(a.newPassphrase)))
        }
        case 'forgetPassphrase':
            return { forgotten: await forgetPassphrase(ctx, needKey(ctx, a)) }
        case 'useInHost': {
            const profile = resolveHost(ctx, { profileId: a.profileId })
            if (!profile) {
                throw new Error(t('Key manager: give the "profileId" of a host'))
            }
            return useInHost(ctx, needKey(ctx, a), profile)
        }
        case 'delete':
            return { deleted: await deleteKey(ctx, needKey(ctx, a), a.trash !== false) }
        default:
            throw new Error(t('Key manager: unknown action "{0}"', String(a.action)))
    }
}

// ---- interactive -------------------------------------------------------------------------------

function usersLabel (users: KeyUse[]): string {
    if (!users.length) {
        return t('Not used by a host')
    }
    return t('Used by: {0}', users.map(u => (u.implicit ? t('{0} (default key)', u.name) : userName(u))).join(', '))
}

function describeKey (k: KeyFileInfo, saved: boolean): { description: string, detail: string } {
    const kind = k.label ? [k.label, k.bits ? String(k.bits) : undefined].filter(Boolean).join(' ') : undefined
    const description = [kind, k.comment].filter(Boolean).join(' · ')
    const parts: string[] = []
    if (!k.inSshDir) {
        parts.push(tildify(k.path))
    }
    if (k.error) {
        parts.push(`$(warning) ${k.error}`)
    } else {
        if (k.fingerprint) {
            parts.push(k.fingerprint)
        }
        parts.push(k.encrypted ? (saved ? t('Encrypted, passphrase saved') : t('Encrypted')) : t('No passphrase'))
        if (k.publicMismatch) {
            parts.push(t('$(warning) the .pub file holds another key'))
        }
    }
    parts.push(usersLabel(k.users))
    return { description, detail: parts.join(' · ') }
}

interface KeyItem extends vscode.QuickPickItem {
    key?: KeyFileInfo
    saved?: boolean
    create?: boolean
    import?: boolean
}

type KeyCommand = 'copy' | 'delete'

function pickKey (title: string, items: KeyItem[]): Promise<{ item: KeyItem, command?: KeyCommand } | undefined> {
    const buttons: Record<KeyCommand, vscode.QuickInputButton> = {
        copy: { iconPath: new vscode.ThemeIcon('copy'), tooltip: t('Copy public key') },
        delete: { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Delete…') },
    }
    for (const item of items) {
        if (item.key?.exists) {
            item.buttons = [...(item.key.error ? [] : [buttons.copy]), buttons.delete]
        }
    }
    return new Promise(resolve => {
        const qp = vscode.window.createQuickPick<KeyItem>()
        let result: { item: KeyItem, command?: KeyCommand } | undefined
        qp.title = title
        qp.placeholder = t('Type to filter by name, type, comment, fingerprint or host')
        qp.matchOnDescription = true
        qp.matchOnDetail = true
        qp.items = items
        qp.onDidTriggerItemButton(e => {
            result = { item: e.item, command: (Object.keys(buttons) as KeyCommand[]).find(k => buttons[k] === e.button) }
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

/** Asks for a new passphrase twice; '' = none, undefined = cancelled */
async function askNewPassphrase (title: string, prompt: string): Promise<string | undefined> {
    const first = await vscode.window.showInputBox({ title, prompt, password: true, ignoreFocusOut: true })
    if (!first) {
        return first
    }
    const again = await vscode.window.showInputBox({
        title,
        prompt: t('Type the passphrase again'),
        password: true,
        ignoreFocusOut: true,
        validateInput: v => (v === first ? undefined : t('The passphrases do not match')),
    })
    return again === undefined ? undefined : first
}

async function generateInteractive (ctx: CommandContext): Promise<KeyFileInfo | undefined> {
    const title = t('SSH: Generate a new key')
    const types: (vscode.QuickPickItem & { type: NewKeyType, bits?: number })[] = [
        { label: 'ED25519', description: t('recommended'), detail: t('Short, fast and secure; every OpenSSH since 6.5 (2014) accepts it'), type: 'ed25519' },
        { label: 'RSA 4096', detail: t('For old servers and devices that do not accept ED25519'), type: 'rsa', bits: 4096 },
        { label: 'ECDSA 256', detail: t('NIST P-256 curve, for systems that require it'), type: 'ecdsa', bits: 256 },
    ]
    const type = await vscode.window.showQuickPick(types, { title, placeHolder: t('Key type') })
    if (!type) {
        return undefined
    }
    const dir = sshDir()
    const name = await vscode.window.showInputBox({
        title,
        prompt: t('File name in {0}', tildify(dir)),
        value: defaultKeyName(dir, type.type),
        ignoreFocusOut: true,
        validateInput: v => keyNameProblem(v) ?? (fs.existsSync(path.join(dir, v)) || fs.existsSync(path.join(dir, v + '.pub')) ? t('{0} already exists', v) : undefined),
    })
    if (!name) {
        return undefined
    }
    const comment = await vscode.window.showInputBox({ title, prompt: t('Comment (shown next to the key on servers)'), value: defaultComment(), ignoreFocusOut: true })
    if (comment === undefined) {
        return undefined
    }
    const passphrase = await askNewPassphrase(title, t('Passphrase for the new key (optional; empty = no passphrase)'))
    if (passphrase === undefined) {
        return undefined
    }
    const file = path.join(dir, name)
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Creating {0}…', tildify(file)) }, async () => {
        writeKeyPair(file, generateKeyPair(type.type, comment, passphrase || undefined, type.bits))
    })
    ctx.logger.info(`key manager: created ${file}`)
    return loadOne(ctx, file)
}

async function importInteractive (ctx: CommandContext): Promise<KeyFileInfo | undefined> {
    const picked = await vscode.window.showOpenDialog({ title: t('Import a private key file'), canSelectMany: false, openLabel: t('Import') })
    if (!picked?.length) {
        return undefined
    }
    const from = picked[0].fsPath
    const dir = sshDir()
    let name = path.basename(from)
    if (keyNameProblem(name) || fs.existsSync(path.join(dir, name))) {
        const other = await vscode.window.showInputBox({
            title: t('Import a private key file'),
            prompt: t('File name in {0}', tildify(dir)),
            value: keyNameProblem(name) ? '' : freeName(dir, name),
            ignoreFocusOut: true,
            validateInput: v => keyNameProblem(v) ?? (fs.existsSync(path.join(dir, v)) ? t('{0} already exists', v) : undefined),
        })
        if (!other) {
            return undefined
        }
        name = other
    }
    const file = importKeyFile(from, dir, name)
    ctx.logger.info(`key manager: imported ${from} as ${file}`)
    return loadOne(ctx, file)
}

function freeName (dir: string, name: string): string {
    for (let i = 2; ; i++) {
        if (!fs.existsSync(path.join(dir, `${name}_${i}`))) {
            return `${name}_${i}`
        }
    }
}

async function changePassphraseInteractive (ctx: CommandContext, k: KeyFileInfo, remove: boolean): Promise<void> {
    const title = t('SSH: Passphrase of {0}', k.name)
    let old: string | undefined
    if (k.encrypted) {
        const saved = k.secretKey ? await ctx.secrets.get(k.secretKey) : undefined
        old = saved
        if (saved === undefined) {
            old = await vscode.window.showInputBox({ title, prompt: t('Current passphrase'), password: true, ignoreFocusOut: true })
            if (old === undefined) {
                return
            }
        }
    }
    let next: string | undefined = ''
    if (!remove) {
        next = await askNewPassphrase(title, k.encrypted ? t('New passphrase (empty = remove the passphrase)') : t('New passphrase'))
        if (next === undefined) {
            return
        }
    }
    if (k.format !== 'openssh') {
        const go = t('Continue')
        const pick = await vscode.window.showWarningMessage(t('{0} is rewritten in the OpenSSH format', k.name), {
            modal: true,
            detail: t('The key stays the same, only the file format changes (like ssh-keygen -p). OpenSSH 6.5 and later and Dari SSH read it; other programs that read only the old PEM format may not.'),
        }, go)
        if (pick !== go) {
            return
        }
    }
    try {
        await setPassphrase(ctx, k, old, next || undefined)
    } catch (e) {
        if (e instanceof WrongPassphraseError) {
            void vscode.window.showErrorMessage(t('The passphrase of {0} is not correct; nothing was changed.', k.name))
            return
        }
        throw e
    }
    void vscode.window.showInformationMessage(next ? t('The passphrase of {0} was changed.', k.name) : t('{0} has no passphrase now.', k.name))
}

async function deleteInteractive (ctx: CommandContext, k: KeyFileInfo): Promise<boolean> {
    const files = [k.path, ...(fs.existsSync(k.path + '.pub') ? [k.path + '.pub'] : [])]
    const del = t('Move to Trash')
    const lines = [files.map(tildify).join('\n')]
    if (k.users.length) {
        lines.push(t('Still used by: {0}. Logging in to them with this key will stop working.', k.users.map(userName).join(', ')))
    }
    lines.push(t('The files are moved to the trash; a saved passphrase is deleted. Servers that have this public key in authorized_keys keep it.'))
    const pick = await vscode.window.showWarningMessage(t('Delete the key {0}?', k.name), { modal: true, detail: lines.join('\n\n') }, del)
    if (pick !== del) {
        return false
    }
    await deleteKey(ctx, k, true)
    return true
}

async function useInHostInteractive (ctx: CommandContext, k: KeyFileInfo): Promise<void> {
    const profile = await pickHost(ctx, t('SSH: Use {0} in a host', k.name), { allowQuick: false, filter: p => p.source === 'settings' })
    if (!profile) {
        return
    }
    await useInHost(ctx, k, profile)
    const modeNote = profile.auth === 'auto' || profile.auth === 'publicKey' ? '' : ' ' + t('Its authentication is set to "{0}", so it does not try keys until that is changed to automatic or public key.', profile.auth)
    void vscode.window.showInformationMessage(t('{0} now logs in with {1}.', profile.name, tildify(k.path)) + modeNote)
}

type KeyAction = 'copy' | 'export' | 'use' | 'setup' | 'authorized' | 'passphrase' | 'removePassphrase' | 'forget' | 'reveal' | 'delete'

async function keyActions (ctx: CommandContext, k: KeyFileInfo, saved: boolean): Promise<KeyAction | undefined> {
    const items: (vscode.QuickPickItem & { action: KeyAction })[] = []
    if (k.exists && !k.error) {
        items.push(
            { label: t('$(copy) Copy public key'), action: 'copy' },
            { label: t('$(save-as) Export public key…'), action: 'export' },
            { label: t('$(vm) Use in a host…'), description: t('adds it to the host\'s private keys'), action: 'use' },
            { label: t('$(cloud-upload) Set up key login on a server…'), description: t('adds it to authorized_keys, checks the login, switches the host to it'), action: 'setup' },
            { label: t('$(list-unordered) Add to a server\'s authorized_keys…'), action: 'authorized' },
        )
        if (canChangePassphrase(k)) {
            items.push({ label: k.encrypted ? t('$(lock) Change passphrase…') : t('$(lock) Set a passphrase…'), action: 'passphrase' })
            if (k.encrypted) {
                items.push({ label: t('$(unlock) Remove passphrase…'), action: 'removePassphrase' })
            }
        }
    }
    if (saved) {
        items.push({ label: t('$(trash) Forget saved passphrase'), action: 'forget' })
    }
    if (k.exists) {
        items.push(
            { label: t('$(folder-opened) Reveal in file explorer'), action: 'reveal' },
            { label: t('$(trash) Delete…'), description: t('moves the files to the trash'), action: 'delete' },
        )
    }
    if (!items.length) {
        void vscode.window.showWarningMessage(t('{0}: {1}', tildify(k.path), k.error ?? ''))
        return undefined
    }
    const { description, detail } = describeKey(k, saved)
    return (await vscode.window.showQuickPick(items, { title: `${k.name}${description ? ' — ' + description : ''}`, placeHolder: detail }))?.action
}

async function exportPublicKeyInteractive (k: KeyFileInfo): Promise<void> {
    const target = await vscode.window.showSaveDialog({
        title: t('Export public key'),
        defaultUri: vscode.Uri.file(path.join(home(), k.name + '.pub')),
        filters: { [t('Public keys')]: ['pub'], [t('All files')]: ['*'] },
    })
    if (target) {
        exportPublicKey(k, target.fsPath)
        vscode.window.setStatusBarMessage(t('$(check) Saved {0}', target.fsPath), 4000)
    }
}

async function addToAuthorizedInteractive (ctx: CommandContext, k: KeyFileInfo): Promise<void> {
    const profile = await pickHost(ctx, t('SSH: Add {0} to authorized_keys', k.name), { allowQuick: true })
    if (!profile) {
        return
    }
    const r = await addAuthorizedKey(ctx, profile, publicKeyOf(k))
    if (r) {
        void vscode.window.showInformationMessage(r.added.length
            ? t('{0}: the key was added to authorized_keys.', profile.name)
            : t('{0}: the key was already in authorized_keys.', profile.name))
    }
}

/**
 * Runs an action picked for `k`. Returns true when the key list should close afterwards, false
 * to show the list again (the action changed what the list shows, or was cancelled).
 */
async function runKeyAction (ctx: CommandContext, k: KeyFileInfo, action: KeyAction): Promise<boolean> {
    switch (action) {
        case 'copy':
            await copyPublicKey(k)
            return true
        case 'export':
            await exportPublicKeyInteractive(k)
            return true
        case 'use':
            await useInHostInteractive(ctx, k)
            return true
        case 'setup':
            await setupKeyAuth(ctx, undefined, k.path)
            return true
        case 'authorized':
            await addToAuthorizedInteractive(ctx, k)
            return true
        case 'passphrase':
        case 'removePassphrase':
            await changePassphraseInteractive(ctx, k, action === 'removePassphrase')
            return false
        case 'forget':
            await forgetPassphrase(ctx, k)
            vscode.window.setStatusBarMessage(t('$(check) Forgot the saved passphrase of {0}', k.name), 4000)
            return false
        case 'reveal':
            await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(k.path))
            return true
        case 'delete':
            await deleteInteractive(ctx, k)
            return false
    }
}

/** The key list: generate and import first, then the keys in ~/.ssh, then the ones elsewhere that hosts use */
async function buildKeyItems (ctx: CommandContext, keys: KeyFileInfo[]): Promise<KeyItem[]> {
    const items: KeyItem[] = [
        { label: t('$(add) Generate a new key…'), detail: t('ED25519, RSA 4096 or ECDSA, with an optional passphrase'), create: true, alwaysShow: true },
        { label: t('$(file-add) Import a key file…'), detail: t('Copies a private key into {0}', tildify(sshDir())), import: true, alwaysShow: true },
    ]
    if (keys.length) {
        items.push({ label: tildify(sshDir()), kind: vscode.QuickPickItemKind.Separator })
    }
    const saved = await Promise.all(keys.map(k => passphraseSaved(ctx, k)))
    let outside = false
    keys.forEach((k, i) => {
        if (!k.inSshDir && !outside) {
            outside = true
            items.push({ label: t('Used by hosts, elsewhere'), kind: vscode.QuickPickItemKind.Separator })
        }
        const icon = k.error ? 'warning' : k.encrypted ? 'lock' : 'key'
        items.push({ label: `$(${icon}) ${k.name}`, ...describeKey(k, saved[i]), key: k, saved: saved[i] })
    })
    return items
}

/** After a key was generated or imported: offers to copy its public key or use it in a host */
async function offerAfterKeyMade (ctx: CommandContext, made: KeyFileInfo): Promise<void> {
    const copy = t('Copy public key')
    const use = t('Use in a host…')
    const answer = await vscode.window.showInformationMessage(t('Saved {0} ({1}).', tildify(made.path), made.fingerprint ?? ''), copy, use)
    if (answer === copy) {
        await copyPublicKey(made)
    } else if (answer === use) {
        await useInHostInteractive(ctx, made)
    }
}

async function manageInteractive (ctx: CommandContext): Promise<void> {
    for (;;) {
        const items = await buildKeyItems(ctx, load(ctx))
        const picked = await pickKey(t('SSH: Manage user keys'), items)
        if (!picked) {
            return
        }
        const { item } = picked
        if (item.create || item.import) {
            const made = item.create ? await generateInteractive(ctx) : await importInteractive(ctx)
            if (made) {
                await offerAfterKeyMade(ctx, made)
            }
            continue
        }
        const k = item.key!
        const action: KeyAction | undefined = picked.command ?? await keyActions(ctx, k, item.saved ?? false)
        if (action && await runKeyAction(ctx, k, action)) {
            return
        }
        // Back to the list (after a change, or when the action menu was closed)
    }
}

/** SEC-26: a scripted change outside test mode — the same steps as from the list */
async function actionInteractive (ctx: CommandContext, a: KeyArgs): Promise<void> {
    if (a.action === 'generate' || a.action === 'import') {
        const made = a.action === 'generate' ? await generateInteractive(ctx) : await importInteractive(ctx)
        if (made) {
            vscode.window.setStatusBarMessage(t('$(check) Saved {0}', made.path), 4000)
        }
        return
    }
    if (str(a.path) === undefined) {
        await manageInteractive(ctx)
        return
    }
    const k = needKey(ctx, a)
    const action = await keyActions(ctx, k, await passphraseSaved(ctx, k))
    if (action) {
        await runKeyAction(ctx, k, action)
    }
}

export function registerKeyManagerCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('manageKeys', t('Manage user keys'), async (arg?: unknown): Promise<unknown> => {
            const a: KeyArgs = arg && typeof arg === 'object' ? arg as KeyArgs : {}
            if (a.action !== undefined) {
                if (runsUnattended(ctx.testMode, a.action, ['list', 'copyPublicKey'])) {
                    return runAction(ctx, a)
                }
                await actionInteractive(ctx, a)
                return undefined
            }
            await manageInteractive(ctx)
            return undefined
        }),
    ]
}
