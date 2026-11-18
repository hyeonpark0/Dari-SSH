/**
 * FTP / FTPS connections of the sftp:// file system (CONN-35), one per host, with the questions
 * around them: the user and password (saved in the OS keychain like SSH passwords), a server
 * certificate the system does not trust (FTPS, remembered by fingerprint), and a warning before
 * plain FTP sends the password unencrypted.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { CancelledError, errorMessage } from '../core/util'
import { describeProfile, HostProfile, isFtpHost, resolveUsername } from '../config/profile'
import { CONFIG_SECTION } from '../config/profileStore'
import { hostPasswordKey, SecretStore } from '../config/secrets'
import type { ConnectionUi, PasswordRetry } from '../ssh/connection'
import type { RemoteFs } from '../sftp/remoteFs'
import { FtpCertificate, FtpLoginError, FtpRemoteFs, FtpSession } from './ftpSession'

const TRUSTED_KEY = 'dari.ftpTrustedCertificates'
const MAX_LOGIN_ATTEMPTS = 4

export class FtpConnections implements vscode.Disposable {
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
        private readonly logger: Logger,
    ) { }

    isConnected (hostId: string): boolean {
        return this.sessions.has(hostId)
    }

    connectedIds (): string[] {
        return [...this.sessions.keys()]
    }

    /** File access for an FTP host; connects (and asks for the password) on first use */
    async remoteFs (profile: HostProfile): Promise<RemoteFs> {
        return new FtpRemoteFs(await this.session(profile))
    }

    private session (profile: HostProfile): Promise<FtpSession> {
        if (!isFtpHost(profile)) {
            return Promise.reject(new Error(`${profile.name} is not an FTP host`))
        }
        const existing = this.sessions.get(profile.id)
        if (existing) {
            return Promise.resolve(existing)
        }
        const pending = this.connecting.get(profile.id)
        if (pending) {
            return pending
        }
        const started = Promise.resolve(vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('SSH: Connecting to {0}…', profile.name) },
            () => this.connect(profile),
        )).then(s => {
            this.sessions.set(profile.id, s)
            this.changeEmitter.fire(profile.id)
            return s
        })
        const done = (): void => {
            this.connecting.delete(profile.id)
        }
        started.then(done, done)
        this.connecting.set(profile.id, started)
        return started
    }

    private async connect (profile: HostProfile): Promise<FtpSession> {
        const protocol = profile.protocol as 'ftp' | 'ftps' | 'ftps-implicit'
        if (protocol === 'ftp' && !this.plainAccepted.has(profile.id)) {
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
        const user = resolveUsername(profile.user, process.env) ?? await this.ui.askUsername(profile)
        if (!user) {
            throw new CancelledError()
        }
        const key = hostPasswordKey(profile, user)
        let saved = await this.secrets.get(key)
        let retry: PasswordRetry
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
                    trustCertificate: cert => this.trustCertificate(profile, cert),
                })
            } catch (e) {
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

    /** A certificate the system does not trust: shown once, then remembered by fingerprint */
    private async trustCertificate (profile: HostProfile, cert: FtpCertificate): Promise<boolean> {
        const where = `${profile.host}:${profile.port}`
        const same = (fp: unknown): boolean => typeof fp === 'string' && fp.replace(/[^0-9a-f]/gi, '').toUpperCase() === cert.fingerprint.replace(/:/g, '')
        // Pinned in settings (shared by a team, synced): trusted without a question
        const pinned = vscode.workspace.getConfiguration(CONFIG_SECTION).get<Record<string, unknown>>('ftp.trustedCertificates', {})
        if (cert.fingerprint && same(pinned[where])) {
            return true
        }
        const trusted = this.state.get<Record<string, string>>(TRUSTED_KEY, {})
        if (cert.fingerprint && trusted[where] === cert.fingerprint) {
            return true
        }
        const changed = !!trusted[where]
        const accept = changed ? t('Trust the new certificate') : t('Trust and connect')
        const detail = [
            t('Reason: {0}', cert.reason),
            t('Subject: {0}', cert.subject || '-'),
            t('Issuer: {0}', cert.issuer || '-'),
            t('Valid: {0} – {1}', cert.validFrom, cert.validTo),
            t('SHA-256 fingerprint: {0}', cert.fingerprint),
        ].join('\n')
        const message = changed
            ? t('The certificate of {0} has CHANGED since you trusted it. Someone may be intercepting the connection.', profile.name)
            : t('The FTPS certificate of {0} is not trusted by this computer (often a self-signed certificate).', profile.name)
        const pick = changed
            ? await vscode.window.showErrorMessage(message, { modal: true, detail }, accept)
            : await vscode.window.showWarningMessage(message, { modal: true, detail }, accept)
        if (pick !== accept) {
            this.logger.warn(`${profile.name}: FTPS certificate not trusted (${cert.reason}, ${cert.fingerprint})`)
            return false
        }
        await this.state.update(TRUSTED_KEY, { ...trusted, [where]: cert.fingerprint })
        this.logger.info(`${profile.name}: FTPS certificate trusted (${cert.fingerprint})`)
        return true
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
