/**
 * "Network…": the server's interfaces with their addresses, routes and default gateway, DNS
 * servers (and the real ones behind systemd-resolved's 127.0.0.53 stub), host name and /etc/hosts,
 * in one list with a section each. Read-only. Selecting an address copies it; the whole report
 * also opens as text. "Can the server reach host:port?" tests a TCP connection from the server
 * with the tools it already has (bash /dev/tcp, nc, perl, python3; curl for URLs).
 *
 * `executeCommand('dari.network', { host | profileId, action: 'report' })` returns the parsed report;
 * `{ host, action: 'reach', target: 'example.com:443' }` the reachability result, without any UI.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { formatBytes } from '../ssh/serverStatus'
import {
    CONNECT_TIMEOUT, formatTarget, NET_SCRIPT, NetInterface, NetworkReport, parseNetworkReport, parseReach, parseReachTarget,
    reachScript, ReachResult, ReachTarget,
} from '../ssh/network'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

/** Routes listed; the text report has all */
const TOP_ROUTES = 30

async function readReport (ctx: CommandContext, profile: HostProfile): Promise<NetworkReport> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 16 * 1024 * 1024, stdin: Buffer.from(NET_SCRIPT) })
        try {
            return parseNetworkReport(r.stdout.toString('utf8'))
        } catch {
            throw new Error(t('{0}: could not read the network settings: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

async function testReach (ctx: CommandContext, profile: HostProfile, target: ReachTarget): Promise<ReachResult> {
    return withConnection(ctx, profile, async conn => {
        const r = await conn.exec('sh -s', { maxBytes: 1024 * 1024, stdin: Buffer.from(reachScript(target)) })
        try {
            return parseReach(r.stdout.toString('utf8'), target)
        } catch {
            throw new Error(t('{0}: could not test the connection: {1}', profile.name, r.stderr.trim() || t('exit code {0}', String(r.code))))
        }
    })
}

function family (f: 'inet' | 'inet6'): string {
    return f === 'inet' ? 'IPv4' : 'IPv6'
}

function traffic (i: NetInterface): string {
    return i.rxBytes === undefined ? '' : `RX ${formatBytes(i.rxBytes)} · TX ${formatBytes(i.txBytes ?? 0)}`
}

function upstreamLabel (r: NetworkReport): string {
    return r.dns.upstreamSource === 'resolvectl' ? 'resolvectl' : '/run/systemd/resolve/resolv.conf'
}

function summary (r: NetworkReport): string {
    const ifs = r.interfaces.filter(i => !i.loopback)
    const gw = r.gateways.map(g => g.gateway).join(', ') || t('none')
    const dns = (r.dns.stub && r.dns.upstream.length ? r.dns.upstream : r.dns.nameservers).join(', ') || t('none')
    return t('{0} interfaces · gateway {1} · DNS {2}', String(ifs.length), gw, dns)
}

/** The whole report as text (all routes and /etc/hosts entries) */
function reportText (profile: HostProfile, r: NetworkReport): string {
    const lines = [`# ${t('Network: {0}', profile.name)} — ${new Date().toLocaleString(vscode.env.language)}`, '']
    lines.push(t('Host name: {0}', r.hostname), t('Read with: {0}', `${r.interfaceSource}, ${r.routeSource === 'ip' ? 'ip route' : '/proc/net/route'}`), '')
    lines.push(`## ${t('Interfaces ({0})', String(r.interfaces.length))}`)
    for (const i of r.interfaces) {
        lines.push([i.name.padEnd(12), (i.state ?? '?').padEnd(8), i.mac ?? '', i.mtu ? `mtu ${i.mtu}` : '', traffic(i), i.mine ? `(${t('this SSH connection')})` : ''].filter(Boolean).join('  '))
        for (const a of i.addresses) {
            lines.push(`    ${a.address}${a.prefix !== undefined ? `/${a.prefix}` : ''}  ${family(a.family)}${a.scope ? ` ${a.scope}` : ''}`)
        }
    }
    lines.push('', `## ${t('Routes ({0})', String(r.routes.length))}`, ...r.routes.map(x => x.line), '')
    lines.push('## DNS')
    if (r.dns.missing) {
        lines.push(t('/etc/resolv.conf is missing'))
    }
    if (r.dns.link) {
        lines.push(`/etc/resolv.conf → ${r.dns.link}`)
    }
    lines.push(...r.dns.nameservers.map(n => `nameserver ${n}`))
    if (r.dns.search.length) {
        lines.push(`search ${r.dns.search.join(' ')}`)
    }
    if (r.dns.options.length) {
        lines.push(`options ${r.dns.options.join(' ')}`)
    }
    if (r.dns.stub) {
        lines.push(r.dns.upstream.length
            ? t('systemd-resolved upstream ({0}): {1}', upstreamLabel(r), [...r.dns.upstream, ...r.dns.upstreamSearch.map(s => `search ${s}`)].join(', '))
            : t('The DNS servers behind the systemd-resolved stub could not be read'))
    }
    lines.push('', `## /etc/hosts (${r.hosts.length})`, ...r.hosts.map(h => `${h.address.padEnd(24)} ${h.names.join(' ')}`))
    return `${lines.join('\n')}\n`
}

interface NetPick extends vscode.QuickPickItem {
    copy?: string
    report?: boolean
    reach?: boolean
}

function items (r: NetworkReport): NetPick[] {
    const sep = (label: string): NetPick => ({ label, kind: vscode.QuickPickItemKind.Separator })
    const out: NetPick[] = [{
        label: `$(debug-disconnect) ${t('Can the server reach host:port?')}`,
        description: t('TCP connection test from the server, with its own tools'),
        reach: true,
    }]
    out.push(sep(t('Host')))
    out.push({ label: `$(server) ${r.hostname || '?'}`, description: t('host name'), copy: r.hostname })
    out.push({ label: `$(file) /etc/hosts`, description: t('{0} entries — open the report', String(r.hosts.length)), report: true })
    out.push(sep(t('Interfaces ({0})', String(r.interfaces.length))))
    for (const i of r.interfaces) {
        const up = i.state === 'UP' || (i.state === 'UNKNOWN' && i.addresses.length > 0)
        out.push({
            label: `$(${up ? 'circle-filled' : 'circle-outline'}) ${i.name}`,
            description: [i.state, i.mac, i.mtu ? `mtu ${i.mtu}` : '', i.mine ? t('this SSH connection') : ''].filter(Boolean).join(' · '),
            detail: traffic(i) || undefined,
            copy: i.mac ?? i.name,
        })
        for (const a of i.addresses) {
            out.push({
                label: `$(location) ${a.address}${a.prefix !== undefined ? `/${a.prefix}` : ''}`,
                description: [i.name, family(a.family), a.scope].filter(Boolean).join(' · '),
                copy: a.address,
            })
        }
    }
    out.push(sep(t('Routes ({0})', String(r.routes.length))))
    for (const x of r.routes.slice(0, TOP_ROUTES)) {
        out.push({
            label: `$(${x.dest === 'default' ? 'star-full' : 'arrow-right'}) ${x.dest === 'default' ? t('default gateway') : x.dest}${x.gateway ? ` → ${x.gateway}` : ''}`,
            description: [x.dev && `dev ${x.dev}`, `IPv${x.family}`, x.metric !== undefined ? `metric ${x.metric}` : '', x.src && `src ${x.src}`].filter(Boolean).join(' · '),
            copy: x.gateway ?? x.dest,
        })
    }
    if (r.routes.length > TOP_ROUTES) {
        out.push({ label: `$(ellipsis) ${t('{0} more routes — open the report', String(r.routes.length - TOP_ROUTES))}`, report: true })
    }
    if (!r.gateways.length) {
        out.push({ label: `$(info) ${t('No default gateway')}` })
    }
    out.push(sep('DNS'))
    if (r.dns.missing) {
        out.push({ label: `$(warning) ${t('/etc/resolv.conf is missing')}` })
    }
    for (const n of r.dns.nameservers) {
        out.push({
            label: `$(globe) ${n}`,
            description: r.dns.stub && n === '127.0.0.53' ? t('systemd-resolved stub') : 'nameserver',
            copy: n,
        })
    }
    for (const n of r.dns.upstream) {
        out.push({ label: `$(globe) ${n}`, description: t('upstream of systemd-resolved ({0})', upstreamLabel(r)), copy: n })
    }
    if (r.dns.stub && !r.dns.upstream.length) {
        out.push({ label: `$(info) ${t('The DNS servers behind the systemd-resolved stub could not be read')}` })
    }
    const search = r.dns.search.length ? r.dns.search : r.dns.upstreamSearch
    if (search.length) {
        out.push({ label: `$(search) ${search.join(' ')}`, description: t('search domains'), copy: search.join(' ') })
    }
    return out
}

function methodLabel (r: ReachResult): string {
    switch (r.method) {
        case 'bash': return `bash /dev/tcp (${r.tools.includes('timeout') ? `timeout ${CONNECT_TIMEOUT}` : t('watchdog')})`
        case 'nc': return `nc -z -w ${CONNECT_TIMEOUT}`
        case 'perl': return 'perl IO::Socket'
        case 'python3': return 'python3 socket'
        case 'curl': return `curl --connect-timeout ${CONNECT_TIMEOUT}`
        default: return '-'
    }
}

/** One line for a notification */
export function reachMessage (server: string, r: ReachResult): string {
    const how = methodLabel(r)
    const resolved = r.addresses.length && !r.addresses.includes(r.host) ? ` ${t('Resolved to {0}.', r.addresses.slice(0, 4).join(', '))}` : ''
    switch (r.status) {
        case 'open': {
            const time = r.ms === undefined ? '?' : r.coarse && r.ms < 10 ? '< 10 ms' : `${r.ms} ms`
            const http = r.method === 'curl' ? r.httpStatus ? ` · HTTP ${r.httpStatus}` : r.message ? ` · ${r.message}` : '' : ''
            return t('{0} reaches {1} ({2}, {3}).', server, r.target, time, how) + http + resolved
        }
        case 'refused':
            return t('{0} cannot reach {1}: connection refused — the address answers, but nothing listens on port {2} or a firewall rejects it ({3}).', server, r.target, String(r.port), how) + resolved
        case 'timeout':
            return t('{0} cannot reach {1}: no answer within {2} s — a firewall drops the packets or the address is not reachable ({3}).', server, r.target, String(CONNECT_TIMEOUT), how) + resolved
        case 'unresolved':
            return t('{0} cannot resolve {1}: its DNS does not know this name.', server, r.host)
        case 'noTool':
            return t('{0} has nothing to open a TCP connection with (no bash, nc, perl, python3 or curl); nothing was installed.', server)
        default:
            return t('{0} cannot reach {1}: {2} ({3}).', server, r.target, r.message ?? t('connection failed'), how) + resolved
    }
}

const lastTarget = new Map<string, string>()

async function askAndTest (ctx: CommandContext, profile: HostProfile): Promise<void> {
    for (;;) {
        const input = await vscode.window.showInputBox({
            title: t('{0}: can the server reach…?', profile.name),
            prompt: t('host:port, [IPv6]:port or an http(s) URL. The server tries a TCP connection with the tools it has; nothing is installed.'),
            placeHolder: 'example.com:443',
            value: lastTarget.get(profile.id),
            ignoreFocusOut: true,
            validateInput: v => (parseReachTarget(v) ? undefined : t('Enter host:port, [IPv6]:port or an http(s) URL')),
        })
        const target = input === undefined ? undefined : parseReachTarget(input)
        if (!target) {
            return
        }
        lastTarget.set(profile.id, input!.trim())
        const r = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('{0}: connecting to {1} from the server…', profile.name, formatTarget(target)) },
            () => testReach(ctx, profile, target),
        )
        const again = t('Test another')
        const text = reachMessage(profile.name, r)
        const choice = r.status === 'open' ? await vscode.window.showInformationMessage(text, again) : await vscode.window.showWarningMessage(text, again)
        if (choice !== again) {
            return
        }
    }
}

async function showNetwork (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<NetPick>()
    qp.title = t('Network: {0}', profile.name)
    qp.placeholder = t('Reading the network settings…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const asText: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open as text') }
    const reach: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('debug-disconnect'), tooltip: t('Can the server reach host:port?') }
    qp.buttons = [reach, refresh, asText]
    let report: NetworkReport | undefined
    const openReport = (): void => {
        if (report) {
            qp.hide()
            void showOutput(t('Network: {0}', profile.name), reportText(profile, report), 'markdown')
        }
    }
    const startReach = (): void => {
        qp.hide()
        void askAndTest(ctx, profile).catch(e => void vscode.window.showErrorMessage(errorMessage(e)))
    }
    const load = async (): Promise<void> => {
        qp.busy = true
        try {
            report = await readReport(ctx, profile)
            qp.items = items(report)
            qp.placeholder = summary(report)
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
        } else if (b === reach) {
            startReach()
        }
    })
    qp.onDidAccept(() => {
        const pick = qp.selectedItems[0]
        if (pick?.reach) {
            startReach()
        } else if (pick?.report) {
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

export function registerNetworkCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('network', t('Network'), async (arg?: unknown): Promise<NetworkReport | ReachResult | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: Network'))
            if (!profile) {
                return undefined
            }
            const opts = (arg && typeof arg === 'object' ? arg : {}) as { action?: unknown, target?: unknown }
            if (opts.action === 'report') {
                return readReport(ctx, profile)
            }
            if (opts.action === 'reach') {
                const target = parseReachTarget(typeof opts.target === 'string' ? opts.target : '')
                if (!target) {
                    throw new Error(t('Enter host:port, [IPv6]:port or an http(s) URL'))
                }
                return testReach(ctx, profile, target)
            }
            await showNetwork(ctx, profile)
            return undefined
        }),
    ]
}
