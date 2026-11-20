/**
 * SFTP-36: "Use sudo for Files" — per host, until turned off, disconnected or the window closes.
 * Files the login user may not read or write go through the server's own sudo (src/sftp/sudoFs.ts);
 * everything else still uses SFTP as that user. The sudo password (when sudo wants one) is the
 * saved SSH password of the login user if sudo accepts it, otherwise asked for; it is kept in
 * memory only, never saved.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { harmlessArgs } from '../core/unattended'
import { hostPasswordKey } from '../config/secrets'
import { HostProfile } from '../config/profile'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { SudoAuth, SudoProblem, sudoProblemText, usablePassword } from '../sftp/sudoFs'
import { CommandContext, pickHost, resolveHost } from './common'
import type { Register } from './commands'

/**
 * `{ host, password?, interactive? }` for tests: no prompts when not interactive. SEC-26: outside
 * test mode `password` and `interactive` are ignored (the saved password is not used silently, and
 * the command cannot be used to try passwords); `host` still preselects the host.
 */
export interface SudoArgs {
    host?: string
    profileId?: string
    password?: string
    interactive?: boolean
}

export interface SudoResult {
    ok: boolean
    mode?: SudoAuth['kind']
    problem?: SudoProblem
}

function hostFromUri (ctx: CommandContext, uri: vscode.Uri | undefined): HostProfile | undefined {
    return uri?.scheme === SFTP_SCHEME ? ctx.store.findByRef(uri.authority) : undefined
}

function activeSftpUri (): vscode.Uri | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri
    return uri?.scheme === SFTP_SCHEME ? uri : undefined
}

/** The host a sudo command is for: a remote file or folder, a host node / id, the active remote editor */
function hostOf (ctx: CommandContext, arg: unknown): HostProfile | undefined {
    if (arg instanceof vscode.Uri) {
        return hostFromUri(ctx, arg)
    }
    return resolveHost(ctx, arg) ?? hostFromUri(ctx, activeSftpUri())
}

async function askPassword (profile: HostProfile, user: string | undefined, retry: boolean): Promise<string | undefined> {
    return vscode.window.showInputBox({
        title: t('Use sudo for files on {0}', profile.name),
        prompt: retry
            ? t('sudo did not accept the password. Password of {0} for sudo:', user ?? '?')
            : t('Password of {0} for sudo (kept in memory until you turn sudo off, not saved):', user ?? '?'),
        password: true,
        ignoreFocusOut: true,
        validateInput: v => (v && !usablePassword(v) ? t('The password cannot contain line breaks') : undefined),
    })
}

/** Checks sudo on the host and turns it on for its files */
export async function useSudo (ctx: CommandContext, profile: HostProfile, opts: { password?: string, interactive: boolean }): Promise<SudoResult> {
    const id = profile.id
    let r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('SSH: checking sudo on {0}…', profile.name) },
        async () => {
            let probe = await ctx.fs.probeSudo(id, opts.password)
            if (!probe.ok && probe.problem === 'password' && opts.password === undefined) {
                const user = ctx.fs.loginUser(id)
                const saved = user ? await ctx.secrets.get(hostPasswordKey(profile, user)) : undefined
                if (saved) {
                    probe = await ctx.fs.probeSudo(id, saved)
                }
            }
            return probe
        },
    )
    if (!r.ok && (r.problem === 'password' || r.problem === 'wrong-password') && opts.interactive && opts.password === undefined) {
        const user = ctx.fs.loginUser(id)
        let retry = r.problem === 'wrong-password'
        for (let i = 0; i < 3 && !r.ok; i++) {
            const password = await askPassword(profile, user, retry)
            if (password === undefined) {
                return { ok: false, problem: 'password' }
            }
            r = await ctx.fs.probeSudo(id, password)
            retry = true
            if (!r.ok && r.problem !== 'wrong-password') {
                break
            }
        }
    }
    if (!r.ok) {
        ctx.logger.warn(`${profile.name}: sudo for files: ${r.problem}`)
        if (opts.interactive) {
            void vscode.window.showErrorMessage(t('SSH {0}: cannot use sudo for files — {1}.', profile.name, sudoProblemText(r.problem)))
        }
        return { ok: false, problem: r.problem }
    }
    ctx.fs.enableSudo(id, r.auth)
    ctx.logger.info(`${profile.name}: sudo for files on (${r.auth.kind})`)
    if (opts.interactive) {
        void vscode.window.showInformationMessage(t('SSH {0}: files you cannot read or save as {1} now go through sudo, until you turn it off or disconnect.', profile.name, ctx.fs.loginUser(id) ?? '?'))
    }
    return { ok: true, mode: r.auth.kind }
}

async function useSudoCommand (ctx: CommandContext, arg: unknown): Promise<SudoResult | undefined> {
    const given = arg && typeof arg === 'object' && !(arg instanceof vscode.Uri) ? arg as SudoArgs : undefined
    const args = given && harmlessArgs(ctx.testMode, given, ['host', 'profileId'])
    const interactive = args?.interactive ?? args?.password === undefined
    const profile = hostOf(ctx, arg) ?? (interactive
        ? await pickHost(ctx, t('Use sudo for files on which host?'), { allowQuick: false })
        : undefined)
    if (!profile) {
        return undefined
    }
    if (ctx.fs.sudoEnabled(profile.id)) {
        if (interactive) {
            void vscode.window.showInformationMessage(t('SSH {0}: sudo for files is already on.', profile.name))
        }
        return { ok: true }
    }
    return useSudo(ctx, profile, { password: args?.password, interactive })
}

async function stopSudoCommand (ctx: CommandContext, arg: unknown): Promise<void> {
    let id = hostOf(ctx, arg)?.id
    const on = ctx.fs.sudoHosts()
    if (!id || !on.includes(id)) {
        if (on.length <= 1) {
            id = on[0]
        } else {
            const pick = await vscode.window.showQuickPick(
                on.map(h => ({ label: ctx.store.findByRef(h)?.name ?? h, id: h })),
                { title: t('Stop using sudo for files on which host?') },
            )
            id = pick?.id
        }
    }
    if (id) {
        ctx.fs.disableSudo(id)
    }
}

/** Status bar item while sudo is on for some host; click to turn it off */
function sudoStatusItem (ctx: CommandContext): vscode.Disposable[] {
    const item = vscode.window.createStatusBarItem('dari.sudoFiles', vscode.StatusBarAlignment.Left, 49)
    item.name = t('SSH: sudo for files')
    item.command = 'dari.stopSudo'
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground')
    const update = (): void => {
        const names = ctx.fs.sudoHosts().map(h => ctx.store.findByRef(h)?.name ?? h)
        void vscode.commands.executeCommand('setContext', 'dari.sudoActive', names.length > 0)
        if (!names.length) {
            item.hide()
            return
        }
        item.text = `$(shield) sudo: ${names.length === 1 ? names[0] : String(names.length)}`
        item.tooltip = t('Files on {0} that need root are read and saved with sudo. Click to stop.', names.join(', '))
        item.show()
    }
    update()
    return [item, ctx.fs.onDidChangeSudo(update)]
}

/** Saving failed for lack of permission: offer sudo, then save again */
function offerSudoOnDeniedSave (ctx: CommandContext): vscode.Disposable {
    const offering = new Set<string>()
    return ctx.fs.onDidDenyWrite(uri => {
        const profile = hostFromUri(ctx, uri)
        if (!profile || offering.has(profile.id)) {
            return
        }
        offering.add(profile.id)
        const use = t('Save with sudo')
        void vscode.window.showWarningMessage(
            t('SSH {0}: no permission to save {1}. Save it with sudo?', profile.name, posixPath.basename(uri.path)),
            use,
        ).then(async pick => {
            offering.delete(profile.id)
            if (pick !== use) {
                return
            }
            const r = await useSudo(ctx, profile, { interactive: true })
            const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString())
            if (r.ok && doc?.isDirty) {
                await doc.save()
            }
        }, () => offering.delete(profile.id))
    })
}

export function registerSudoCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('useSudo', t('Use sudo for files'), arg => useSudoCommand(ctx, arg)),
        reg('stopSudo', t('Stop using sudo for files'), arg => stopSudoCommand(ctx, arg)),
        ...sudoStatusItem(ctx),
        offerSudoOnDeniedSave(ctx),
    ]
}
