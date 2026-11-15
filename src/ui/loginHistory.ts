/**
 * "Login History…": who is logged in now, the recent logins and the failed SSH logins of the last
 * 7 days by source address, in one list with a section each. Read-only. Selecting a row copies it
 * (the address for failed logins); the whole report also opens as text.
 *
 * `executeCommand('dari.loginHistory', { host | profileId, action: 'report' })` returns the parsed
 * history without showing anything.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { LoginHistory, LoginRecord, LOGINS_SCRIPT, parseLoginHistory } from '../ssh/loginHistory'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

/** Addresses listed with failed logins; the text report has all */
const TOP_SOURCES = 20

async function readHistory (ctx: CommandContext, profile: HostProfile): Promise<LoginHistory> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 64 * 1024 * 1024, stdin: Buffer.from(LOGINS_SCRIPT) })
        try {
            return parseLoginHistory(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the login history: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

function when (ms: number | undefined): string {
    if (ms === undefined) {
        return '?'
    }
    return new Date(ms).toLocaleString(vscode.env.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function sourceLabel (h: LoginHistory): string {
    const where = h.failed.source === 'btmp' ? '/var/log/btmp' : h.failed.source === 'journal' ? 'journal' : h.failed.source ?? ''
    return h.failed.viaSudo ? t('{0}, read with sudo', where) : where
}

function status (r: LoginRecord): string {
    if (r.end !== undefined) {
        return when(r.end)
    }
    switch (r.status) {
        case 'still logged in': return t('still logged in')
        case 'still running': return t('still running')
        default: return r.status ?? ''
    }
}

function summary (h: LoginHistory): string {
    const parts = [t('{0} logged in', String(h.sessions.length))]
    if (h.failed.source) {
        parts.push(h.failed.attempts
            ? t('{0} failed attempts from {1} addresses in {2} days', String(h.failed.attempts), String(h.failed.sources.length), String(h.failed.days))
            : t('no failed SSH logins in {0} days', String(h.failed.days)))
    } else if (h.failed.denied.length) {
        parts.push(t('failed logins need root or the adm group'))
    }
    return parts.join(' · ')
}

/** The whole history as text (all addresses, the server's own `who` / `last` lines) */
function reportText (profile: HostProfile, h: LoginHistory): string {
    const lines = [`# ${t('Login history: {0}', profile.name)} — ${new Date(h.now).toLocaleString(vscode.env.language)}`, '']
    lines.push(`## ${t('Logged in now ({0})', String(h.sessions.length))}`, ...h.sessions.map(s => s.line), '')
    lines.push(`## ${t('Recent logins ({0})', String(h.recent.length))}`, ...h.noRecords ? [t('No login records (wtmp is empty or missing)')] : h.recent.map(r => r.line), '')
    lines.push(`## ${t('Failed SSH logins, last {0} days', String(h.failed.days))}`)
    if (h.failed.source) {
        lines.push(t('Source: {0}', sourceLabel(h)))
        for (const s of h.failed.sources) {
            lines.push(`${String(s.attempts).padStart(7)}  ${when(s.last).padEnd(18)}  ${s.ip.padEnd(39)}  ${s.users.map(u => `${u.name || "''"}${u.count > 1 ? ` (${u.count})` : ''}`).join(', ')}`)
        }
    } else if (h.failed.denied.length) {
        lines.push(t('Not readable: {0}', h.failed.denied.join(', ')) + (h.failed.sudoError ? ` (${h.failed.sudoError})` : ''))
    }
    return `${lines.join('\n')}\n`
}

interface LoginPick extends vscode.QuickPickItem {
    copy?: string
    report?: boolean
}

function items (h: LoginHistory): LoginPick[] {
    const sep = (label: string): LoginPick => ({ label, kind: vscode.QuickPickItemKind.Separator })
    const out: LoginPick[] = [sep(t('Logged in now ({0})', String(h.sessions.length)))]
    for (const s of h.sessions) {
        out.push({
            label: `$(${s.mine ? 'person-filled' : 'person'}) ${s.user}`,
            description: [s.tty, s.from ?? t('local'), t('since {0}', when(s.since)), s.mine ? t('from your address') : ''].filter(Boolean).join(' · '),
            copy: s.line,
        })
    }
    if (!h.sessions.length) {
        out.push({ label: `$(info) ${t('Nobody is logged in with a terminal')}` })
    }
    out.push(sep(t('Recent logins ({0})', String(h.recent.length))))
    for (const r of h.recent) {
        out.push({
            label: `$(${r.system ? 'debug-restart' : 'history'}) ${r.user}`,
            description: [r.tty, r.from].filter(Boolean).join(' · '),
            detail: `${when(r.start)} → ${status(r)}${r.duration ? ` (${r.duration})` : ''}`,
            copy: r.line,
        })
    }
    if (h.noRecords) {
        out.push({ label: `$(info) ${t('No login records (wtmp is empty or missing)')}` })
    }
    out.push(sep(t('Failed SSH logins, last {0} days', String(h.failed.days))))
    for (const s of h.failed.sources.slice(0, TOP_SOURCES)) {
        const users = s.users.slice(0, 8).map(u => `${u.name || "''"}${u.count > 1 ? ` (${u.count})` : ''}`)
        if (s.users.length > 8) {
            users.push('…')
        }
        out.push({
            label: `$(shield) ${s.ip}`,
            description: t('{0} attempts · last {1}', String(s.attempts), when(s.last)),
            detail: t('Users tried: {0}', users.join(', ')),
            copy: s.ip,
        })
    }
    if (h.failed.sources.length > TOP_SOURCES) {
        out.push({ label: `$(ellipsis) ${t('{0} more addresses — open the report', String(h.failed.sources.length - TOP_SOURCES))}`, report: true })
    }
    if (h.failed.source && !h.failed.sources.length) {
        out.push({ label: `$(check) ${t('No failed SSH logins')}`, description: sourceLabel(h) })
    } else if (h.failed.source) {
        out.push({ label: `$(info) ${t('Source: {0}', sourceLabel(h))}` })
    } else if (h.failed.denied.length) {
        out.push({
            label: `$(lock) ${t('Failed logins need root, or an account in the adm group (sudo -n was not allowed)')}`,
            detail: `${h.failed.denied.join(', ')}${h.failed.sudoError ? ` — ${h.failed.sudoError}` : ''}`,
        })
    } else {
        out.push({ label: `$(info) ${t('No SSH log found (journal, auth.log, secure, messages, btmp)')}` })
    }
    return out
}

async function showHistory (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<LoginPick>()
    qp.title = t('Login history: {0}', profile.name)
    qp.placeholder = t('Reading the login history…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const asText: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open as text') }
    qp.buttons = [refresh, asText]
    let history: LoginHistory | undefined
    const openReport = (): void => {
        if (history) {
            qp.hide()
            void showOutput(t('Login history: {0}', profile.name), reportText(profile, history), 'markdown')
        }
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            history = await readHistory(ctx, profile)
            qp.items = items(history)
            qp.placeholder = summary(history)
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        } else if (b === asText) {
            openReport()
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick?.report) {
            openReport()
        } else if (pick?.copy) {
            void vscode.env.clipboard.writeText(pick.copy)
            void vscode.window.setStatusBarMessage(t('Copied {0}', pick.copy.length > 60 ? `${pick.copy.slice(0, 60)}…` : pick.copy), 3000)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

export function registerLoginHistoryCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('loginHistory', t('Login history'), async (arg?: unknown): Promise<LoginHistory | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Login history'))
            if (!profile) {
                return undefined
            }
            const action = (arg && typeof arg === 'object' ? (arg as { action?: unknown }).action : undefined)
            if (action === 'report') {
                return readHistory(ctx, profile)
            }
            await showHistory(ctx, profile)
            return undefined
        }),
    ]
}
