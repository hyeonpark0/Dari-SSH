/**
 * "Authorized Keys…": the login account's ~/.ssh/authorized_keys (and authorized_keys2) in a list
 * — type, comment, fingerprint, options, the key this connection logged in with, broken lines —
 * with add (a local .pub file or pasted text), remove (confirmed; refused when no way in would be
 * left) and open as text. Another account's keys can be looked at (root or passwordless sudo),
 * never changed.
 *
 * `executeCommand('dari.authorizedKeys', { host | profileId, user?, action })` for scripts and tests:
 * - `report` → the parsed files plus `keyInUse` (fingerprint) and `authMethod`
 * - `add` with `key` (text of a .pub file / authorized_keys lines) or `keyFile` → `{ added, skipped }`
 * - `remove` with `fingerprint` (optional `file`, `line`, `force`) → `{ removed }` or `{ refused }`
 * - `open` → opens the file as a read-only tab
 *
 * SEC-26: outside test mode `add` and `remove` ask first, as the list does, and `force` is ignored.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { randomBytes } from 'crypto'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import {
    allKeys, appendKeys, AuthorizedKeyLine, AuthorizedKeys, blobId, checkRemoval, fingerprintOf, isKey, isRestricted, KeyEntry, KeyFile, KeyFileName,
    NoSuchUserError, optionsSummary, parseNewKeys, parseReadOutput, parseWriteOutput, readScript, RemovalCheck, removeLines, WriteResult, writeScript,
} from '../ssh/authorizedKeys'
import { AuthInfo } from '../ssh/connection'
import { classifySudoError } from '../ssh/systemd'
import { validAccountName } from '../ssh/userAccounts'
import { mustConfirm } from '../core/unattended'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

interface Loaded {
    keys: AuthorizedKeys
    /** How the connection logged in */
    auth?: AuthInfo
}

export interface AuthorizedKeysReport extends AuthorizedKeys {
    /** Fingerprint of the key this connection logged in with, when known */
    keyInUse?: string
    authMethod?: string
}

async function load (ctx: CommandContext, profile: HostProfile, user?: string): Promise<Loaded> {
    return withConnection(ctx, profile, async conn => {
        const nonce = randomBytes(8).toString('hex')
        const r = await conn.exec('sh -s', { maxBytes: 8 * 1024 * 1024, stdin: Buffer.from(readScript(user, nonce)) })
        let keys: AuthorizedKeys
        try {
            keys = parseReadOutput(r.stdout, nonce)
        } catch (e) {
            if (e instanceof NoSuchUserError) {
                throw e
            }
            throw new Error(t('{0}: could not read authorized_keys: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))), { cause: e })
        }
        return { keys, auth: conn.authInfo }
    })
}

function inUseId (auth: AuthInfo | undefined): string | undefined {
    return auth?.publicKey ? blobId(auth.publicKey) : undefined
}

function report (l: Loaded): AuthorizedKeysReport {
    const id = inUseId(l.auth)
    return {
        ...l.keys,
        keyInUse: l.auth?.publicKey ? fingerprintOf(l.auth.publicKey) : undefined,
        authMethod: l.auth?.method,
        files: l.keys.files.map(f => ({ ...f, lines: f.lines.map(x => isKey(x) && id && blobId(x.blob) === id ? { ...x, inUse: true } : x) })),
    }
}

/** Public keys in ~/.ssh on this PC, by blob: to name the matching keys on the server */
function localKeys (): Map<string, string> {
    const dir = path.join(os.homedir(), '.ssh')
    const map = new Map<string, string>()
    let names: string[]
    try {
        names = fs.readdirSync(dir).filter(n => n.endsWith('.pub'))
    } catch {
        return map
    }
    for (const n of names) {
        try {
            for (const k of parseNewKeys(fs.readFileSync(path.join(dir, n), 'utf8')).keys) {
                map.set(blobId(k.blob), n)
            }
        } catch {
            // unreadable: skip
        }
    }
    return map
}

function fileLabel (f: KeyFile): string {
    return `~/.ssh/${f.name}`
}

function stateLabel (f: KeyFile): string | undefined {
    switch (f.state) {
        case 'missing': return t('not there')
        case 'denied': return t('not readable')
        case 'notfile': return t('not a file')
        case 'dangling': return t('a symbolic link to nothing')
    }
    return undefined
}

function authLabel (auth: AuthInfo | undefined): string | undefined {
    switch (auth?.method) {
        case 'publickey': return auth.keyPath ? t('this connection: key {0}', path.basename(auth.keyPath)) : t('this connection: a key')
        case 'agent': return t('this connection: a key from the SSH agent')
        case 'password': return t('this connection: password')
        case 'keyboard-interactive': return t('this connection: keyboard-interactive')
    }
    return undefined
}

function passwordLabel (k: AuthorizedKeys): string | undefined {
    switch (k.sshd.passwordLogin) {
        case 'yes': return t('password login on')
        case 'no': return t('password login off')
    }
    return undefined
}

function sudoProblem (k: AuthorizedKeys): string | undefined {
    if (!k.sudoError) {
        return undefined
    }
    switch (classifySudoError(k.sudoError.code, k.sudoError.message)) {
        case 'password': return t('sudo needs a password (only passwordless sudo -n is used)')
        case 'denied': return t('this account may not use sudo')
        case 'missing': return t('there is no sudo on the server')
        default: return t('sudo failed: {0}', k.sudoError.message)
    }
}

function summary (l: Loaded): string {
    const k = l.keys
    const keys = allKeys(k)
    const invalid = k.files.reduce((n, f) => n + f.lines.filter(x => x.kind === 'invalid').length, 0)
    const parts = [t('{0} keys', String(keys.length))]
    if (invalid) {
        parts.push(t('{0} broken lines', String(invalid)))
    }
    if (k.readOnly) {
        parts.push(k.via === 'sudo' ? t('read with sudo, read-only') : t('read-only'))
        const problem = sudoProblem(k)
        if (problem) {
            parts.push(problem)
        }
    } else {
        const a = authLabel(l.auth)
        if (a) {
            parts.push(a)
        }
    }
    const p = passwordLabel(k)
    if (p) {
        parts.push(p)
    }
    if (k.sshd.pubkeyAuthentication === false) {
        parts.push(t('$(warning) sshd_config: PubkeyAuthentication no'))
    }
    if (k.sshd.otherKeyFiles) {
        parts.push(t('$(warning) sshd reads keys from {0}', k.sshd.otherKeyFiles))
    }
    return parts.join(' · ')
}

interface LinePick extends vscode.QuickPickItem {
    file?: KeyFile
    entry?: AuthorizedKeyLine
}

function keyDetail (l: Loaded, k: KeyEntry, local: Map<string, string>): string | undefined {
    const id = blobId(k.blob)
    const parts: string[] = []
    if (inUseId(l.auth) === id) {
        parts.push(t('$(pass-filled) this connection logged in with it'))
    }
    const mine = local.get(id)
    if (mine) {
        parts.push(t('on this PC: {0}', mine))
    }
    if (k.options.length) {
        parts.push(`${isRestricted(k) ? '$(lock) ' : ''}${optionsSummary(k)}`)
    }
    parts.push(...k.warnings.map(w => `$(warning) ${w}`))
    return parts.join(' · ') || undefined
}

function items (l: Loaded, local: Map<string, string>, buttons: vscode.QuickInputButton[]): LinePick[] {
    const out: LinePick[] = []
    for (const f of l.keys.files) {
        const state = stateLabel(f)
        const attrs = [f.mode, f.symlink ? t('symbolic link') : '', state].filter(Boolean).join(', ')
        out.push({ label: `${fileLabel(f)}${attrs ? ` (${attrs})` : ''}`, kind: vscode.QuickPickItemKind.Separator })
        if (f.state !== 'ok') {
            continue
        }
        if (!f.lines.some(x => x.kind !== 'blank')) {
            out.push({ label: t('$(info) empty'), file: f })
        }
        for (const x of f.lines) {
            if (x.kind === 'key') {
                out.push({
                    label: `$(${inUseId(l.auth) === blobId(x.blob) ? 'star-full' : 'key'}) ${x.comment ? plainLabel(x.comment) : t('(no comment)')}`,
                    description: `${x.label}${x.bits ? ` ${x.bits}` : ''} · ${x.fingerprint}`,
                    detail: keyDetail(l, x, local),
                    buttons,
                    file: f,
                    entry: x,
                })
            } else if (x.kind === 'invalid') {
                out.push({
                    label: t('$(warning) line {0}: not a valid key', String(x.line)),
                    description: x.error,
                    detail: x.raw.length > 120 ? `${x.raw.slice(0, 120)}…` : x.raw,
                    buttons: buttons.slice(1),
                    file: f,
                    entry: x,
                })
            } else if (x.kind === 'comment') {
                out.push({ label: `$(comment) ${plainLabel(x.raw.trim().slice(0, 120))}`, file: f, entry: x })
            }
        }
    }
    return out
}

// ---------------------------------------------------------------- changes

async function write (ctx: CommandContext, profile: HostProfile, f: KeyFile, content: string): Promise<WriteResult> {
    const expected = f.state === 'ok' && f.hash ? f.hash : 'missing'
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { stdin: Buffer.from(writeScript(f.path, expected, content)) })
        const result = parseWriteOutput(r.stdout.toString('utf8'))
        return !result.ok && result.reason === 'failed' && !result.detail && r.stderr.trim() ? { ...result, detail: r.stderr.trim() } : result
    })
}

function writeError (profile: HostProfile, f: KeyFile, r: Exclude<WriteResult, { ok: true }>): Error {
    switch (r.reason) {
        case 'changed': return new Error(t('{0}: {1} changed on the server since it was read; nothing was written. Look at the list again and retry.', profile.name, f.path))
        case 'symlink': return new Error(t('{0}: {1} is a symbolic link; change the file it points to yourself.', profile.name, f.path))
        case 'readonly': return new Error(t('{0}: {1} is not writable for this account.', profile.name, f.path))
        case 'owner': return new Error(t('{0}: {1} belongs to another account (uid {2}); it was left as it is.', profile.name, f.path, r.detail ?? '?'))
        default: return new Error(t('{0}: could not write {1}: {2}', profile.name, f.path, r.detail || '?'))
    }
}

function canWrite (profile: HostProfile, k: AuthorizedKeys, f: KeyFile): void {
    if (k.readOnly) {
        throw new Error(t('{0}: the keys of another account are only shown, not changed', profile.name))
    }
    if (f.state === 'denied' || f.state === 'notfile' || f.state === 'dangling') {
        throw new Error(t('{0}: {1} is {2}; it was left as it is.', profile.name, f.path, stateLabel(f) ?? f.state))
    }
    if (f.symlink) {
        throw new Error(t('{0}: {1} is a symbolic link; change the file it points to yourself.', profile.name, f.path))
    }
}

export interface AddResult {
    added: string[]
    /** Already in the file */
    skipped: string[]
}

async function addKeys (ctx: CommandContext, profile: HostProfile, l: Loaded, text: string, confirm: boolean): Promise<AddResult | undefined> {
    const parsed = parseNewKeys(text)
    if (parsed.errors.length) {
        throw new Error(t('Not a public key: {0}', parsed.errors.join('; ')))
    }
    const f = l.keys.files.find(x => x.name === 'authorized_keys')
    if (!f) {
        throw new Error(t('{0}: could not read authorized_keys: {1}', profile.name, '?'))
    }
    canWrite(profile, l.keys, f)
    const present = new Set(allKeys(l.keys).map(k => blobId(k.key.blob)))
    const fresh: KeyEntry[] = []
    const skipped: string[] = []
    for (const k of parsed.keys) {
        if (present.has(blobId(k.blob))) {
            skipped.push(k.fingerprint)
        } else {
            present.add(blobId(k.blob))
            fresh.push(k)
        }
    }
    if (!fresh.length) {
        if (confirm) {
            void vscode.window.showInformationMessage(t('{0}: the key is already in authorized_keys', profile.name))
        }
        return { added: [], skipped }
    }
    if (confirm) {
        const add = t('Add')
        const detail = fresh.map(k => `${k.label} ${k.fingerprint} ${k.comment}${k.options.length ? `\n  ${optionsSummary(k)}` : ''}`).join('\n') +
            '\n\n' + t('Whoever has the private key can log in as {0}.', l.keys.user)
        if (await vscode.window.showWarningMessage(t('Add {0} keys to {1} on {2}?', String(fresh.length), f.path, profile.name), { modal: true, detail }, add) !== add) {
            return undefined
        }
    }
    const r = await write(ctx, profile, f, appendKeys(f.state === 'ok' ? f.text : '', fresh.map(k => k.raw)))
    if (!r.ok) {
        throw writeError(profile, f, r)
    }
    if (confirm) {
        void vscode.window.showInformationMessage(t('{0}: added {1} keys to {2}', profile.name, String(fresh.length), f.path))
    }
    return { added: fresh.map(k => k.fingerprint), skipped }
}

export type RemoveResult = { removed: number, backup: string } | { refused: 'lastKey' | 'risky' | 'notFound', check?: RemovalCheck }

function removalWarning (c: RemovalCheck): string {
    const lines: string[] = []
    if (c.inUse) {
        lines.push(t('This is the key this connection logged in with. The connection stays open, but new logins with this key will fail.'))
    }
    if (c.lastKey) {
        lines.push(t('No key will be left in authorized_keys.'))
    }
    lines.push(c.passwordLogin === 'no'
        ? t('Password login is off on this server (sshd_config).')
        : t('It is not known whether this server allows password login.'))
    return lines.join('\n')
}

async function removeKey (
    ctx: CommandContext, profile: HostProfile, l: Loaded, f: KeyFile, entry: AuthorizedKeyLine, opts: { confirm: boolean, force?: boolean },
): Promise<RemoveResult | undefined> {
    canWrite(profile, l.keys, f)
    const check = checkRemoval(l.keys, [{ file: f.name, line: entry.line }], inUseId(l.auth), l.auth?.method === 'password' || l.auth?.method === 'keyboard-interactive')
    const what = isKey(entry) ? `${entry.label} ${entry.fingerprint} ${entry.comment}` : t('line {0}: {1}', String(entry.line), entry.raw.slice(0, 80))
    if (check.refuse) {
        if (opts.confirm) {
            void vscode.window.showErrorMessage(t('Not removed: nobody could log in to {0} as {1} with SSH anymore.', profile.name, l.keys.user), {
                modal: true,
                detail: `${what}\n\n${removalWarning(check)}\n\n${t('Add another key first (or turn on password login), then remove this one.')}`,
            })
        }
        return { refused: 'lastKey', check }
    }
    if (opts.confirm) {
        const remove = check.risky ? t('Remove Anyway') : t('Remove')
        const detail = check.risky
            ? `${what}\n\n${removalWarning(check)}\n\n${t('Make sure you have another way in (another key, the console) before you go on.')}`
            : `${what}\n\n${t('A copy of the file is kept as {0}.', `${f.path}.dari-bak`)}`
        const title = check.risky ? t('Remove a key you may need to log in to {0}?', profile.name) : t('Remove this key from {0} on {1}?', f.path, profile.name)
        if (await vscode.window.showWarningMessage(title, { modal: true, detail }, remove) !== remove) {
            return undefined
        }
    } else if (check.risky && !opts.force) {
        return { refused: 'risky', check }
    }
    const r = await write(ctx, profile, f, removeLines(f.text, [entry.line]))
    if (!r.ok) {
        throw writeError(profile, f, r)
    }
    if (opts.confirm) {
        void vscode.window.showInformationMessage(t('{0}: removed the key from {1} (backup: {2})', profile.name, f.path, `${f.path}.dari-bak`))
    }
    return { removed: 1, backup: `${f.path}.dari-bak` }
}

async function openFile (profile: HostProfile, l: Loaded, name?: KeyFileName): Promise<void> {
    const f = l.keys.files.find(x => x.name === (name ?? 'authorized_keys') && x.state === 'ok') ?? l.keys.files.find(x => x.state === 'ok')
    if (!f) {
        throw new Error(t('{0}: there is no authorized_keys file for {1}', profile.name, l.keys.target))
    }
    await showOutput(`${f.name} (${l.keys.target}@${profile.name})`, f.text, 'plaintext')
}

interface SourcePick extends vscode.QuickPickItem {
    file?: string
    browse?: boolean
    paste?: boolean
}

/** The key to add: a .pub file in ~/.ssh, another file, or pasted text */
async function askKey (profile: HostProfile, l: Loaded): Promise<string | undefined> {
    const dir = path.join(os.homedir(), '.ssh')
    const present = new Set(allKeys(l.keys).map(k => blobId(k.key.blob)))
    const picks: SourcePick[] = []
    let names: string[] = []
    try {
        names = fs.readdirSync(dir).filter(n => n.endsWith('.pub')).sort()
    } catch {
        // no ~/.ssh
    }
    for (const n of names) {
        let k: KeyEntry | undefined
        try {
            k = parseNewKeys(fs.readFileSync(path.join(dir, n), 'utf8')).keys[0]
        } catch {
            continue
        }
        if (k) {
            const there = present.has(blobId(k.blob))
            picks.push({ label: `$(key) ${n}`, description: `${k.label} · ${k.comment}`, detail: there ? t('already on the server') : k.fingerprint, file: path.join(dir, n) })
        }
    }
    picks.push({ label: t('$(folder-opened) Choose a public key file…'), browse: true }, { label: t('$(clippy) Paste a public key…'), paste: true })
    const pick = await vscode.window.showQuickPick(picks, { title: t('Add a key for {0} on {1}', l.keys.user, profile.name), placeHolder: t('A public key (.pub) from this PC, or pasted text') })
    if (!pick) {
        return undefined
    }
    if (pick.file) {
        return fs.readFileSync(pick.file, 'utf8')
    }
    if (pick.browse) {
        const files = await vscode.window.showOpenDialog({
            title: t('Public key file'), canSelectMany: false, defaultUri: vscode.Uri.file(dir), filters: { [t('Public keys')]: ['pub'], [t('All files')]: ['*'] },
        })
        return files?.[0] ? fs.readFileSync(files[0].fsPath, 'utf8') : undefined
    }
    return vscode.window.showInputBox({
        title: t('Add a key for {0} on {1}', l.keys.user, profile.name),
        prompt: t('One public key line, e.g. ssh-ed25519 AAAA… comment (options like from="…" in front are kept)'),
        ignoreFocusOut: true,
        validateInput: v => {
            if (!v.trim()) {
                return undefined
            }
            const r = parseNewKeys(v)
            return r.errors.length ? r.errors.join('; ') : undefined
        },
    })
}

interface ActionPick extends vscode.QuickPickItem {
    action: 'copyFp' | 'copyLine' | 'remove'
}

async function keyActions (ctx: CommandContext, profile: HostProfile, l: Loaded, f: KeyFile, entry: AuthorizedKeyLine): Promise<boolean> {
    const actions: ActionPick[] = []
    if (isKey(entry)) {
        actions.push({ label: t('$(copy) Copy the fingerprint'), description: entry.fingerprint, action: 'copyFp' })
    }
    actions.push({ label: t('$(copy) Copy the line'), action: 'copyLine' })
    if (!l.keys.readOnly) {
        actions.push({ label: t('$(trash) Remove…'), action: 'remove' })
    }
    const pick = await vscode.window.showQuickPick(actions, { title: isKey(entry) ? `${entry.comment || entry.fingerprint} — ${fileLabel(f)}` : t('line {0}: {1}', String(entry.line), fileLabel(f)) })
    switch (pick?.action) {
        case 'copyFp':
            await vscode.env.clipboard.writeText((entry as KeyEntry).fingerprint)
            return false
        case 'copyLine':
            await vscode.env.clipboard.writeText(entry.raw.replace(/\r$/, ''))
            return false
        case 'remove':
            return !!(await removeKey(ctx, profile, l, f, entry, { confirm: true }))
    }
    return false
}

async function askUser (profile: HostProfile, current: string): Promise<string | undefined> {
    const v = await vscode.window.showInputBox({
        title: t('Another account on {0}', profile.name),
        prompt: t('Account name; its keys are read as root or with passwordless sudo (sudo -n), and only shown'),
        value: current,
        validateInput: s => validAccountName(s.trim()) ? undefined : t('Letters, digits, _ . - (not first), up to 32 characters'),
    })
    return v?.trim() || undefined
}

async function showKeys (ctx: CommandContext, profile: HostProfile, initialUser?: string): Promise<void> {
    let user = initialUser
    const qp = vscode.window.createQuickPick<LinePick>()
    qp.placeholder = t('Reading authorized_keys…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const asText: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open as text') }
    const add: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('add'), tooltip: t('Add a key…') }
    const other: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('person'), tooltip: t('Another account…') }
    const copy: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: t('Copy the fingerprint') }
    const remove: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Remove…') }
    const local = localKeys()
    let loaded: Loaded | undefined
    const render = (): void => {
        if (!loaded) {
            return
        }
        const k = loaded.keys
        qp.title = k.readOnly ? t('Authorized keys of {0} on {1} (read-only)', k.target, profile.name) : t('Authorized keys: {0}@{1}', k.target, profile.name)
        qp.buttons = k.readOnly ? [other, asText, refresh] : [add, other, asText, refresh]
        qp.items = items(loaded, local, k.readOnly ? [copy] : [copy, remove])
        qp.placeholder = summary(loaded)
    }
    const reload = async (): Promise<void> => {
        qp.busy = true
        try {
            loaded = await load(ctx, profile, user)
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    /** Hides the list for a dialog, then shows it again, re-read after a change */
    const run = (job: () => Promise<boolean | void>): void => {
        qp.hide()
        job().then(changed => {
            if (changed !== undefined) {
                void showKeys(ctx, profile, user)
            }
        }, e => {
            void vscode.window.showErrorMessage(errorMessage(e))
        })
    }
    qp.onDidTriggerButton(b => {
        const l = loaded
        if (b === refresh) {
            void reload()
        } else if (l && b === asText) {
            run(() => openFile(profile, l))
        } else if (l && b === add) {
            run(async () => {
                const text = await askKey(profile, l)
                if (text) {
                    await addKeys(ctx, profile, l, text, true)
                }
                return true
            })
        } else if (b === other) {
            run(async () => {
                const u = await askUser(profile, user ?? l?.keys.target ?? '')
                if (u) {
                    user = u === l?.keys.user ? undefined : u
                }
                return true
            })
        }
    })
    qp.onDidTriggerItemButton(e => {
        const l = loaded
        const { file, entry } = e.item
        if (!l || !file || !entry) {
            return
        }
        if (e.button === copy && isKey(entry)) {
            void vscode.env.clipboard.writeText(entry.fingerprint)
            void vscode.window.setStatusBarMessage(t('Copied {0}', entry.fingerprint), 3000)
        } else if (e.button === remove) {
            run(async () => {
                await removeKey(ctx, profile, l, file, entry, { confirm: true })
                return true
            })
        }
    })
    qp.onDidAccept(() => {
        const l = loaded
        const { file, entry } = qp.selectedItems[0] ?? {}
        if (l && file && entry && entry.kind !== 'blank') {
            run(async () => {
                await keyActions(ctx, profile, l, file, entry)
                return true
            })
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await reload()
}

interface Args {
    action?: 'report' | 'add' | 'remove' | 'open'
    user?: string
    key?: string
    keyFile?: string
    fingerprint?: string
    file?: KeyFileName
    line?: number
    force?: boolean
}

/**
 * For the key manager's "Add to authorized_keys…" after the user picked the key and the host
 * (called directly, not through the command: SEC-26 makes its `add` ask outside test mode).
 */
export async function addAuthorizedKey (ctx: CommandContext, profile: HostProfile, text: string): Promise<AddResult | undefined> {
    return addKeys(ctx, profile, await load(ctx, profile), text, false)
}

export function registerAuthorizedKeysCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('authorizedKeys', t('Authorized keys'), async (arg?: unknown): Promise<AuthorizedKeysReport | AddResult | RemoveResult | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Authorized keys'))
            if (!profile) {
                return undefined
            }
            const a: Args = arg && typeof arg === 'object' ? arg as Args : {}
            if (a.user !== undefined && !validAccountName(a.user)) {
                throw new Error(t('Not a valid account name: {0}', a.user))
            }
            if (!a.action) {
                await showKeys(ctx, profile, a.user)
                return undefined
            }
            const l = await load(ctx, profile, a.user)
            switch (a.action) {
                case 'report':
                    return report(l)
                case 'open':
                    await openFile(profile, l, a.file)
                    return undefined
                case 'add': {
                    const text = a.key ?? (a.keyFile ? fs.readFileSync(a.keyFile, 'utf8') : undefined)
                    if (!text) {
                        throw new Error(t('No public key given'))
                    }
                    // SEC-26: without the confirmation only in test mode
                    return addKeys(ctx, profile, l, text, mustConfirm(ctx.testMode, false))
                }
                case 'remove': {
                    const found = l.keys.files.flatMap(f => f.lines.filter(x =>
                        (a.file === undefined || f.name === a.file) && (a.line === undefined || x.line === a.line) &&
                        (a.fingerprint === undefined ? a.line !== undefined && x.kind !== 'blank' : isKey(x) && x.fingerprint === a.fingerprint),
                    ).map(entry => ({ f, entry })))
                    if (!found.length) {
                        return { refused: 'notFound' }
                    }
                    const confirm = mustConfirm(ctx.testMode, false)
                    return removeKey(ctx, profile, l, found[0].f, found[0].entry, { confirm, force: !confirm && a.force })
                }
            }
            return undefined
        }),
    ]
}
