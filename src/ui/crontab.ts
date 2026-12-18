/**
 * "Edit Crontab…": the crontab of the login account (or another account through sudo -n) in an
 * editor tab; saving installs it with the server's own `crontab -`. If it changed on the server
 * since it was opened, saving shows VS Code's usual "newer on disk" choice instead of overwriting.
 * Lines are checked before saving (BusyBox crontab installs anything), and every crontab — this
 * one, /etc/crontab or /etc/cron.d over SFTP, a local file — shows the next run times (CodeLens),
 * what each field means (hover) and its mistakes (Problems).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { escapeMarkdown, sha512Hex, shellQuote } from '../core/util'
import { HostProfile } from '../config/profile'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { sh } from '../sftp/shellFs'
import {
    CronError, CronLine, FIELDS, FieldSpec, formatOffset, formatServerTime, isSystemCrontab, nextRuns, parseCronLine, parseOffset, Schedule,
    serverWeekday, withFinalNewline,
} from '../terminal/cron'
import { CommandContext, hostArg, withConnection } from './common'
import type { Register } from './commands'

export const CRONTAB_SCHEME = 'dari-crontab'
const LANGUAGE = 'crontab'

/**
 * A user name safe to put in a crontab command (SEC-23). Looser than the account names Users and
 * Groups creates (validAccountName): any existing account, e.g. one starting with a digit or a dot.
 */
function isUserName (name: string): boolean {
    return /^[A-Za-z0-9._-]+$/.test(name)
}

/** UTC offset of each server in minutes (date +%z), learned when a crontab is read */
const offsets = new Map<string, number>()

function template (user: string, host: string): string {
    return [
        `# crontab of ${user} on ${host} - save (Ctrl+S) to install it on the server.`,
        '#',
        '# .---------------- minute (0-59)',
        '# |  .------------- hour (0-23)',
        '# |  |  .---------- day of month (1-31)',
        '# |  |  |  .------- month (1-12 or jan-dec)',
        '# |  |  |  |  .---- day of week (0-7 or sun-sat; 0 and 7 are Sunday)',
        '# |  |  |  |  |',
        '# *  *  *  *  *  command',
        '#',
        '# 0  3  *  *  *  /usr/local/bin/backup.sh >> /var/log/backup.log 2>&1',
        '',
    ].join('\n')
}

interface Target {
    profile: HostProfile
    /** Whose crontab */
    user: string
    /** crontab, or sudo -n crontab -u <user> for another account */
    command: string
}

function cronErrorText (e: CronError): string {
    const field = e.field ? fieldName(e.field) : ''
    switch (e.code) {
        case 'fields': return t('A cron line needs five time fields and a command (minute hour day month weekday command)')
        case 'range': return t('{0}: "{1}" is outside {2}-{3}', field, e.value ?? '', String(e.min), String(e.max))
        case 'step': return t('{0}: the step in "{1}" must be 1 or more', field, e.value ?? '')
        case 'shortcut': return t('Unknown shortcut "{0}" (use @reboot, @yearly, @monthly, @weekly, @daily or @hourly)', e.value ?? '')
        case 'nouser': return t('A system crontab line needs a user before the command')
        case 'nocommand': return t('No command after the schedule')
        default: return t('{0}: cannot read "{1}"', field, e.value ?? '')
    }
}

function fieldName (name: FieldSpec['name']): string {
    switch (name) {
        case 'minute': return t('Minute')
        case 'hour': return t('Hour')
        case 'dayOfMonth': return t('Day of month')
        case 'month': return t('Month')
        case 'dayOfWeek': return t('Day of week')
    }
}

function parseDocument (doc: vscode.TextDocument): { line: number, parsed: CronLine }[] {
    const system = isSystemCrontab(doc.uri.path)
    const out: { line: number, parsed: CronLine }[] = []
    for (let i = 0; i < doc.lineCount; i++) {
        out.push({ line: i, parsed: parseCronLine(doc.lineAt(i).text, system) })
    }
    return out
}

/** Problems of a crontab text, for the save check: "line 3: …" */
export function crontabProblems (text: string, system = false): string[] {
    return text.split(/\r?\n/).flatMap((l, i) => {
        const p = parseCronLine(l, system)
        return p.kind === 'invalid' ? [t('line {0}: {1}', String(i + 1), cronErrorText(p.error))] : []
    })
}

/** The offset of the server a document is on; this PC's for local files */
function offsetOf (uri: vscode.Uri): number {
    return offsets.get(uri.authority) ?? -new Date().getTimezoneOffset()
}

function weekdayName (day: number): string {
    // 2023-01-01 was a Sunday
    return new Date(Date.UTC(2023, 0, 1 + day)).toLocaleDateString(vscode.env.language, { weekday: 'short', timeZone: 'UTC' })
}

function runText (ms: number, offset: number): string {
    return `${weekdayName(serverWeekday(ms, offset))} ${formatServerTime(ms, offset)}`
}

function describeField (values: number[], spec: FieldSpec, raw: string): string {
    const all = spec.name === 'dayOfWeek' ? 7 : spec.max - spec.min + 1
    if (raw === '*' || values.length === all) {
        return t('every')
    }
    const shown = values.map(v => spec.name === 'dayOfWeek' ? weekdayName(v) : spec.name === 'month' ? new Date(Date.UTC(2023, v - 1, 1)).toLocaleDateString(vscode.env.language, { month: 'short', timeZone: 'UTC' }) : String(v))
    return shown.length > 12 ? `${shown.slice(0, 12).join(', ')}… (${values.length})` : shown.join(', ')
}

class CrontabFeatures implements vscode.CodeLensProvider, vscode.HoverProvider {
    provideCodeLenses (doc: vscode.TextDocument): vscode.CodeLens[] {
        const offset = offsetOf(doc.uri)
        const now = Date.now()
        return parseDocument(doc).flatMap(({ line, parsed }) => {
            const range = new vscode.Range(line, 0, line, 0)
            if (parsed.kind === 'reboot') {
                return [new vscode.CodeLens(range, { title: `$(debug-restart) ${t('runs when the server starts')}`, command: '' })]
            }
            if (parsed.kind !== 'job') {
                return []
            }
            const runs = nextRuns(parsed.schedule, now, 2, offset)
            const title = runs.length
                ? `$(clock) ${t('next: {0}', runs.map(r => runText(r, offset)).join(', '))} (${formatOffset(offset)})`
                : `$(warning) ${t('never runs (no such date)')}`
            return [new vscode.CodeLens(range, { title, command: '' })]
        })
    }

    provideHover (doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
        const parsed = parseCronLine(doc.lineAt(pos.line).text, isSystemCrontab(doc.uri.path))
        if (parsed.kind !== 'job') {
            return undefined
        }
        const offset = offsetOf(doc.uri)
        const s: Schedule = parsed.schedule
        const md = new vscode.MarkdownString()
        md.appendMarkdown(`| | | |\n|---|---|---|\n`)
        FIELDS.forEach((spec, i) => {
            md.appendMarkdown(`| ${fieldName(spec.name)} | \`${s.raw[i].replace(/[|`]/g, ' ')}\` | ${describeField(s.sets[i], spec, s.raw[i])} |\n`)
        })
        if (s.domRestricted && s.dowRestricted) {
            md.appendMarkdown(`\n${t('Day of month and day of week are both set: it runs on either.')}\n`)
        }
        const runs = nextRuns(s, Date.now(), 5, offset)
        md.appendMarkdown(`\n**${t('Next runs ({0}, server time)', formatOffset(offset))}**\n\n`)
        md.appendMarkdown(runs.length ? runs.map(r => `- ${runText(r, offset)}`).join('\n') : t('never runs (no such date)'))
        if (parsed.user) {
            md.appendMarkdown(`\n\n${t('Runs as {0}', escapeMarkdown(parsed.user))}`)
        }
        return new vscode.Hover(md, doc.lineAt(pos.line).range)
    }
}

/** dari-crontab://<host id>/<user>@<host name>/crontab?user=<user> */
export function crontabUri (profile: HostProfile, user: string): vscode.Uri {
    const label = `${user}@${profile.name}`.replace(/[/\\]/g, '_')
    return vscode.Uri.from({ scheme: CRONTAB_SCHEME, authority: profile.id, path: `/${label}/crontab`, query: `user=${encodeURIComponent(user)}` })
}

class CrontabFileSystem implements vscode.FileSystemProvider {
    private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
    readonly onDidChangeFile = this.changes.event
    /** What was last read or written, to notice changes made on the server meanwhile */
    private readonly known = new Map<string, { hash: string, mtime: number }>()

    constructor (private readonly ctx: CommandContext) { }

    private target (uri: vscode.Uri): Target {
        const profile = this.ctx.store.get(uri.authority)
        if (!profile) {
            throw vscode.FileSystemError.Unavailable(t('Unknown host: {0}', uri.authority))
        }
        const user = new URLSearchParams(uri.query).get('user') || profile.user || ''
        // SEC-23: every path checks the user (the query of a dari-crontab: URI can be anything)
        if (user && !isUserName(user)) {
            throw vscode.FileSystemError.Unavailable(t('Not a user name: {0}', user))
        }
        const own = !user || user === profile.user
        return { profile, user, command: own ? 'crontab' : profile.user === 'root' ? `crontab -u ${shellQuote(user)}` : `sudo -n crontab -u ${shellQuote(user)}` }
    }

    private explain (target: Target, text: string): string {
        if (/must be suid/i.test(text)) {
            return t('{0}: the crontab command of this server only works for root (BusyBox without setuid). Log in as root, or edit /etc/crontabs/{1} as root.', target.profile.name, target.user)
        }
        if (/a password is required/i.test(text)) {
            return t('{0}: sudo needs a password to edit the crontab of {1}', target.profile.name, target.user)
        }
        if (/not found/i.test(text) && !/no crontab/i.test(text)) {
            return t('{0}: no crontab command on this server', target.profile.name)
        }
        return `${target.profile.name}: ${text.trim()}`
    }

    /** The installed crontab ('' when there is none) */
    private async fetch (uri: vscode.Uri): Promise<string> {
        const target = this.target(uri)
        if (!isUserName(target.user)) {
            throw vscode.FileSystemError.Unavailable(t('Not a user name: {0}', target.user))
        }
        const script = `echo "@@tz $(date +%z)"; ${target.command} -l 2>&1; echo "@@rc $?"`
        const r = await withConnection(this.ctx, target.profile, conn => conn.exec(sh(script), { maxBytes: 4 * 1024 * 1024 }))
        const lines = r.stdout.toString('utf8').split('\n')
        const offset = parseOffset((lines.shift() ?? '').replace('@@tz ', ''))
        if (offset !== undefined) {
            offsets.set(uri.authority, offset)
        }
        while (lines.length && lines[lines.length - 1] === '') {
            lines.pop()
        }
        const rc = Number((lines.pop() ?? '').replace('@@rc ', ''))
        const body = lines.length ? `${lines.join('\n')}\n` : ''
        if (rc === 0) {
            return body
        }
        if (/no crontab for/i.test(body)) {
            return ''
        }
        throw vscode.FileSystemError.Unavailable(this.explain(target, body || r.stderr.toString()))
    }

    /** Same text as last time: same mtime; different (or first time): a newer one */
    private remember (uri: vscode.Uri, text: string): { hash: string, mtime: number } {
        const key = uri.toString()
        const hash = sha512Hex(text)
        const old = this.known.get(key)
        const entry = old?.hash === hash ? old : { hash, mtime: Math.max(Date.now(), (old?.mtime ?? 0) + 1) }
        this.known.set(key, entry)
        return entry
    }

    async stat (uri: vscode.Uri): Promise<vscode.FileStat> {
        const text = await this.fetch(uri)
        // Changed on the server since we last saw it: a newer mtime makes VS Code ask before saving
        const { mtime } = this.remember(uri, text)
        return { type: vscode.FileType.File, ctime: 0, mtime, size: Buffer.byteLength(text) }
    }

    async readFile (uri: vscode.Uri): Promise<Uint8Array> {
        const text = await this.fetch(uri)
        this.remember(uri, text)
        const target = this.target(uri)
        return Buffer.from(text || template(target.user, target.profile.name))
    }

    async writeFile (uri: vscode.Uri, content: Uint8Array): Promise<void> {
        const target = this.target(uri)
        const text = withFinalNewline(Buffer.from(content).toString('utf8'))
        const problems = crontabProblems(text)
        if (problems.length) {
            throw vscode.FileSystemError.NoPermissions(t('Not installed — fix these first: {0}', problems.slice(0, 3).join('; ')))
        }
        const r = await withConnection(this.ctx, target.profile, conn => conn.exec(sh(`${target.command} -`), { stdin: Buffer.from(text) }))
        if (r.code !== 0) {
            throw vscode.FileSystemError.NoPermissions(this.explain(target, r.stderr.trim() || r.stdout.toString().trim() || t('exit code {0}', String(r.code))))
        }
        this.remember(uri, text)
        this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }])
        void vscode.window.setStatusBarMessage(`$(check) ${t('Crontab of {0} installed on {1}', target.user, target.profile.name)}`, 5000)
    }

    watch (): vscode.Disposable {
        return new vscode.Disposable(() => undefined)
    }

    readDirectory (): never {
        throw vscode.FileSystemError.NoPermissions()
    }

    createDirectory (): never {
        throw vscode.FileSystemError.NoPermissions()
    }

    delete (): never {
        throw vscode.FileSystemError.NoPermissions()
    }

    rename (): never {
        throw vscode.FileSystemError.NoPermissions()
    }
}

function updateDiagnostics (collection: vscode.DiagnosticCollection, doc: vscode.TextDocument): void {
    if (doc.languageId !== LANGUAGE) {
        return
    }
    const list: vscode.Diagnostic[] = []
    for (const { line, parsed } of parseDocument(doc)) {
        if (parsed.kind === 'invalid') {
            const d = new vscode.Diagnostic(new vscode.Range(line, parsed.error.start, line, parsed.error.end), cronErrorText(parsed.error), vscode.DiagnosticSeverity.Error)
            d.source = 'cron'
            list.push(d)
        }
    }
    collection.set(doc.uri, list)
}

/** Whose crontab to edit: the login account, root or another account (typed in); undefined when cancelled */
async function pickCrontabUser (profile: HostProfile): Promise<string | undefined> {
    const login = profile.user || ''
    const picks = [
        { label: `$(account) ${login || t('login account')}`, description: t('your crontab'), user: login },
        ...login !== 'root' ? [{ label: '$(shield) root', description: t('through sudo -n (passwordless sudo needed)'), user: 'root' }] : [],
        { label: `$(person) ${t('Another account…')}`, description: login === 'root' ? '' : t('through sudo -n'), user: '' },
    ]
    const pick = await vscode.window.showQuickPick(picks, { title: t('{0}: whose crontab?', profile.name) })
    if (!pick) {
        return undefined
    }
    return pick.user || await vscode.window.showInputBox({
        title: t('{0}: whose crontab?', profile.name),
        prompt: t('User name on the server'),
        validateInput: v => (isUserName(v) ? undefined : t('Letters, digits, dot, dash and underscore only')),
    })
}

async function editCrontab (ctx: CommandContext, arg: unknown): Promise<void> {
    const profile = await hostArg(ctx, arg, t('SSH: Edit crontab'), false)
    if (!profile) {
        return
    }
    const given = (arg as { user?: unknown } | undefined)?.user
    const user = typeof given === 'string' && given ? given : await pickCrontabUser(profile)
    if (!user) {
        return
    }
    const doc = await vscode.workspace.openTextDocument(crontabUri(profile, user))
    await vscode.window.showTextDocument(doc.languageId === LANGUAGE ? doc : await vscode.languages.setTextDocumentLanguage(doc, LANGUAGE))
}

export function registerCrontab (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    const features = new CrontabFeatures()
    const diagnostics = vscode.languages.createDiagnosticCollection('cron')
    const lensChanged = new vscode.EventEmitter<void>()
    const selector: vscode.DocumentSelector = { language: LANGUAGE }
    const asking = new Set<string>()
    /** A crontab over SFTP: run times in the server's time, so ask it for its UTC offset once */
    const learnOffset = (doc: vscode.TextDocument): void => {
        const host = doc.uri.authority
        const profile = doc.uri.scheme === SFTP_SCHEME && doc.languageId === LANGUAGE ? ctx.store.get(host) : undefined
        if (!profile || offsets.has(host) || asking.has(host)) {
            return
        }
        asking.add(host)
        withConnection(ctx, profile, conn => conn.exec('date +%z'))
            .then(r => {
                const offset = parseOffset(r.stdout.toString())
                if (offset !== undefined) {
                    offsets.set(host, offset)
                    lensChanged.fire()
                }
            })
            .catch(() => undefined)
            .finally(() => asking.delete(host))
    }
    const opened = (doc: vscode.TextDocument): void => {
        updateDiagnostics(diagnostics, doc)
        learnOffset(doc)
    }
    for (const doc of vscode.workspace.textDocuments) {
        opened(doc)
    }
    return [
        vscode.workspace.registerFileSystemProvider(CRONTAB_SCHEME, new CrontabFileSystem(ctx), { isCaseSensitive: true }),
        vscode.languages.registerCodeLensProvider(selector, { provideCodeLenses: doc => features.provideCodeLenses(doc), onDidChangeCodeLenses: lensChanged.event }),
        vscode.languages.registerHoverProvider(selector, features),
        diagnostics,
        lensChanged,
        vscode.workspace.onDidOpenTextDocument(opened),
        vscode.workspace.onDidChangeTextDocument(e => updateDiagnostics(diagnostics, e.document)),
        vscode.workspace.onDidCloseTextDocument(doc => diagnostics.delete(doc.uri)),
        // next run times move on
        (() => {
            const timer = setInterval(() => lensChanged.fire(), 60000)
            return new vscode.Disposable(() => clearInterval(timer))
        })(),
        reg('editCrontab', t('Edit crontab'), arg => editCrontab(ctx, arg)),
    ]
}

