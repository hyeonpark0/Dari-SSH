/**
 * "Web Server (nginx / Apache)…": the web servers of a host with their version, state and config
 * test, and their sites (nginx server blocks, Apache VirtualHosts, Debian's enabled and disabled
 * sites) with listen / names / root / proxy / certificate and file:line. Per server or site: open
 * the config file (sftp://, editable), test the config, reload (always after a passing test),
 * enable / disable a Debian site (then a test, and the offer to reload), follow the access / error
 * logs. Uses the server's own tools; root actions go through `sudo -n`, or a terminal where sudo
 * can ask for the password.
 *
 * From keybindings, other extensions or tests, `{ host | profileId, action, server?, site?, log?, reload? }`:
 * - `report`: the parsed report, nothing shown;
 * - `test` / `reload`: a `WebActionResult` (the test output is also shown in a tab);
 * - `enable` / `disable` (with `site`): the change and a test, a reload only with `reload: true`;
 * - `open` (with `site`, or `file` and `line`): opens the file, returns its URI;
 * - `logs` (with `log`, or `site` for its first log): follows it in a terminal, returns `{ path, how }`.
 * `server` is "nginx" or "apache" (needed when a host has both and no `site` tells which).
 * Direct calls ask no confirmation: the caller chose the action.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { runsUnattended } from '../core/unattended'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import { sftpUri } from '../sftp/sftpFileSystem'
import { classifySudoError } from '../ssh/systemd'
import {
    ActionStep, actionScript, DebianSite, followLogScript, LogAccess, logAccessScript, parseActionOutput, parseLogAccess, parseWebServers, reloadStep,
    siteLabel, siteStep, StepResult, terminalCommand, testStep, WEB_SCRIPT, WebServer, WebServerReport, WebSite,
} from '../ssh/webServer'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { openStreamTerminal } from './followFile'
import { showOutput } from './outputDocument'
import { runInTerminal } from './services'

export interface WebActionResult {
    ok: boolean
    /**
     * password: sudo wants one (a terminal was offered); denied: this account may not use sudo for it;
     * test: the config test failed (nothing was reloaded); failed: another step failed
     */
    problem?: 'password' | 'denied' | 'test' | 'failed'
    message?: string
    steps: StepResult[]
    reloaded: boolean
}

function serverName (s: WebServer): string {
    return s.kind === 'nginx' ? 'nginx' : 'Apache'
}

async function readReport (ctx: CommandContext, profile: HostProfile): Promise<WebServerReport> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 16 * 1024 * 1024, stdin: Buffer.from(WEB_SCRIPT) })
        try {
            return parseWebServers(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the web servers: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

/** Runs root steps (stopping at the first failure) and says what went wrong */
async function runSteps (ctx: CommandContext, profile: HostProfile, uid: number, steps: ActionStep[], progress: string, interactive: boolean): Promise<WebActionResult> {
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: progress }, () =>
        withConnection(ctx, profile, conn => conn.exec('sh -s', { maxBytes: 4 * 1024 * 1024, stdin: Buffer.from(actionScript(steps)) })))
    let results: StepResult[]
    try {
        results = parseActionOutput(r.stdout.toString('utf8'))
    } catch {
        throw new Error(t('{0}: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
    }
    const reloaded = results.some(x => x.name === 'reload' && x.code === 0)
    const last = results[results.length - 1]
    if (results.length === steps.length && last.code === 0) {
        return { ok: true, steps: results, reloaded }
    }
    if (!last) {
        return { ok: false, problem: 'failed', message: r.stderr.trim() || t('exit code {0}', String(r.code)), steps: results, reloaded }
    }
    const sudo = uid !== 0 ? classifySudoError(last.code, last.output) : 'other'
    if (sudo === 'password') {
        if (interactive) {
            const inTerminal = t('Run in Terminal')
            const command = terminalCommand(steps)
            void vscode.window.showWarningMessage(t('{0}: sudo needs a password for "{1}". Run it in a terminal, where sudo can ask?', profile.name, command), inTerminal).then(pick => {
                if (pick === inTerminal) {
                    runInTerminal(ctx, profile, command)
                }
            })
        }
        return { ok: false, problem: 'password', message: last.output, steps: results, reloaded }
    }
    if (sudo === 'denied' || sudo === 'missing') {
        return { ok: false, problem: 'denied', message: last.output, steps: results, reloaded }
    }
    return { ok: false, problem: last.name === 'test' ? 'test' : 'failed', message: last.output, steps: results, reloaded }
}

function testOutput (result: WebActionResult): string {
    return result.steps.filter(s => s.name === 'test').map(s => s.output).join('\n')
}

async function showTest (profile: HostProfile, s: WebServer, result: WebActionResult): Promise<void> {
    const text = testOutput(result)
    if (text) {
        await showOutput(t('{0} config test ({1})', serverName(s), profile.name), `${text}\n`, 'log')
    }
}

function deniedMessage (profile: HostProfile, s: WebServer): string {
    return t('{0}: this needs root, and this account may not use sudo for {1}', profile.name, serverName(s))
}

async function testConfig (ctx: CommandContext, profile: HostProfile, uid: number, s: WebServer, interactive: boolean): Promise<WebActionResult> {
    const result = await runSteps(ctx, profile, uid, [testStep(s)], t('Testing the {0} config…', serverName(s)), interactive)
    if (result.problem === 'password') {
        return result
    }
    if (result.problem === 'denied') {
        if (interactive) {
            void vscode.window.showErrorMessage(deniedMessage(profile, s))
        }
        return result
    }
    await showTest(profile, s, result)
    if (interactive) {
        if (result.ok) {
            void vscode.window.setStatusBarMessage(`$(check) ${t('{0}: the {1} config test passed', profile.name, serverName(s))}`, 5000)
        } else {
            void vscode.window.showErrorMessage(t('{0}: the {1} config test failed', profile.name, serverName(s)))
        }
    }
    return result
}

/** The config test, then the reload only when it passed */
async function reload (ctx: CommandContext, profile: HostProfile, uid: number, s: WebServer, interactive: boolean): Promise<WebActionResult> {
    const result = await runSteps(ctx, profile, uid, [testStep(s), reloadStep(s)], t('Testing and reloading {0}…', serverName(s)), interactive)
    if (result.ok) {
        void vscode.window.setStatusBarMessage(`$(check) ${t('{0}: {1} reloaded', profile.name, serverName(s))}`, 5000)
        return result
    }
    if (result.problem === 'test') {
        await showTest(profile, s, result)
        if (interactive) {
            void vscode.window.showErrorMessage(t('{0}: the {1} config test failed, so it was not reloaded', profile.name, serverName(s)))
        }
    } else if (interactive && result.problem === 'denied') {
        void vscode.window.showErrorMessage(deniedMessage(profile, s))
    } else if (interactive && result.problem === 'failed') {
        void vscode.window.showErrorMessage(t('{0}: reloading {1} failed: {2}', profile.name, serverName(s), result.message || t('no error message')))
    }
    return result
}

/** The same site, as it is after enabling (the link is there) or disabling (it is not) */
function afterChange (s: WebServer, site: DebianSite, enabled: boolean): DebianSite {
    return enabled
        ? { ...site, enabled: true, link: site.link ?? `${s.configRoot}/sites-enabled/${site.name}`, linkKind: 'symlink' }
        : { ...site, enabled: false, link: undefined, linkKind: undefined }
}

async function confirmSite (profile: HostProfile, s: WebServer, site: DebianSite, enable: boolean): Promise<boolean> {
    const yes = enable ? t('Enable') : t('Disable')
    const question = enable
        ? t('Enable the {0} site {1} on {2}?', serverName(s), site.name, profile.name)
        : t('Disable the {0} site {1} on {2}?', serverName(s), site.name, profile.name)
    return await vscode.window.showWarningMessage(question, {
        modal: true, detail: t('The config is tested right after; {0} is reloaded only if you choose to and the test passes.', serverName(s)),
    }, yes) === yes
}

/** Enables or disables a Debian site, tests the config, then (interactive) offers the reload or the undo */
async function changeSite (ctx: CommandContext, profile: HostProfile, uid: number, s: WebServer, site: DebianSite, enable: boolean, opts: { interactive: boolean, reload?: boolean }): Promise<WebActionResult> {
    const step = siteStep(s, site, enable)
    const progress = enable ? t('Enabling {0}…', site.name) : t('Disabling {0}…', site.name)
    const result = await runSteps(ctx, profile, uid, [step, testStep(s)], progress, opts.interactive)
    if (result.ok) {
        if (opts.reload) {
            const r = await reload(ctx, profile, uid, s, opts.interactive)
            return { ...r, steps: [...result.steps, ...r.steps] }
        }
        if (opts.interactive) {
            const now = t('Reload')
            const pick = await vscode.window.showInformationMessage(enable
                ? t('{0}: {1} enabled and the config test passed. Reload {2} now?', profile.name, site.name, serverName(s))
                : t('{0}: {1} disabled and the config test passed. Reload {2} now?', profile.name, site.name, serverName(s)), now)
            if (pick === now) {
                const r = await reload(ctx, profile, uid, s, true)
                return { ...r, steps: [...result.steps, ...r.steps] }
            }
        }
        return result
    }
    if (result.problem === 'test') {
        await showTest(profile, s, result)
        if (opts.interactive) {
            const undo = t('Undo')
            const pick = await vscode.window.showErrorMessage(enable
                ? t('{0}: with {1} enabled the {2} config test fails; nothing was reloaded.', profile.name, site.name, serverName(s))
                : t('{0}: with {1} disabled the {2} config test fails; nothing was reloaded.', profile.name, site.name, serverName(s)), undo)
            if (pick === undo) {
                await changeSite(ctx, profile, uid, s, afterChange(s, site, enable), !enable, { interactive: true })
            }
        }
    } else if (opts.interactive && result.problem === 'denied') {
        void vscode.window.showErrorMessage(deniedMessage(profile, s))
    } else if (opts.interactive && result.problem === 'failed') {
        void vscode.window.showErrorMessage(t('{0}: {1}', site.name, result.message || t('no error message')))
    }
    return result
}

async function openConfig (profile: HostProfile, file: string, line: number): Promise<vscode.Uri> {
    const uri = sftpUri(profile.id, file)
    const pos = new vscode.Position(Math.max(0, line - 1), 0)
    await vscode.window.showTextDocument(uri, { selection: new vscode.Range(pos, pos), preview: false })
    return uri
}

/** Follows a log in a terminal: as the account, through sudo -n, or offers a terminal where sudo can ask */
async function followLog (ctx: CommandContext, profile: HostProfile, path: string, interactive: boolean): Promise<LogAccess> {
    const r = await withConnection(ctx, profile, conn => conn.exec('sh -s', { stdin: Buffer.from(logAccessScript(path)) }))
    const access = parseLogAccess(r.stdout.toString('utf8'))
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (access.how === 'read' || access.how === 'sudo') {
        openStreamTerminal(ctx, profile, {
            script: followLogScript(path, access.how === 'sudo'),
            label: path,
            name: t('tail {0} ({1})', name, profile.name),
        })
    } else if (access.how === 'missing') {
        if (interactive) {
            void vscode.window.showWarningMessage(t('{0}: {1} does not exist (yet): the server writes it on the first request or error', profile.name, path))
        }
    } else if (interactive) {
        if (/password is required|terminal is required/.test(access.message ?? '')) {
            const inTerminal = t('Run in Terminal')
            const command = terminalCommand([{ name: 'tail', argv: ['tail', '-n', '200', '-F', '--', path] }])
            const pick = await vscode.window.showWarningMessage(t('{0}: sudo needs a password for "{1}". Run it in a terminal, where sudo can ask?', profile.name, command), inTerminal)
            if (pick === inTerminal) {
                runInTerminal(ctx, profile, command)
            }
        } else {
            void vscode.window.showErrorMessage(t('{0}: cannot read {1}{2}', profile.name, path, access.message ? ` (${access.message})` : ''))
        }
    }
    return access
}

async function pickLog (ctx: CommandContext, profile: HostProfile, logs: string[]): Promise<void> {
    if (!logs.length) {
        throw new Error(t('{0}: no log files in the config', profile.name))
    }
    const path = logs.length === 1 ? logs[0] : (await vscode.window.showQuickPick(logs.map(l => ({
        label: `$(output) ${plainLabel(l.slice(l.lastIndexOf('/') + 1))}`, description: l, path: l,
    })), { title: t('Follow a log ({0})', profile.name), placeHolder: t('Pick a log file') }))?.path
    if (path) {
        await followLog(ctx, profile, path, true)
    }
}

// ---------------------------------------------------------------------------------------------
// Lists

function stateText (s: WebServer): string {
    const state = s.unit ? [s.state, s.enabled].filter(Boolean).join(', ') : s.running ? t('running') : t('not running')
    return state
}

function testText (s: WebServer): string {
    switch (s.test) {
        case 'ok': return s.viaSudo ? t('config test passed (sudo)') : t('config test passed')
        case 'failed': return t('config test FAILED')
        default: return t('config test needs root ({0})', s.sudoError || t('no sudo'))
    }
}

function serverIcon (s: WebServer): string {
    if (s.test === 'failed') {
        return 'error'
    }
    return s.running ? 'server-process' : 'circle-outline'
}

function siteDetail (site: WebSite, s: WebServer): string {
    const names = site.names.filter(n => n !== siteLabel(site))
    const parts = [
        names.length ? names.join(' ') : '',
        site.root ? t('root {0}', site.root) : '',
        ...site.proxyPass.map(p => `→ ${p}`),
        site.sslCertificate ? t('cert {0}', site.sslCertificate) : '',
        `${site.file.startsWith(`${s.configRoot}/`) ? site.file.slice(s.configRoot.length + 1) : site.file}:${site.line}`,
    ]
    return parts.filter(Boolean).join(' · ')
}

function siteDescription (site: WebSite): string {
    const parts = [site.listen.join(', ')]
    if (site.main) {
        parts.push(t('main server'))
    }
    if (!site.loaded) {
        parts.push(site.site ? t('disabled') : t('not loaded'))
    }
    if (site.context === 'stream') {
        parts.push('stream')
    }
    return parts.filter(Boolean).join(' · ')
}

type ServerAction = 'test' | 'reload' | 'logs' | 'main' | 'enableSite' | 'disableSite'
type SiteAction = 'open' | 'accessLog' | 'errorLog' | 'enable' | 'disable' | 'test' | 'reload' | 'copy'

function debianSite (s: WebServer, site: WebSite): DebianSite | undefined {
    return site.site ? s.available.find(a => a.name === site.site) : undefined
}

function canDisable (s: WebServer, a: DebianSite): boolean {
    return a.enabled && (a.linkKind === 'symlink' || (s.kind === 'apache' && s.siteTools))
}

function canChangeSites (s: WebServer): boolean {
    return s.layout === 'debian' && s.available.length > 0 && (s.kind === 'nginx' || s.siteTools)
}

async function pickSite (s: WebServer, enable: boolean, profile: HostProfile): Promise<DebianSite | undefined> {
    const list = s.available.filter(a => enable ? !a.enabled : canDisable(s, a))
    if (!list.length) {
        void vscode.window.showInformationMessage(enable ? t('{0}: every {1} site is enabled', profile.name, serverName(s)) : t('{0}: no {1} site to disable', profile.name, serverName(s)))
        return undefined
    }
    return (await vscode.window.showQuickPick(list.map(a => ({ label: a.name, description: a.path, site: a })), {
        title: enable ? t('Enable a {0} site ({1})', serverName(s), profile.name) : t('Disable a {0} site ({1})', serverName(s), profile.name),
    }))?.site
}

async function serverActions (ctx: CommandContext, profile: HostProfile, uid: number, s: WebServer): Promise<void> {
    const items: (vscode.QuickPickItem & { action: ServerAction })[] = [
        { label: `$(beaker) ${t('Test the config')}`, description: `${testStep(s).argv.join(' ')}`, action: 'test' },
        { label: `$(refresh) ${t('Reload (after a passing test)')}`, description: reloadStep(s).argv.join(' '), action: 'reload' },
        { label: `$(output) ${t('Follow a log…')}`, description: s.logs.length ? String(s.logs.length) : '', action: 'logs' },
        { label: `$(go-to-file) ${t('Open the main config')}`, description: s.mainConfig, action: 'main' },
    ]
    if (canChangeSites(s)) {
        items.push({ label: `$(pass) ${t('Enable a site…')}`, action: 'enableSite' }, { label: `$(circle-slash) ${t('Disable a site…')}`, action: 'disableSite' })
    }
    const pick = await vscode.window.showQuickPick(items, {
        title: `${s.version ?? serverName(s)} · ${profile.name}`,
        placeHolder: [stateText(s), testText(s)].join(' · '),
    })
    switch (pick?.action) {
        case 'test': await testConfig(ctx, profile, uid, s, true); break
        case 'reload': await reload(ctx, profile, uid, s, true); break
        case 'logs': await pickLog(ctx, profile, s.logs); break
        case 'main': await openConfig(profile, s.mainConfig, 1); break
        case 'enableSite':
        case 'disableSite': {
            const enable = pick.action === 'enableSite'
            const site = await pickSite(s, enable, profile)
            if (site && await confirmSite(profile, s, site, enable)) {
                await changeSite(ctx, profile, uid, s, site, enable, { interactive: true })
            }
        }
    }
}

async function siteActions (ctx: CommandContext, profile: HostProfile, uid: number, s: WebServer, site: WebSite): Promise<void> {
    const deb = debianSite(s, site)
    const items: (vscode.QuickPickItem & { action: SiteAction })[] = [
        { label: `$(go-to-file) ${t('Open the config file')}`, description: `${site.file}:${site.line}`, action: 'open' },
    ]
    if (site.accessLogs.length) {
        items.push({ label: `$(output) ${t('Follow the access log')}`, description: site.accessLogs[0], action: 'accessLog' })
    }
    if (site.errorLogs.length) {
        items.push({ label: `$(warning) ${t('Follow the error log')}`, description: site.errorLogs[0], action: 'errorLog' })
    }
    if (deb && canChangeSites(s)) {
        if (!deb.enabled) {
            items.push({ label: `$(pass) ${t('Enable the site')}`, description: deb.name, action: 'enable' })
        } else if (canDisable(s, deb)) {
            items.push({ label: `$(circle-slash) ${t('Disable the site')}`, description: deb.name, action: 'disable' })
        }
    }
    items.push(
        { label: `$(beaker) ${t('Test the config')}`, action: 'test' },
        { label: `$(refresh) ${t('Reload (after a passing test)')}`, action: 'reload' },
        { label: `$(copy) ${t('Copy the server name')}`, action: 'copy' },
    )
    const pick = await vscode.window.showQuickPick(items, { title: `${siteLabel(site)} · ${serverName(s)} · ${profile.name}`, placeHolder: siteDetail(site, s) })
    switch (pick?.action) {
        case 'open': await openConfig(profile, site.file, site.line); break
        case 'accessLog': await pickLog(ctx, profile, site.accessLogs); break
        case 'errorLog': await pickLog(ctx, profile, site.errorLogs); break
        case 'enable':
        case 'disable':
            if (deb && await confirmSite(profile, s, deb, pick.action === 'enable')) {
                await changeSite(ctx, profile, uid, s, deb, pick.action === 'enable', { interactive: true })
            }
            break
        case 'test': await testConfig(ctx, profile, uid, s, true); break
        case 'reload': await reload(ctx, profile, uid, s, true); break
        case 'copy':
            await vscode.env.clipboard.writeText(siteLabel(site))
            void vscode.window.setStatusBarMessage(t('Copied {0}', siteLabel(site)), 3000)
    }
}

type ListItem = vscode.QuickPickItem & { server?: WebServer, site?: WebSite }

async function showWebServers (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<ListItem>()
    qp.title = t('Web servers: {0}', profile.name)
    qp.placeholder = t('Reading the web server configs…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    qp.buttons = [refresh]
    const open: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open the config file') }
    const log: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: t('Follow the access log') }
    const test: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('beaker'), tooltip: t('Test the config') }
    let loaded: WebServerReport | undefined
    const render = (): void => {
        if (!loaded) {
            return
        }
        const items: ListItem[] = []
        for (const s of loaded.servers) {
            items.push({ label: serverName(s), kind: vscode.QuickPickItemKind.Separator })
            items.push({
                label: `$(${serverIcon(s)}) ${s.version ?? serverName(s)}`,
                description: [stateText(s), testText(s)].join(' · '),
                detail: [s.mainConfig, s.source === 'files' ? t('sites read from the config files') : ''].filter(Boolean).join(' · '),
                buttons: [test],
                server: s,
            })
            for (const site of s.sites) {
                items.push({
                    label: `$(${site.loaded ? 'globe' : 'circle-slash'}) ${plainLabel(siteLabel(site))}`,
                    description: siteDescription(site),
                    detail: siteDetail(site, s),
                    buttons: site.accessLogs.length ? [open, log] : [open],
                    server: s,
                    site,
                })
            }
        }
        qp.items = items
        qp.placeholder = loaded.servers.length
            ? t('Pick a server or a site ({0} sites)', String(loaded.servers.reduce((n, s) => n + s.sites.length, 0)))
            : t('No nginx or Apache on {0}', profile.name)
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            loaded = await readReport(ctx, profile)
            render()
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const run = (job: (uid: number) => Promise<unknown>): void => {
        qp.hide()
        job(loaded?.uid ?? -1).catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    qp.onDidTriggerButton(b => {
        if (b === refresh) {
            void load()
        }
    })
    qp.onDidTriggerItemButton(e => {
        const { server: s, site } = e.item
        if (!s) {
            return
        }
        if (e.button === test) {
            run(uid => testConfig(ctx, profile, uid, s, true))
        } else if (e.button === open && site) {
            run(() => openConfig(profile, site.file, site.line))
        } else if (e.button === log && site) {
            run(() => pickLog(ctx, profile, site.accessLogs))
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick?.server) {
            const s = pick.server
            const site = pick.site
            run(uid => site ? siteActions(ctx, profile, uid, s, site) : serverActions(ctx, profile, uid, s))
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

// ---------------------------------------------------------------------------------------------
// Direct calls

interface DirectArgs {
    action?: unknown
    server?: unknown
    site?: unknown
    log?: unknown
    file?: unknown
    line?: unknown
    reload?: unknown
}

function findSite (report: WebServerReport, ref: string, kind: string | undefined): { s: WebServer, site?: WebSite, deb?: DebianSite } | undefined {
    for (const s of report.servers.filter(x => !kind || x.kind === kind)) {
        const deb = s.available.find(a => a.name === ref || a.name === `${ref}.conf`)
        const site = (deb ? s.sites.find(x => x.site === deb.name) : undefined) ?? s.sites.find(x => x.names.includes(ref) || `${x.file}:${x.line}` === ref || x.file === ref)
        if (deb || site) {
            return { s, site, deb: deb ?? (site ? debianSite(s, site) : undefined) }
        }
    }
    return undefined
}

async function direct (ctx: CommandContext, profile: HostProfile, args: DirectArgs): Promise<unknown> {
    const report = await readReport(ctx, profile)
    const kind = args.server === 'apache2' || args.server === 'httpd' ? 'apache' : typeof args.server === 'string' ? args.server : undefined
    const ref = typeof args.site === 'string' ? args.site : undefined
    const found = ref ? findSite(report, ref, kind) : undefined
    if (ref && !found) {
        throw new Error(t('{0}: no web site {1}', profile.name, ref))
    }
    const candidates = report.servers.filter(s => !kind || s.kind === kind)
    if (!found && candidates.length !== 1) {
        throw new Error(candidates.length
            ? t('{0}: both nginx and Apache are here; say which with "server": "nginx" or "apache"', profile.name)
            : t('No nginx or Apache on {0}', profile.name))
    }
    const s = found?.s ?? candidates[0]
    // SEC-26: reload / enable / disable straight away only in test mode; otherwise the menu below
    switch (runsUnattended(ctx.testMode, args.action, ['test', 'open', 'logs']) ? args.action : undefined) {
        case 'test': return testConfig(ctx, profile, report.uid, s, false)
        case 'reload': return reload(ctx, profile, report.uid, s, false)
        case 'enable':
        case 'disable': {
            if (!found?.deb) {
                throw new Error(t('{0}: {1} is not a site of sites-available', profile.name, ref ?? '?'))
            }
            return changeSite(ctx, profile, report.uid, s, found.deb, args.action === 'enable', { interactive: false, reload: args.reload === true })
        }
        case 'open': {
            const file = typeof args.file === 'string' ? args.file : found?.site?.file ?? found?.deb?.path ?? s.mainConfig
            const line = typeof args.line === 'number' ? args.line : found?.site && file === found.site.file ? found.site.line : 1
            return (await openConfig(profile, file, line)).toString()
        }
        case 'logs': {
            const path = typeof args.log === 'string' ? args.log : found?.site?.accessLogs[0] ?? s.logs[0]
            if (!path) {
                throw new Error(t('{0}: no log files in the config', profile.name))
            }
            const access = await followLog(ctx, profile, path, false)
            return { path, ...access }
        }
        default:
            if (found?.site) {
                await siteActions(ctx, profile, report.uid, s, found.site)
            } else {
                await serverActions(ctx, profile, report.uid, s)
            }
            return undefined
    }
}

export function registerWebServerCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('webServer', t('Web Server'), async (arg?: unknown) => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Web Server (nginx / Apache)'))
            if (!profile) {
                return undefined
            }
            const args = (arg && typeof arg === 'object' ? arg : {}) as DirectArgs
            if (args.action === 'report') {
                return readReport(ctx, profile)
            }
            if (args.action !== undefined || args.site !== undefined) {
                return direct(ctx, profile, args)
            }
            await showWebServers(ctx, profile)
            return undefined
        }),
    ]
}
