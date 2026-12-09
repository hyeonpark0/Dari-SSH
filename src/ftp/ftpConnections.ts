/**
 * FTP / FTPS connections of the sftp:// file system (CONN-35), one per host, with the questions
 * around them: the user and password (saved in the OS keychain like SSH passwords), a server
 * certificate the system does not trust (FTPS, remembered by fingerprint in a file, see ftpPinFile),
 * and a warning before plain FTP sends the password unencrypted.
 *
 * SEC-29: a certificate that differs from the trusted one is refused, like a changed SSH host key.
 * "Replace Trusted FTPS Certificate" (`dari.replaceFtpCertificate`) fetches it again without
 * logging in, shows both fingerprints and asks before trusting the new one. Called with
 * `{ profileId, action: 'check' }` it only returns what the server shows (nothing changes).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { CancelledError, errorMessage, NeedsUserError } from '../core/util'
import { describeProfile, HostProfile, isFtpHost, resolveUsername } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { hostPasswordKey, SecretStore } from '../config/secrets'
import type { ConnectionUi, PasswordRetry } from '../ssh/connection'
import type { RemoteFs } from '../sftp/remoteFs'
import { readPinFile, writePinFile } from './ftpPinFile'
import { FtpCertificate, FtpLoginError, FtpRemoteFs, FtpSession, probeCertificate } from './ftpSession'
import { CertificatePin, certificateKey, certificatePin, checkCertificate, ReplacePlan, replacePlan } from './ftpTrust'

/** Where the pins were kept before the pin file (read until the file exists, removed on the first save) */
const LEGACY_TRUSTED_KEY = 'dari.ftpTrustedCertificates'
const MAX_LOGIN_ATTEMPTS = 4

/** A modal dialog about a certificate; `kind` names it for the E2E hook */
export interface FtpDialog {
    kind: 'trust' | 'changed' | 'replace' | 'same' | 'settings' | 'system' | 'none'
    severity: 'info' | 'warning' | 'error'
    message: string
    detail: string
    buttons: string[]
}

/** Extension tests only: answers a dialog instead of showing it (the index of the button; undefined = closed) */
export type FtpDialogHook = (dialog: FtpDialog) => number | undefined

/** `dari.replaceFtpCertificate {action: 'check'}`: what the server shows now (nothing changed) */
export interface FtpCertificateStatus {
    plan: ReplacePlan
    certificate: FtpCertificate
    /** The system trusts it (no pin is checked) */
    trusted: boolean
    pin?: CertificatePin
}

export interface FtpReplaceResult {
    plan: ReplacePlan
    /** What the server shows now */
    fingerprint: string
    /** What was trusted before */
    trusted?: string
    replaced: boolean
    /** A saved fingerprint was removed (the system trusts the certificate now) */
    forgotten: boolean
}

function certificateLines (cert: FtpCertificate, withFingerprint = true): string[] {
    return [
        t('Reason: {0}', cert.reason || '-'),
        t('Subject: {0}', cert.subject || '-'),
        t('Issuer: {0}', cert.issuer || '-'),
        t('Valid: {0} – {1}', cert.validFrom, cert.validTo),
        ...(withFingerprint ? [t('SHA-256 fingerprint: {0}', cert.fingerprint)] : []),
    ]
}

export class FtpConnections implements vscode.Disposable {
    /** E2E (extension tests only): answers the certificate dialogs */
    testDialogs?: FtpDialogHook
    private readonly sessions = new Map<string, FtpSession>()
    private readonly connecting = new Map<string, Promise<FtpSession>>()
    /** Hosts whose plain-FTP warning was accepted in this window */
    private readonly plainAccepted = new Set<string>()
    private readonly changeEmitter = new vscode.EventEmitter<string>()
    /** A host connected or disconnected (id) */
    readonly onDidChange = this.changeEmitter.event

    constructor (
        private readonly secrets: SecretStore,
        private readonly ui: ConnectionUi,
        private readonly state: vscode.Memento,
        /** JSON file of the fingerprints trusted in a dialog (in the extension's global storage) */
        private readonly pinFile: string,
        private readonly logger: Logger,
    ) { }

    isConnected (hostId: string): boolean {
        return this.sessions.has(hostId)
    }

    connectedIds (): string[] {
        return [...this.sessions.keys()]
    }

    /** File access for an FTP host; connects (and asks for the password) on first use */
    /**
     * `quiet`: show no question (VS Code reopening remote files by itself): only a saved password
     * and an already trusted certificate are used; anything else ends with NeedsUserError.
     */
    async remoteFs (profile: HostProfile, options: { quiet?: boolean } = {}): Promise<RemoteFs> {
        return new FtpRemoteFs(await this.session(profile, options.quiet === true))
    }

    /** Hosts whose running connect attempt is quiet */
    private readonly quietAttempts = new Set<string>()

    private session (profile: HostProfile, quiet = false): Promise<FtpSession> {
        if (!isFtpHost(profile)) {
            return Promise.reject(new Error(`${profile.name} is not an FTP host`))
        }
        const existing = this.sessions.get(profile.id)
        if (existing) {
            return Promise.resolve(existing)
        }
        const pending = this.connecting.get(profile.id)
        if (pending) {
            if (!quiet && this.quietAttempts.has(profile.id)) {
                // Someone asks for real while a quiet attempt runs: if it gives up, connect asking
                return pending.catch((e: unknown) => e instanceof NeedsUserError ? this.session(profile) : Promise.reject(e))
            }
            return pending
        }
        if (quiet) {
            this.quietAttempts.add(profile.id)
        }
        const started = Promise.resolve(vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('SSH: Connecting to {0}…', profile.name) },
            () => this.connect(profile, quiet),
        )).then(s => {
            this.sessions.set(profile.id, s)
            this.changeEmitter.fire(profile.id)
            return s
        })
        const done = (): void => {
            this.connecting.delete(profile.id)
            this.quietAttempts.delete(profile.id)
        }
        started.then(done, done)
        this.connecting.set(profile.id, started)
        return started
    }

    private async connect (profile: HostProfile, quiet = false): Promise<FtpSession> {
        const protocol = profile.protocol as 'ftp' | 'ftps' | 'ftps-implicit'
        const needsUser = () => new NeedsUserError(profile.name)
        if (protocol === 'ftp' && !this.plainAccepted.has(profile.id)) {
            if (quiet) {
                throw needsUser()
            }
            const go = t('Connect anyway')
            const pick = await vscode.window.showWarningMessage(
                t('{0} uses FTP without encryption: the password and the files can be read on the network.', profile.name),
                { modal: true, detail: t('Use FTPS (protocol "ftps") if the server supports it.') },
                go,
            )
            if (pick !== go) {
                throw new CancelledError()
            }
            this.plainAccepted.add(profile.id)
        }
        const user = resolveUsername(profile.user, process.env) ?? (quiet ? undefined : await this.ui.askUsername(profile))
        if (!user && quiet) {
            throw needsUser()
        }
        if (!user) {
            throw new CancelledError()
        }
        const key = hostPasswordKey(profile, user)
        let saved = await this.secrets.get(key)
        if (saved === undefined && quiet) {
            throw needsUser()
        }
        let retry: PasswordRetry
        /** A quiet attempt met a certificate it may not trust without the user */
        let heldCertificate = false
        const session = new FtpSession()
        for (let attempt = 0; attempt < MAX_LOGIN_ATTEMPTS; attempt++) {
            let password: string
            let remember = false
            const fromSaved = saved !== undefined
            if (saved !== undefined) {
                password = saved
                saved = undefined
            } else {
                const answer = await this.ui.askPassword(profile, user, retry)
                if (!answer) {
                    throw new CancelledError()
                }
                password = answer.value
                remember = answer.remember
            }
            try {
                await session.connect({
                    host: profile.host,
                    port: profile.port,
                    protocol,
                    user,
                    password,
                    timeoutMs: profile.readyTimeout,
                    trustCertificate: async cert => {
                        if (quiet && checkCertificate(cert.fingerprint, await this.pinOf(profile)) !== 'pinned') {
                            heldCertificate = true
                            return false
                        }
                        return this.trustCertificate(profile, cert)
                    },
                })
            } catch (e) {
                if (heldCertificate) {
                    throw needsUser()
                }
                if (e instanceof FtpLoginError && quiet) {
                    // The saved password did not log in: kept, the user decides when they connect
                    throw needsUser()
                }
                if (e instanceof FtpLoginError) {
                    this.logger.warn(`${profile.name}: FTP login refused for ${user}: ${e.message}`)
                    if (fromSaved) {
                        await this.secrets.delete(key)
                        retry = 'saved-failed'
                    } else {
                        retry = 'wrong'
                    }
                    continue
                }
                throw e
            }
            this.logger.info(`${profile.name}: ${protocol.toUpperCase()} connected as ${user} (${describeProfile(profile)}), folder ${session.home}`)
            if (!fromSaved) {
                await this.offerToSave(profile, key, user, password, remember)
            }
            return session
        }
        throw new Error(t('{0}: login failed', profile.name))
    }

    private async offerToSave (profile: HostProfile, key: string, user: string, password: string, remember: boolean): Promise<void> {
        try {
            if (remember || await this.ui.offerToSave(profile, { kind: 'password', secretKey: key, label: `${user}@${profile.host}:${profile.port}` })) {
                await this.secrets.set(key, password)
                this.logger.info(`password saved for ${user}@${profile.host}:${profile.port}`)
            }
        } catch (e) {
            this.logger.error(`could not save password: ${errorMessage(e)}`)
        }
    }

    /** The fingerprints trusted in a dialog, by `host:port`; throws when the pin file is unreadable */
    private async saved (): Promise<Record<string, string>> {
        let pins: Record<string, string> | undefined
        try {
            pins = await readPinFile(this.pinFile)
        } catch (e) {
            throw new Error(t('Could not read the trusted FTPS certificates ({0}): {1}', this.pinFile, errorMessage(e)), { cause: e })
        }
        return pins ?? this.state.get<Record<string, string>>(LEGACY_TRUSTED_KEY, {})
    }

    private async writeSaved (pins: Record<string, string>): Promise<void> {
        await writePinFile(this.pinFile, pins)
        if (this.state.get(LEGACY_TRUSTED_KEY) !== undefined) {
            await this.state.update(LEGACY_TRUSTED_KEY, undefined)
        }
    }

    private async savePin (key: string, fingerprint: string | undefined): Promise<void> {
        const next = { ...await this.saved() }
        if (fingerprint) {
            next[key] = fingerprint
        } else {
            delete next[key]
        }
        await this.writeSaved(next)
    }

    /** The pinned fingerprint of a server: the user setting (shared by a team, synced) first */
    private async pinOf (profile: HostProfile): Promise<CertificatePin | undefined> {
        const settings = vscode.workspace.getConfiguration(CONFIG_SECTION).get<Record<string, unknown>>('ftp.trustedCertificates', {})
        return certificatePin(certificateKey(profile.host, profile.port), settings, await this.saved())
    }

    /** E2E (extension tests only): the fingerprints trusted in a dialog; `value` replaces them */
    async savedCertificates (value?: Record<string, string>): Promise<Record<string, string>> {
        if (value) {
            await this.writeSaved(value)
        }
        return { ...await this.saved() }
    }

    /** A modal dialog of the certificate checks (or the E2E hook's answer): the button picked */
    private async dialog (d: FtpDialog): Promise<string | undefined> {
        if (this.testDialogs) {
            const index = this.testDialogs(d)
            return index === undefined ? undefined : d.buttons[index]
        }
        const options = { modal: true, detail: d.detail }
        return d.severity === 'error'
            ? vscode.window.showErrorMessage(d.message, options, ...d.buttons)
            : d.severity === 'warning'
                ? vscode.window.showWarningMessage(d.message, options, ...d.buttons)
                : vscode.window.showInformationMessage(d.message, options, ...d.buttons)
    }

    /**
     * A certificate the system does not trust: asked about once, then remembered by fingerprint.
     * SEC-29: one that differs from its pin is refused like a changed SSH host key; the dialog has
     * no button to trust it, only the way to replace it on purpose.
     */
    private async trustCertificate (profile: HostProfile, cert: FtpCertificate): Promise<boolean> {
        const pin = await this.pinOf(profile)
        const check = checkCertificate(cert.fingerprint, pin)
        if (check === 'pinned') {
            return true
        }
        if (pin && check === 'changed') {
            await this.refuseChanged(profile, cert, pin)
            return false
        }
        const accept = t('Trust and connect')
        const pick = await this.dialog({
            kind: 'trust',
            severity: 'warning',
            message: t('The FTPS certificate of {0} is not trusted by this computer (often a self-signed certificate).', profile.name),
            detail: certificateLines(cert).join('\n'),
            buttons: [accept],
        })
        if (pick !== accept) {
            this.logger.warn(`${profile.name}: FTPS certificate not trusted (${cert.reason}, ${cert.fingerprint})`)
            return false
        }
        await this.savePin(certificateKey(profile.host, profile.port), cert.fingerprint)
        this.logger.info(`${profile.name}: FTPS certificate trusted (${cert.fingerprint})`)
        return true
    }

    private async refuseChanged (profile: HostProfile, cert: FtpCertificate, pin: CertificatePin): Promise<void> {
        this.logger.warn(`${profile.name}: FTPS certificate CHANGED, connection refused (trusted ${pin.fingerprint} from ${pin.source === 'settings' ? 'dari.ftp.trustedCertificates' : 'the extension storage'}, now ${cert.fingerprint || 'none'})`)
        const fromSettings = pin.source === 'settings'
        const replace = t('Replace certificate…')
        const openSettings = t('Open settings')
        const pick = await this.dialog({
            kind: 'changed',
            severity: 'error',
            message: t('The certificate of {0} has CHANGED since you trusted it. Someone may be intercepting the connection.', profile.name),
            detail: [
                t('The connection was refused; the password was not sent.'),
                '',
                t('Trusted: {0}', pin.fingerprint),
                t('Server now: {0}', cert.fingerprint || '-'),
                ...certificateLines(cert, false),
                '',
                fromSettings
                    ? t('This fingerprint is pinned in the user setting dari.ftp.trustedCertificates. If you are sure the certificate changed (for example, it was renewed), change it there.')
                    : t('If you are sure the certificate changed (for example, it was renewed), "Replace certificate…" fetches it again without logging in and asks once more before trusting it.'),
            ].join('\n'),
            buttons: [fromSettings ? openSettings : replace],
        })
        if (pick === replace) {
            // After this prompt is closed: the command connects again (without logging in)
            setTimeout(() => void vscode.commands.executeCommand(`${CONFIG_SECTION}.replaceFtpCertificate`, { profileId: profile.id }), 0)
        } else if (pick === openSettings) {
            void vscode.commands.executeCommand('workbench.action.openSettings', `${CONFIG_SECTION}.ftp.trustedCertificates`)
        }
    }

    /** SEC-29: the certificate the server shows now against its pin; logs in to nothing and changes nothing */
    async certificateStatus (profile: HostProfile): Promise<FtpCertificateStatus> {
        if (profile.protocol !== 'ftps' && profile.protocol !== 'ftps-implicit') {
            throw new Error(t('{0} is not an FTPS host', profile.name))
        }
        const { cert, trusted } = await probeCertificate({ host: profile.host, port: profile.port, protocol: profile.protocol, timeoutMs: profile.readyTimeout })
        const pin = await this.pinOf(profile)
        return { plan: replacePlan({ fingerprint: cert.fingerprint, trusted }, pin), certificate: cert, trusted, pin }
    }

    /**
     * SEC-29: "Replace Trusted FTPS Certificate": fetches the certificate again without logging in,
     * shows the trusted and the new fingerprint and re-pins only after a confirmation. A pin from
     * the user setting is not changed here.
     */
    async replaceCertificate (profile: HostProfile): Promise<FtpReplaceResult> {
        const status = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('Fetching the certificate of {0}…', profile.name) },
            () => this.certificateStatus(profile),
        )
        const { plan, certificate: cert, pin } = status
        const key = certificateKey(profile.host, profile.port)
        const result = (replaced: boolean, forgotten = false): FtpReplaceResult => ({ plan, fingerprint: cert.fingerprint, trusted: pin?.fingerprint, replaced, forgotten })
        const comparison = [
            t('Trusted: {0}', pin?.fingerprint ?? '-'),
            t('Server now: {0}', cert.fingerprint),
            ...certificateLines(cert, false),
        ].join('\n')
        if (plan === 'same') {
            await this.dialog({ kind: 'same', severity: 'info', message: t('{0} shows the certificate you trusted; there is nothing to replace.', profile.name), detail: comparison, buttons: [] })
            return result(false)
        }
        if (plan === 'none') {
            await this.dialog({
                kind: 'none',
                severity: 'info',
                message: t('No certificate of {0} is trusted yet.', profile.name),
                detail: `${certificateLines(cert).join('\n')}\n\n${t('Connecting to it shows this certificate and asks whether to trust it.')}`,
                buttons: [],
            })
            return result(false)
        }
        if (plan === 'settings') {
            const openSettings = t('Open settings')
            const pick = await this.dialog({
                kind: 'settings',
                severity: 'warning',
                message: t('The trusted certificate of {0} is pinned in the user setting dari.ftp.trustedCertificates.', profile.name),
                detail: `${comparison}\n\n${t('It can\'t be replaced here: change the fingerprint in that setting if you are sure the certificate changed.')}`,
                buttons: [openSettings],
            })
            if (pick === openSettings) {
                void vscode.commands.executeCommand('workbench.action.openSettings', `${CONFIG_SECTION}.ftp.trustedCertificates`)
            }
            return result(false)
        }
        if (plan === 'system') {
            if (pin?.source !== 'saved') {
                await this.dialog({ kind: 'system', severity: 'info', message: t('This computer trusts the certificate of {0}; no fingerprint is needed.', profile.name), detail: comparison, buttons: [] })
                return result(false)
            }
            const forget = t('Forget saved fingerprint')
            const pick = await this.dialog({
                kind: 'system',
                severity: 'info',
                message: t('This computer trusts the certificate of {0}; the saved fingerprint is no longer used.', profile.name),
                detail: comparison,
                buttons: [forget],
            })
            if (pick !== forget) {
                return result(false)
            }
            await this.savePin(key, undefined)
            this.logger.info(`${profile.name}: saved FTPS certificate fingerprint removed (${pin.fingerprint})`)
            return result(false, true)
        }
        const replace = t('Replace certificate')
        const pick = await this.dialog({
            kind: 'replace',
            severity: 'warning',
            message: t('Replace the trusted FTPS certificate of {0}?', profile.name),
            detail: `${comparison}\n\n${t('Replace it only if you know why it changed (for example, the certificate was renewed) and your server administrator confirms the new fingerprint. Otherwise someone may be intercepting the connection.')}`,
            buttons: [replace],
        })
        if (pick !== replace) {
            return result(false)
        }
        await this.savePin(key, cert.fingerprint)
        this.logger.info(`${profile.name}: trusted FTPS certificate replaced (${pin?.fingerprint} → ${cert.fingerprint})`)
        void vscode.window.showInformationMessage(t('Replaced the trusted certificate of {0}.', profile.name))
        return result(true)
    }

    disconnect (hostId: string): void {
        const s = this.sessions.get(hostId)
        if (s) {
            s.close()
            this.sessions.delete(hostId)
            this.changeEmitter.fire(hostId)
        }
    }

    disconnectAll (): void {
        for (const id of [...this.sessions.keys()]) {
            this.disconnect(id)
        }
    }

    dispose (): void {
        this.disconnectAll()
        this.changeEmitter.dispose()
    }
}
