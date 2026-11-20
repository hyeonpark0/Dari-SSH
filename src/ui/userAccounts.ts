/**
 * "User Accounts…": the accounts of a server in a list, people first (system accounts behind a
 * toggle), with groups, sudo rights, last login, password / account state and SSH key count; a
 * pick opens the details as text. Read-only: changes (lock, sudo group, new account) are only typed
 * into an SSH terminal after a confirmation, where the user reads and runs them (Enter).
 *
 * `executeCommand('dari.userAccounts', { host | profileId, action: 'report' })` returns the parsed
 * accounts without showing anything.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import {
    Account, AccountChange, AccountList, ACCOUNTS_SCRIPT, addUserCommand, changeCommand, isAdmin, isLocked, parseAccounts, summarize,
    validAccountName,
} from '../ssh/userAccounts'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

async function readAccounts (ctx: CommandContext, profile: HostProfile): Promise<AccountList> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 32 * 1024 * 1024, stdin: Buffer.from(ACCOUNTS_SCRIPT) })
        try {
            return parseAccounts(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the user accounts: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

function when (ms: number | undefined): string {
    if (ms === undefined) {
        return '?'
    }
    return new Date(ms).toLocaleString(vscode.env.language, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function day (ms: number): string {
    return new Date(ms).toLocaleDateString(vscode.env.language, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

function sudoLabel (a: Account): string | undefined {
    const s = a.sudo
    if (!s) {
        return a.uid === 0 ? t('root') : undefined
    }
    if (!s.known) {
        return t('sudo group {0} (rules not readable)', s.groups.join(', '))
    }
    if (s.all) {
        return s.nopasswd ? t('sudo: all commands, no password') : t('sudo: all commands')
    }
    return s.nopasswd ? t('sudo: some commands, no password') : t('sudo: some commands')
}

function passwordLabel (a: Account): string | undefined {
    const p = a.password
    if (!p) {
        return undefined
    }
    if (p.accountExpired) {
        return t('account expired (no login at all)')
    }
    switch (p.state) {
        case 'locked': return t('password locked')
        case 'nopassword': return a.loginShell ? t('no password (SSH keys only)') : undefined
        case 'empty': return t('empty password')
    }
    if (p.mustChange) {
        return t('must set a new password at the next login')
    }
    return p.passwordExpired ? t('password expired') : undefined
}

function lastLoginLabel (list: AccountList, a: Account): string {
    const l = a.lastLogin
    if (l) {
        return t('last login {0}', `${when(l.time)}${l.from ? ` · ${l.from}` : l.port ? ` · ${l.port}` : ''}`)
    }
    return list.lastLogSource ? t('never logged in') : t('no login record')
}

function keysLabel (a: Account): string | undefined {
    if (a.keys === 'denied') {
        return t('SSH keys: not readable')
    }
    return a.keys?.count ? t('{0} SSH keys', String(a.keys.count)) : undefined
}

function icon (a: Account): string {
    if (isLocked(a)) {
        return 'lock'
    }
    if (isAdmin(a)) {
        return 'shield'
    }
    return a.person ? 'person' : 'gear'
}

function summary (list: AccountList, hidden: number): string {
    const s = summarize(list)
    const parts = [hidden
        ? t('{0} people, {1} can use sudo, {2} system accounts hidden', String(s.people), String(s.admins), String(hidden))
        : t('{0} people, {1} can use sudo, {2} system accounts', String(s.people), String(s.admins), String(s.system))]
    if (list.access === 'self') {
        parts.push(t('without root: no password state, sudo from groups'))
    } else if (list.access === 'sudo') {
        parts.push(t('read with sudo'))
    }
    if (list.truncated) {
        parts.push(t('first {0} accounts', String(list.accounts.length)))
    }
    return parts.join(' · ')
}

function access (list: AccountList): string {
    switch (list.access) {
        case 'root': return t('Read as root.')
        case 'sudo': return t('Read with passwordless sudo (sudo -n).')
        default:
            return t('Read without root: /etc/shadow, the sudoers files and other accounts’ authorized_keys need root or passwordless sudo{0}.',
                list.sudoError ? ` (${list.sudoError})` : '')
    }
}

/** The details of one account as Markdown */
function accountText (profile: HostProfile, list: AccountList, a: Account): string {
    const lines = [`# ${a.name} — ${profile.name}`, '']
    const row = (k: string, v: string | undefined): void => {
        if (v) {
            lines.push(`- ${k}: ${v}`)
        }
    }
    row(t('Name'), a.gecos || undefined)
    row('uid / gid', `${a.uid} / ${a.gid}${a.primaryGroup ? ` (${a.primaryGroup})` : ''}`)
    row(t('Home'), a.home)
    row(t('Shell'), a.loginShell ? a.shell : t('{0} (no login)', a.shell || '-'))
    row(t('Kind'), [a.person ? t('person') : t('system account'), a.current ? t('the account of this connection') : '', a.directory ? t('from a directory (LDAP / SSSD), not /etc/passwd') : ''].filter(Boolean).join(', '))
    lines.push('', `## ${t('Groups')}`, '', a.groups.length ? a.groups.join(', ') : '-', '')

    lines.push(`## sudo`, '')
    if (a.sudo?.rules.length) {
        for (const r of a.sudo.rules) {
            lines.push(`- \`${r.line}\` — ${r.file}${r.group ? `, ${t('group {0}', r.group)}` : ''}`)
        }
    } else if (a.sudo) {
        lines.push(t('Member of {0}; the sudoers rules are not readable without root.', a.sudo.groups.join(', ')))
    } else if (a.uid === 0) {
        lines.push(t('root (everything)'))
    } else {
        lines.push(list.sudoersRead ? t('No sudo rule for this account.') : t('Not in a sudo / wheel / admin group (the sudoers rules are not readable without root).'))
    }
    lines.push('')

    lines.push(`## ${t('Password and account')}`, '')
    const p = a.password
    if (!p) {
        lines.push(list.shadowRead ? t('No entry in /etc/shadow.') : t('Unknown: /etc/shadow needs root or passwordless sudo.'))
    } else {
        row(t('Password'), {
            set: t('set'), locked: t('locked (usermod -L / passwd -l); SSH keys still work'), nopassword: t('none (no password login; SSH keys still work)'), empty: t('empty'),
        }[p.state])
        row(t('Last changed'), p.mustChange ? t('must be changed at the next login') : p.lastChange !== undefined ? day(p.lastChange) : undefined)
        row(t('Password expires'), p.expires !== undefined ? `${day(p.expires)}${p.passwordExpired ? ` (${t('expired')})` : ''}` : t('never'))
        row(t('Account expires'), p.accountExpires !== undefined ? `${day(p.accountExpires)}${p.accountExpired ? ` (${t('expired: no login at all, not even with a key')})` : ''}` : t('never'))
    }
    lines.push('')

    lines.push(`## ${t('Last login')}`, '')
    const l = a.lastLogin
    lines.push(l ? `${when(l.time)}${l.port ? ` · ${l.port}` : ''}${l.from ? ` · ${l.from}` : ''} (${l.source})` : lastLoginLabel(list, a), '')

    lines.push(`## ${t('SSH keys')} (~/.ssh/authorized_keys)`, '')
    if (a.keys === 'denied') {
        lines.push(t('Not readable without root.'))
    } else if (!a.keys) {
        lines.push(t('Not looked at (no login shell).'))
    } else {
        lines.push(t('{0} keys', String(a.keys.count)))
        for (const f of a.keys.fingerprints) {
            lines.push(`- \`${f}\``)
        }
    }
    lines.push('')

    const commands = changes(list, a)
    if (commands.length) {
        lines.push(`## ${t('Commands (run them yourself in a terminal)')}`, '')
        for (const c of commands) {
            lines.push(`- ${changeLabel(c.change, list.adminGroups[0])}: \`${c.command}\``)
        }
        lines.push('')
    }
    lines.push('---', access(list), '')
    return lines.join('\n')
}

/** All accounts as Markdown */
function reportText (profile: HostProfile, list: AccountList): string {
    const lines = [`# ${t('User accounts: {0}', profile.name)} — ${when(list.now)}`, '', summary(list, 0), '', access(list), '']
    const table = (title: string, accounts: Account[]): void => {
        if (!accounts.length) {
            return
        }
        lines.push(`## ${title}`, '', `| ${t('Account')} | uid | ${t('Shell')} | ${t('Groups')} | sudo | ${t('Password')} | ${t('Last login')} | ${t('SSH keys')} |`, '|---|---|---|---|---|---|---|---|')
        for (const a of accounts) {
            const keys = a.keys === 'denied' ? '?' : a.keys ? String(a.keys.count) : ''
            const login = a.lastLogin ? `${when(a.lastLogin.time)}${a.lastLogin.from ? ` ${a.lastLogin.from}` : ''}` : ''
            lines.push(`| ${a.name}${a.current ? ' *' : ''} | ${a.uid} | ${a.shell} | ${a.groups.join(', ')} | ${sudoLabel(a) ?? ''} | ${passwordLabel(a) ?? ''} | ${login} | ${keys} |`)
        }
        lines.push('')
    }
    table(t('People ({0})', String(list.accounts.filter(a => a.person).length)), list.accounts.filter(a => a.person))
    table(t('System accounts ({0})', String(list.accounts.filter(a => !a.person).length)), list.accounts.filter(a => !a.person))
    lines.push(t('* the account of this connection'), '')
    return lines.join('\n')
}

function changeLabel (change: AccountChange, group: string | undefined): string {
    switch (change) {
        case 'lock': return t('Lock the password')
        case 'unlock': return t('Unlock the password')
        case 'expire': return t('Disable the account (no login at all, not even with a key)')
        case 'unexpire': return t('Enable the account again')
        case 'mustChange': return t('Require a new password at the next login')
        case 'password': return t('Set a new password')
        case 'addAdmin': return t('Add to the {0} group (sudo)', group ?? '')
        case 'removeAdmin': return t('Remove from the {0} group (sudo)', group ?? '')
    }
}

/** The changes that make sense for the account, with the server's own commands */
function changes (list: AccountList, a: Account): { change: AccountChange, command: string }[] {
    // LDAP / SSSD accounts are changed in the directory, not with the local tools
    if (a.directory) {
        return []
    }
    const group = list.adminGroups[0]
    const p = a.password
    const wanted: AccountChange[] = []
    if (!p || p.state === 'set' || p.state === 'empty') {
        wanted.push('lock')
    }
    if (!p || p.state === 'locked') {
        wanted.push('unlock')
    }
    wanted.push('password')
    if (a.loginShell && (!p || !p.mustChange)) {
        wanted.push('mustChange')
    }
    wanted.push(p?.accountExpired ? 'unexpire' : 'expire')
    if (!p) {
        wanted.push('unexpire')
    }
    if (a.uid !== 0 && group) {
        wanted.push(a.groups.includes(group) ? 'removeAdmin' : 'addAdmin')
    }
    const root = list.uid === 0
    return wanted.flatMap(change => {
        const command = changeCommand(change, a.name, { root, tools: list.tools, group })
        return command ? [{ change, command }] : []
    })
}

/** Types the command into a new SSH terminal without Enter: the user reads it and runs it (sudo asks there) */
async function offerInTerminal (ctx: CommandContext, profile: HostProfile, command: string, warning?: string): Promise<boolean> {
    const open = t('Type in Terminal')
    const detail = [command, warning ?? '', t('Nothing runs until you press Enter in the terminal; sudo may ask for your password there.')].filter(Boolean).join('\n\n')
    if (await vscode.window.showWarningMessage(t('Type this command into a new terminal on {0}?', profile.name), { modal: true, detail }, open) !== open) {
        return false
    }
    const terminal = vscode.window.createTerminal({ ...sshTerminalOptions(profile, ctx.manager, ctx.logger), iconPath: new vscode.ThemeIcon('person') })
    terminal.show()
    // queued until the shell is open; the leading space keeps it out of the shell history; no Enter
    terminal.sendText(` ${command}`, false)
    return true
}

interface ChangePick extends vscode.QuickPickItem {
    change: AccountChange
    command: string
}

async function pickChange (ctx: CommandContext, profile: HostProfile, list: AccountList, a: Account): Promise<void> {
    const items: ChangePick[] = changes(list, a).map(c => ({ label: changeLabel(c.change, list.adminGroups[0]), description: c.command, change: c.change, command: c.command }))
    if (!items.length) {
        void vscode.window.showInformationMessage(t('{0}: no account tools (usermod, passwd…) found on the server', profile.name))
        return
    }
    const pick = await vscode.window.showQuickPick(items, {
        title: t('Change {0} on {1} (in a terminal)', a.name, profile.name),
        placeHolder: t('The command is typed into a terminal; you run it there'),
    })
    if (!pick) {
        return
    }
    const risky = a.current && ['lock', 'expire', 'removeAdmin', 'mustChange'].includes(pick.change)
    await offerInTerminal(ctx, profile, pick.command, risky ? t('This is the account you are logged in with.') : undefined)
}

async function addUser (ctx: CommandContext, profile: HostProfile, list: AccountList): Promise<void> {
    const name = await vscode.window.showInputBox({
        title: t('New account on {0}', profile.name),
        prompt: t('Account name; the command is typed into a terminal, where you run it'),
        validateInput: v => !validAccountName(v.trim()) ? t('Letters, digits, _ . - (not first), up to 32 characters')
            : list.accounts.some(a => a.name === v.trim()) ? t('{0} already exists', v.trim()) : undefined,
    })
    if (!name) {
        return
    }
    const command = addUserCommand(name.trim(), { root: list.uid === 0, tools: list.tools })
    if (!command) {
        throw new Error(t('{0}: no useradd or adduser on the server', profile.name))
    }
    await offerInTerminal(ctx, profile, command)
}

interface AccountPick extends vscode.QuickPickItem {
    account?: Account
}

function items (list: AccountList, showAll: boolean, buttons: vscode.QuickInputButton[]): { items: AccountPick[], hidden: number } {
    const sep = (label: string): AccountPick => ({ label, kind: vscode.QuickPickItemKind.Separator })
    const row = (a: Account): AccountPick => ({
        label: `$(${icon(a)}) ${plainLabel(a.name)}`,
        description: [a.current ? t('you') : '', `uid ${a.uid}`, a.shell, a.gecos, a.directory ? t('directory') : ''].filter(Boolean).join(' · '),
        detail: [sudoLabel(a), passwordLabel(a), a.loginShell ? lastLoginLabel(list, a) : undefined, keysLabel(a), a.groups.length > 1 ? t('groups: {0}', a.groups.join(', ')) : undefined]
            .filter(Boolean).join(' · ') || undefined,
        buttons,
        account: a,
    })
    const people = list.accounts.filter(a => a.person)
    const withShell = list.accounts.filter(a => !a.person && a.loginShell)
    const others = list.accounts.filter(a => !a.person && !a.loginShell)
    const out: AccountPick[] = [sep(t('People ({0})', String(people.length))), ...people.map(row)]
    if (withShell.length) {
        out.push(sep(t('System accounts with a login shell ({0})', String(withShell.length))), ...withShell.map(row))
    }
    if (showAll && others.length) {
        out.push(sep(t('System accounts ({0})', String(others.length))), ...others.map(row))
    }
    return { items: out, hidden: showAll ? 0 : others.length }
}

async function showAccounts (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<AccountPick>()
    qp.title = t('User accounts: {0}', profile.name)
    qp.placeholder = t('Reading the user accounts…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    let showAll = false
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const asText: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open as text') }
    const add: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('person-add'), tooltip: t('New account (in a terminal)…') }
    const allButton = (): vscode.QuickInputButton => showAll
        ? { iconPath: new vscode.ThemeIcon('eye-closed'), tooltip: t('Hide system accounts') }
        : { iconPath: new vscode.ThemeIcon('eye'), tooltip: t('Show system accounts') }
    let toggle = allButton()
    const setButtons = (): void => {
        qp.buttons = [toggle, add, asText, refresh]
    }
    setButtons()
    const copy: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: t('Copy the account name') }
    const change: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('terminal'), tooltip: t('Change (in a terminal)…') }
    let list: AccountList | undefined
    const render = (): void => {
        if (!list) {
            return
        }
        const r = items(list, showAll, [copy, change])
        qp.items = r.items
        qp.placeholder = summary(list, r.hidden)
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            list = await readAccounts(ctx, profile)
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (job: () => Promise<unknown>): void => {
        qp.hide()
        job().catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        } else if (b === toggle) {
            showAll = !showAll
            toggle = allButton()
            setButtons()
            render()
        } else if (b === asText && list) {
            const l = list
            run(() => showOutput(t('User accounts: {0}', profile.name), reportText(profile, l), 'markdown'))
        } else if (b === add && list) {
            const l = list
            run(() => addUser(ctx, profile, l))
        }
    })
    qp.onDidTriggerItemButton(e => {
        const a = e.item.account
        if (!a || !list) {
            return
        }
        if (e.button === copy) {
            void vscode.env.clipboard.writeText(a.name)
            void vscode.window.setStatusBarMessage(t('Copied {0}', a.name), 3000)
        } else {
            const l = list
            run(() => pickChange(ctx, profile, l, a))
        }
    })
    qp.onDidAccept(() => {
        const a = qp.selectedItems[0]?.account
        if (a && list) {
            const l = list
            run(() => showOutput(`${a.name} (${profile.name})`, accountText(profile, l, a), 'markdown'))
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

export function registerUserAccountCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('userAccounts', t('User accounts'), async (arg?: unknown): Promise<AccountList | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: User accounts'))
            if (!profile) {
                return undefined
            }
            const action = (arg && typeof arg === 'object' ? (arg as { action?: unknown }).action : undefined)
            if (action === 'report') {
                return readAccounts(ctx, profile)
            }
            await showAccounts(ctx, profile)
            return undefined
        }),
    ]
}
