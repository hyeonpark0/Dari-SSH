/**
 * "Firewall…": which firewall a server uses (ufw, firewalld, nftables, iptables) and whether it is
 * active, the default policies, the rules, and a best-effort cross-check with the listening ports
 * (listening but blocked, open with nothing listening). Read-only: reading needs root, so other
 * accounts use passwordless sudo, or a terminal where sudo can ask. Changes (allow a port, delete a
 * rule, turn ufw on) are typed into an SSH terminal without pressing Enter, so the user sees the
 * command and runs it; anything that could cut off SSH asks first.
 *
 * `executeCommand('dari.firewall', { host | profileId, action: 'report' })` returns the report and
 * the cross-check without showing anything.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import {
    allowCommands, crossCheck, enableUfwCommands, FIREWALL_SCRIPT, FirewallReport, FirewallRule, parseFirewall, parsePortSpec,
    PortFinding, readCommand, touchesSsh, withSudo,
} from '../ssh/firewall'
import { isLoopback } from '../ssh/listeningPorts'
import { sshTerminalOptions } from '../terminal/sshPty'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

export interface FirewallResult extends FirewallReport {
    findings: PortFinding[]
}

async function read (ctx: CommandContext, profile: HostProfile): Promise<FirewallReport> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 16 * 1024 * 1024, stdin: Buffer.from(FIREWALL_SCRIPT) })
        try {
            return parseFirewall(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the firewall: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

/** Opens an SSH terminal and types the command; `run` false leaves it at the prompt for the user to check */
function inTerminal (ctx: CommandContext, profile: HostProfile, command: string, run: boolean): void {
    const terminal = vscode.window.createTerminal({ ...sshTerminalOptions(profile, ctx.manager, ctx.logger), iconPath: new vscode.ThemeIcon('shield') })
    terminal.show()
    // Queued until the shell is open; the leading space keeps it out of the shell history
    terminal.sendText(` ${command}`, run)
    if (!run) {
        void vscode.window.showInformationMessage(t('The command is typed into the terminal, not run yet: check it and press Enter to run it.'))
    }
}

function kindLabel (r: FirewallReport): string {
    return r.kind === 'iptables' && r.variant ? `iptables (${r.variant})` : r.kind ?? '?'
}

function sshPortOf (r: FirewallReport, profile: HostProfile): number {
    return r.sshPort ?? profile.port
}

/** Reading needs root and sudo did not let us: say so, offer a terminal where sudo can ask */
async function needsRoot (ctx: CommandContext, profile: HostProfile, r: FirewallReport): Promise<void> {
    const command = readCommand(r.kind)
    if (r.uid === 0) {
        void vscode.window.showErrorMessage(t('{0}: could not read the firewall: {1}', profile.name, t('permission denied, even as root (a container without NET_ADMIN?)')))
        return
    }
    if (r.sudoProblem === 'denied') {
        void vscode.window.showWarningMessage(t('{0}: reading the firewall ({1}) needs root, and this account may not use sudo for it.', profile.name, kindLabel(r)))
        return
    }
    if (r.sudoProblem === 'missing') {
        void vscode.window.showWarningMessage(t('{0}: reading the firewall ({1}) needs root, and there is no sudo on the server.', profile.name, kindLabel(r)))
        return
    }
    const run = t('Run in Terminal')
    if (await vscode.window.showWarningMessage(t('{0}: reading the firewall ({1}) needs root, and sudo wants a password. Run "sudo {2}" in a terminal?', profile.name, kindLabel(r), command), run) === run) {
        inTerminal(ctx, profile, `sudo ${command}`, true)
    }
}

async function allowPort (ctx: CommandContext, profile: HostProfile, r: FirewallReport, value?: string): Promise<void> {
    const input = await vscode.window.showInputBox({
        title: t('Allow a port on {0} ({1})', profile.name, kindLabel(r)),
        prompt: t('A port or a range, with /tcp or /udp (tcp when not given). The command is typed into a terminal for you to check.'),
        placeHolder: '8080/tcp', value,
        validateInput: v => (parsePortSpec(v) ? undefined : t('A port (1-65535) or a range like 60000:61000, optionally followed by /tcp or /udp')),
    })
    const spec = input ? parsePortSpec(input) : undefined
    const commands = spec ? allowCommands(r, spec.port, spec.protocol) : undefined
    if (!commands) {
        return
    }
    inTerminal(ctx, profile, withSudo(commands, r.uid === 0), false)
    if (r.kind === 'nftables' || r.kind === 'iptables') {
        void vscode.window.showInformationMessage(t('{0} rules added this way last until the next reboot. To keep them, save the rules too ({1}).', kindLabel(r),
            r.kind === 'nftables' ? '/etc/nftables.conf' : 'iptables-save, netfilter-persistent save'))
    }
}

async function deleteRule (ctx: CommandContext, profile: HostProfile, r: FirewallReport, rule: FirewallRule): Promise<void> {
    if (!rule.remove) {
        return
    }
    const port = sshPortOf(r, profile)
    if (touchesSsh(rule, port)) {
        const yes = t('Delete Anyway')
        const detail = `${rule.text}\n\n${withSudo(rule.remove, r.uid === 0)}`
        const question = rule.established
            ? t('This rule keeps established connections, including this SSH session. Deleting it may cut off SSH to {0}. Continue?', profile.name)
            : t('This rule lets SSH (port {0}) in. Deleting it may cut off SSH to {1} and lock you out. Continue?', String(port), profile.name)
        if (await vscode.window.showWarningMessage(question, { modal: true, detail }, yes) !== yes) {
            return
        }
    }
    inTerminal(ctx, profile, withSudo(rule.remove, r.uid === 0), false)
}

async function enableUfw (ctx: CommandContext, profile: HostProfile, r: FirewallReport): Promise<void> {
    const port = sshPortOf(r, profile)
    const commands = enableUfwCommands(port)
    const yes = t('Turn On')
    const question = t('Turn on ufw on {0}? Incoming connections are then denied except what the rules allow; SSH (port {1}/tcp) is allowed first so this connection stays.', profile.name, String(port))
    if (await vscode.window.showWarningMessage(question, { modal: true, detail: withSudo(commands, r.uid === 0) }, yes) === yes) {
        inTerminal(ctx, profile, withSudo(commands, r.uid === 0), false)
    }
}

function ruleIcon (rule: FirewallRule): string {
    if (rule.unknown) {
        return 'question'
    }
    switch (rule.action) {
        case 'allow': return 'pass'
        case 'limit': return 'dashboard'
        case 'deny': return 'circle-slash'
        case 'reject': return 'error'
    }
}

function ruleLabel (rule: FirewallRule): string {
    if (rule.established) {
        return t('established connections')
    }
    if (rule.iface === 'lo') {
        return t('loopback (lo)')
    }
    const port = rule.ports ? `${rule.ports}${rule.protocol ? `/${rule.protocol}` : ''}` : rule.protocol && !rule.service ? rule.protocol : ''
    if (rule.service) {
        return port ? `${port} (${rule.service})` : rule.service
    }
    return port || t('all ports')
}

function ruleDescription (rule: FirewallRule): string {
    const parts = [`${rule.action.toUpperCase()} ${rule.direction.toUpperCase()}`]
    if (rule.direction !== 'out') {
        parts.push(rule.from ? t('from {0}', rule.from) : t('from anywhere'))
    }
    if (rule.to) {
        parts.push(t('to {0}', rule.to))
    }
    if (rule.iface && rule.iface !== 'lo') {
        parts.push(t('on {0}', rule.iface))
    }
    if (rule.v6) {
        parts.push('IPv6')
    }
    if (rule.zone) {
        parts.push(t('zone {0}', rule.zone))
    }
    return parts.join(' · ')
}

function findingItem (f: PortFinding): Pick<FirewallPick, 'label' | 'description' | 'detail'> {
    const who = f.listener ? [f.listener.program ?? f.listener.user, f.listener.command].filter(Boolean).join(' · ') : undefined
    switch (f.kind) {
        case 'blocked':
            return { label: `$(warning) ${f.port}/tcp`, description: t('a program listens on the network, the firewall blocks it'), detail: who }
        case 'limited':
            return { label: `$(warning) ${f.port}/tcp`, description: t('a program listens on the network, the firewall lets in only {0}', (f.from ?? []).join(', ')), detail: who }
        case 'unused':
            return {
                label: `$(info) ${f.port}/tcp`,
                description: f.localOnly ? t('open in the firewall, but the program listens on localhost only') : t('open in the firewall, nothing listens'),
                detail: f.rule?.text,
            }
    }
}

type Action = 'allow' | 'raw' | 'enableUfw'

interface FirewallPick extends vscode.QuickPickItem {
    rule?: FirewallRule
    finding?: PortFinding
    action?: Action
}

function summary (r: FirewallReport, findings: PortFinding[]): string {
    if (!r.active) {
        const parts = [t('No active firewall: nothing filters incoming connections')]
        if (r.error) {
            parts.push(r.error)
        }
        return parts.join(' · ')
    }
    const parts = [t('{0} is active', kindLabel(r))]
    const d = r.defaults
    if (d.incoming || d.outgoing) {
        parts.push(t('incoming: {0}, outgoing: {1}', d.incoming ?? '?', d.outgoing ?? '?'))
    }
    parts.push(t('{0} rules', String(r.rules.length)))
    const listening = findings.filter(f => f.kind !== 'unused').length
    const unused = findings.filter(f => f.kind === 'unused').length
    if (listening) {
        parts.push(t('{0} listening ports blocked or limited', String(listening)))
    }
    if (unused) {
        parts.push(t('{0} open ports with nothing listening', String(unused)))
    }
    if (r.via === 'sudo') {
        parts.push(t('read with sudo'))
    }
    return parts.join(' · ')
}

async function showFirewall (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<FirewallPick>()
    qp.title = t('Firewall: {0}', profile.name)
    qp.placeholder = t('Reading the firewall…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refreshButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const rawButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: t('Show the full ruleset') }
    const deleteButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Delete this rule (in a terminal)') }
    qp.buttons = [refreshButton, rawButton]
    let report: FirewallReport | undefined
    const render = (r: FirewallReport): void => {
        const findings = crossCheck(r)
        qp.title = r.active ? t('Firewall: {0} ({1})', profile.name, kindLabel(r)) : t('Firewall: {0}', profile.name)
        const items: FirewallPick[] = []
        if (!r.active) {
            const listening = r.ports.filter(p => p.addresses.some(a => !isLoopback(a))).map(p => p.port)
            items.push({
                label: `$(circle-slash) ${t('No firewall filters incoming connections')}`,
                description: r.installed.length ? t('installed but not active: {0}', r.installed.join(', ')) : t('no firewall tool installed (ufw, firewalld, nftables, iptables)'),
                detail: listening.length ? t('Every listening port is reachable from the network: {0}', listening.join(', ')) : undefined,
                alwaysShow: true,
            })
            if (r.installed.includes('ufw')) {
                items.push({ label: `$(shield) ${t('Turn on ufw… (in a terminal)')}`, action: 'enableUfw', alwaysShow: true })
            }
        }
        if (findings.length) {
            items.push({ label: t('Ports to check'), kind: vscode.QuickPickItemKind.Separator })
            for (const f of findings) {
                items.push({ ...findingItem(f), finding: f })
            }
        }
        if (r.rules.length) {
            items.push({ label: t('Rules'), kind: vscode.QuickPickItemKind.Separator })
            for (const rule of r.rules) {
                items.push({
                    label: `$(${ruleIcon(rule)}) ${ruleLabel(rule)}`,
                    description: ruleDescription(rule),
                    detail: [rule.text, rule.comment && !rule.text.includes(rule.comment) ? `# ${rule.comment}` : ''].filter(Boolean).join('  '),
                    buttons: rule.remove ? [deleteButton] : [],
                    rule,
                })
            }
        }
        items.push({ label: '', kind: vscode.QuickPickItemKind.Separator })
        if (r.active && allowCommands(r, '1', 'tcp')) {
            items.push({ label: `$(add) ${t('Allow a port… (in a terminal)')}`, action: 'allow', alwaysShow: true })
        }
        items.push({ label: `$(output) ${t('Show the full ruleset')}`, action: 'raw', alwaysShow: true })
        qp.items = items
        qp.placeholder = summary(r, findings)
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            report = await read(ctx, profile)
            if (report.needsRoot) {
                qp.hide()
                await needsRoot(ctx, profile, report)
                return
            }
            render(report)
        } catch (e) {
            qp.hide()
            void vscode.window.showErrorMessage(errorMessage(e))
        } finally {
            qp.busy = false
        }
    }
    const fail = (e: unknown): void => void vscode.window.showErrorMessage(errorMessage(e))
    const showRaw = (r: FirewallReport): void => {
        showOutput(t('Firewall {0}', profile.name), r.raw, 'shellscript').then(undefined, fail)
    }
    qp.onDidTriggerButton(b => {
        if (b === refreshButton) {
            void load()
        } else if (b === rawButton && report) {
            showRaw(report)
        }
    })
    qp.onDidTriggerItemButton(e => {
        if (e.item.rule && report) {
            const r = report
            qp.hide()
            deleteRule(ctx, profile, r, e.item.rule).then(undefined, fail)
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        const r = report
        if (!pick || !r) {
            return
        }
        if (pick.action === 'raw') {
            qp.hide()
            showRaw(r)
        } else if (pick.action === 'allow') {
            qp.hide()
            allowPort(ctx, profile, r).then(undefined, fail)
        } else if (pick.action === 'enableUfw') {
            qp.hide()
            enableUfw(ctx, profile, r).then(undefined, fail)
        } else if (pick.finding?.kind === 'unused' && pick.finding.rule?.remove) {
            qp.hide()
            deleteRule(ctx, profile, r, pick.finding.rule).then(undefined, fail)
        } else if (pick.finding && pick.finding.kind !== 'unused' && allowCommands(r, '1', 'tcp')) {
            qp.hide()
            allowPort(ctx, profile, r, `${pick.finding.port}/tcp`).then(undefined, fail)
        } else if (pick.rule) {
            void vscode.env.clipboard.writeText(pick.rule.text)
            void vscode.window.setStatusBarMessage(t('Copied {0}', pick.rule.text), 3000)
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

export function registerFirewallCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('firewall', t('Firewall'), async (arg?: unknown): Promise<FirewallResult | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Firewall'))
            if (!profile) {
                return undefined
            }
            const action = (arg && typeof arg === 'object' ? (arg as { action?: unknown }).action : undefined)
            if (action === 'report') {
                const report = await read(ctx, profile)
                return { ...report, findings: crossCheck(report) }
            }
            await showFirewall(ctx, profile)
            return undefined
        }),
    ]
}
