/**
 * "TLS Certificates…": the certificates a server uses (on its listening ports and in the usual
 * files) with the days until they expire, soonest first; under 30 days is a warning, expired an
 * error. Read-only. Picking one opens its details (and PEM) in a read-only tab.
 *
 * `executeCommand('dari.tlsCertificates', { host | profileId, action: 'report' })` returns the
 * report without showing anything.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, plainLabel } from '../core/util'
import { HostProfile } from '../config/profile'
import { SshConnection } from '../ssh/connection'
import { CertLocation, readTlsCertificates, TlsCertificate, TlsReport, WARN_DAYS } from '../ssh/tlsCertificates'
import { CommandContext, hostArg, resolveHost, withConnection } from './common'
import type { Register } from './commands'
import { showOutput } from './outputDocument'

async function readReport (ctx: CommandContext, profile: HostProfile): Promise<TlsReport> {
    return withConnection(ctx, profile, async (conn: SshConnection) => {
        try {
            return await readTlsCertificates({
                exec: async script => {
                    const r = await conn.exec('sh -s', { maxBytes: 16 * 1024 * 1024, stdin: Buffer.from(script) })
                    return { stdout: r.stdout.toString('utf8'), stderr: r.stderr, code: r.code }
                },
                openTunnel: (host, port) => conn.forwardOut(host, port),
            }, { serverName: profile.host })
        } catch (e) {
            throw new Error(t('{0}: could not read the TLS certificates: {1}', profile.name, errorMessage(e)), { cause: e })
        }
    })
}

function date (ms: number): string {
    return new Date(ms).toLocaleDateString(vscode.env.language, { year: 'numeric', month: 'short', day: 'numeric' })
}

function dateTime (ms: number): string {
    return new Date(ms).toLocaleString(vscode.env.language)
}

function remaining (c: TlsCertificate): string {
    if (c.status === 'expired') {
        const ago = Math.max(1, -c.daysLeft)
        return ago === 1 ? t('expired 1 day ago') : t('expired {0} days ago', String(ago))
    }
    if (c.daysLeft === 0) {
        return t('expires in less than a day')
    }
    return c.daysLeft === 1 ? t('expires in 1 day') : t('expires in {0} days', String(c.daysLeft))
}

function icon (c: TlsCertificate): string {
    return c.status === 'expired' ? 'error' : c.status === 'warning' ? 'warning' : 'pass'
}

function where (l: CertLocation): string {
    if (l.kind === 'port') {
        return l.serverName ? t('port {0} ({1})', String(l.port), l.serverName) : t('port {0}', String(l.port))
    }
    return l.viaSudo ? t('{0} (read with sudo)', l.path) : l.path
}

export function summary (r: TlsReport): string {
    const certs = r.certificates
    if (!certs.length) {
        return t('No TLS certificates found')
    }
    const parts = [certs.length === 1 ? t('1 certificate') : t('{0} certificates', String(certs.length))]
    const expired = certs.filter(c => c.status === 'expired').length
    if (expired) {
        parts.push(t('{0} expired', String(expired)))
    }
    const soon = certs.filter(c => c.status === 'warning')
    if (soon.length === 1) {
        parts.push(soon[0].daysLeft === 1 ? t('1 expires in 1 day') : t('1 expires in {0} days', String(soon[0].daysLeft)))
    } else if (soon.length > 1) {
        parts.push(t('{0} expire within {1} days (soonest in {2} days)', String(soon.length), String(WARN_DAYS), String(soon[0].daysLeft)))
    }
    return parts.join(' · ')
}

/** What was looked at and what could not be: the ports, the files */
function notes (r: TlsReport): { icon: string, text: string, detail?: string }[] {
    const out: { icon: string, text: string, detail?: string }[] = []
    const p = r.ports
    if (p.method === 'none' && p.reason === 'no-forwarding-no-openssl') {
        out.push({ icon: 'circle-slash', text: t('Ports not checked: the server allows no TCP forwarding and has no openssl'), detail: t('Nothing is installed on the server. Files were still read.') })
    } else if (p.method === 'none') {
        out.push({ icon: 'info', text: t('No program listens on a TCP port') })
    } else {
        const tlsPorts = [...p.tls].sort((a, b) => a - b).join(', ')
        out.push({
            icon: 'plug',
            text: tlsPorts ? t('{0} ports checked, TLS on {1}', String(p.checked.length), tlsPorts) : t('{0} ports checked, none speaks TLS', String(p.checked.length)),
            detail: p.method === 'openssl' ? t('Checked with openssl on the server: TCP forwarding is not allowed') : undefined,
        })
    }
    if (p.skipped) {
        out.push({ icon: 'ellipsis', text: t('{0} more listening ports were not checked', String(p.skipped)) })
    }
    const denied = [...r.files.letsencryptDenied ? ['/etc/letsencrypt/live'] : [], ...r.files.denied]
    if (denied.length) {
        out.push({
            icon: 'lock',
            text: t('Not readable without root: {0}', denied.join(', ')),
            detail: r.files.sudoError ? t('sudo -n: {0}', r.files.sudoError) : undefined,
        })
    }
    return out
}

function detailsText (profile: HostProfile, c: TlsCertificate): string {
    const yesNo = (b: boolean): string => (b ? t('yes') : t('no'))
    return [
        `# ${c.name} — ${profile.name}`,
        '',
        `${t('Status')}: ${remaining(c)}`,
        `${t('Subject')}: ${c.subject || '-'}`,
        `${t('Alternative names')}: ${c.altNames.join(', ') || '-'}`,
        `${t('Issuer')}: ${c.issuer || '-'}`,
        `${t('Self-signed')}: ${yesNo(c.selfSigned)}`,
        `${t('Valid from')}: ${dateTime(c.notBefore)}`,
        `${t('Valid until')}: ${dateTime(c.notAfter)}`,
        `${t('Key')}: ${c.key ?? '-'}`,
        `${t('Serial number')}: ${c.serialNumber}`,
        `SHA-256: ${c.fingerprint}`,
        '',
        `## ${t('Found at')}`,
        ...c.locations.map(l => `- ${where(l)}`),
        '',
        '```',
        c.pem.trim(),
        '```',
        '',
    ].join('\n')
}

function reportText (profile: HostProfile, r: TlsReport): string {
    const lines = [`# ${t('TLS certificates: {0}', profile.name)} — ${dateTime(r.now)}`, '', summary(r), '']
    for (const c of r.certificates) {
        lines.push(`## ${c.name} — ${remaining(c)}`)
        lines.push(`${t('Valid until')}: ${dateTime(c.notAfter)}`)
        lines.push(`${t('Alternative names')}: ${c.altNames.join(', ') || '-'}`)
        lines.push(`${t('Issuer')}: ${c.selfSigned ? t('self-signed') : c.issuer}`)
        lines.push(`${t('Found at')}: ${c.locations.map(where).join(', ')}`, '')
    }
    for (const n of notes(r)) {
        lines.push(`- ${n.text}${n.detail ? ` (${n.detail})` : ''}`)
    }
    return `${lines.join('\n')}\n`
}

interface CertPick extends vscode.QuickPickItem {
    cert?: TlsCertificate
}

function items (r: TlsReport): CertPick[] {
    const out: CertPick[] = r.certificates.map(c => ({
        label: `$(${icon(c)}) ${plainLabel(c.name)}`,
        description: `${remaining(c)} · ${date(c.notAfter)}`,
        detail: [c.locations.map(where).join(', '), c.selfSigned ? t('self-signed') : t('issuer: {0}', c.issuerName)].join(' · '),
        cert: c,
    }))
    out.push({ label: t('Checked'), kind: vscode.QuickPickItemKind.Separator })
    for (const n of notes(r)) {
        out.push({ label: `$(${n.icon}) ${n.text}`, detail: n.detail })
    }
    return out
}

async function showCertificates (ctx: CommandContext, profile: HostProfile): Promise<void> {
    const qp = vscode.window.createQuickPick<CertPick>()
    qp.title = t('TLS certificates: {0}', profile.name)
    qp.placeholder = t('Reading the certificates (ports and files)…')
    qp.matchOnDescription = true
    qp.matchOnDetail = true
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: t('Refresh') }
    const asText: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: t('Open as text') }
    qp.buttons = [refresh, asText]
    let report: TlsReport | undefined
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
        } else if (b === asText && report) {
            qp.hide()
            void showOutput(t('TLS certificates: {0}', profile.name), reportText(profile, report), 'markdown')
        }
    })
    qp.onDidAccept(() => {
        const c = qp.selectedItems[0]?.cert
        if (c) {
            qp.hide()
            void showOutput(t('TLS certificate {0}', c.name), detailsText(profile, c), 'markdown')
        }
    })
    qp.onDidHide(() => qp.dispose())
    qp.show()
    await load()
}

export function registerTlsCertificateCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('tlsCertificates', t('TLS certificates'), async (arg?: unknown): Promise<TlsReport | undefined> => {
            const profile = resolveHost(ctx, arg) ?? await hostArg(ctx, arg, t('SSH: TLS certificates'))
            if (!profile) {
                return undefined
            }
            const action = (arg && typeof arg === 'object' ? (arg as { action?: unknown }).action : undefined)
            if (action === 'report') {
                return readReport(ctx, profile)
            }
            await showCertificates(ctx, profile)
            return undefined
        }),
    ]
}
