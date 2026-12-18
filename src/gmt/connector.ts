/**
 * Connections to GMTerminal assets through the bastion (DARI-02).
 *
 * `prepare()` turns an account of an asset into a transient host profile: the bastion's SSH
 * endpoint (`GET /api/v1/self/connect`), the selector user name `user#account#assetId` and, when
 * the API token has `self.connect`, password authentication with a one-time connection token.
 *
 * The rest of Dari connects that profile like any other host. Two thin wrappers around what the
 * connection manager is given make the GMTerminal parts work without touching the SSH code:
 * - `wrapSecrets`: the "saved password" of a token host is a fresh one-time connection token,
 *   minted at the moment of each login (also reconnects) and never stored anywhere.
 * - `wrapUi`: the bastion's host key is checked against the keys GMTerminal lists (over the
 *   API's TLS connection) instead of asking the user to trust it on first use.
 *
 * Targets are remembered (no secrets) so remote folders and reconnects work after a reload.
 * No `vscode` import (integration tested with an in-process SSH server and a fake API).
 */
import { Emitter, Event } from '../core/event'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { hostPasswordKey, SecretStore } from '../config/secrets'
import { ConnectionUi, HostKeyDecision, HostKeyQuestion } from '../ssh/connection'
import { describeHostKey } from '../ssh/hostKey'
import { GmtAccount, GmtApiError, GmtClient, SCOPE_CONNECT } from './api'
import { buildGmtProfile, GmtServer, gmtProfileId } from './model'
import { StateStore } from './servers'

const TARGETS_KEY = 'dari.gmt.targets'
/** Remembered targets (the newest first); older ones are dropped */
const MAX_TARGETS = 100

/** Everything a transient host is rebuilt from (no secrets) */
export interface GmtTarget {
    serverId: string
    assetId: string
    assetName: string
    account: GmtAccount
    user: string
    host: string
    port: number
    useToken: boolean
    /** Bastion host keys GMTerminal listed (OpenSSH lines) */
    hostKeys: string[]
}

export interface GmtConnectorDeps {
    server: (id: string) => GmtServer | undefined
    token: (serverId: string) => Promise<string | undefined>
    client: (server: GmtServer, token: string) => GmtClient
    state: StateStore
    logger: Logger
}

/** The SHA256 fingerprints of OpenSSH public key lines (`type base64 [comment]`), by key type */
export function hostKeyFingerprints (lines: readonly string[]): { type: string, fingerprint: string }[] {
    const out: { type: string, fingerprint: string }[] = []
    for (const line of lines) {
        const [type, b64] = line.trim().split(/\s+/)
        if (!type || !b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
            continue
        }
        const info = describeHostKey(Buffer.from(b64, 'base64'))
        if (info.type === type) {
            out.push({ type, fingerprint: info.fingerprint })
        }
    }
    return out
}

export class GmtConnector {
    private readonly targets = new Map<string, GmtTarget>()
    private readonly changeEmitter = new Emitter<void>()
    /** Fires when targets are added or forgotten */
    readonly onDidChange: Event<void> = this.changeEmitter.event

    constructor (private readonly deps: GmtConnectorDeps) {
        for (const tg of deps.state.get<unknown[]>(TARGETS_KEY, [])) {
            const target = tg as GmtTarget
            if (target && typeof target.serverId === 'string' && typeof target.assetId === 'string' && target.account && typeof target.host === 'string') {
                this.targets.set(gmtProfileId(target.serverId, target.assetId, target.account.id), target)
            }
        }
    }

    /** The profile of a target, when its server is still registered (or is the one given) */
    profileOf (target: GmtTarget, known?: GmtServer): HostProfile | undefined {
        const server = known?.id === target.serverId ? known : this.deps.server(target.serverId)
        return server
            ? buildGmtProfile({ server, asset: { id: target.assetId, name: target.assetName }, account: target.account, user: target.user, host: target.host, port: target.port, useToken: target.useToken })
            : undefined
    }

    /** Profiles of the remembered targets whose server is still registered (put back on activation) */
    restoredProfiles (): HostProfile[] {
        return [...this.targets.values()].map(tg => this.profileOf(tg)).filter((p): p is HostProfile => !!p)
    }

    target (profileId: string): GmtTarget | undefined {
        return this.targets.get(profileId)
    }

    /** True for a host that connects through a GMTerminal bastion */
    isGmtProfile (profile: HostProfile): boolean {
        return this.targets.has(profile.id)
    }

    /**
     * Asks the server how to reach the bastion and who the token belongs to, and returns the host
     * profile for this account (not saved to the host list). Throws GmtApiError.
     */
    async prepare (server: GmtServer, asset: { id: string, name: string }, account: GmtAccount): Promise<HostProfile> {
        const client = await this.client(server)
        const [me, info] = await Promise.all([client.self(), client.connectInfo()])
        const useToken = me.scopes.includes(SCOPE_CONNECT)
        const target: GmtTarget = {
            serverId: server.id,
            assetId: asset.id,
            assetName: asset.name,
            account: { id: account.id, name: account.name, username: account.username },
            user: me.username,
            host: info.host ?? new URL(server.url).hostname,
            port: info.port,
            useToken,
            hostKeys: info.hostKeys,
        }
        const id = gmtProfileId(server.id, asset.id, account.id)
        this.targets.delete(id)
        this.targets.set(id, target)
        await this.persist()
        this.deps.logger.info(`GMTerminal: ${account.name}@${asset.name} through ${target.host}:${target.port}${useToken ? ' with one-time connection tokens' : ' (the token has no self.connect scope: GMTerminal asks for the login)'}`)
        this.changeEmitter.fire()
        return this.profileOf(target, server)!
    }

    /** Forgets the targets of a server (it was removed); returns their profile ids */
    async forgetServer (serverId: string): Promise<string[]> {
        const ids = [...this.targets.entries()].filter(([, tg]) => tg.serverId === serverId).map(([id]) => id)
        for (const id of ids) {
            this.targets.delete(id)
        }
        await this.persist()
        this.changeEmitter.fire()
        return ids
    }

    private async client (server: GmtServer): Promise<GmtClient> {
        const token = await this.deps.token(server.id)
        if (!token) {
            throw new GmtApiError('unauthorized', t('No API token is saved for {0}. Set the token first.', server.label))
        }
        return this.deps.client(server, token)
    }

    private async persist (): Promise<void> {
        // Newest last in the map; keep the newest MAX_TARGETS
        const all = [...this.targets.values()].slice(-MAX_TARGETS)
        await this.deps.state.update(TARGETS_KEY, all)
    }

    /** A fresh one-time connection token for a target; undefined when none can be had */
    private async mint (profile: HostProfile, target: GmtTarget): Promise<string | undefined> {
        const server = this.deps.server(target.serverId)
        if (!server) {
            return undefined
        }
        try {
            const client = await this.client(server)
            const issued = await client.issueConnectionToken({ assetId: target.assetId, accountId: target.account.id, ttlMinutes: 1, uses: 1 })
            if (issued.selector && issued.selector !== profile.user) {
                this.deps.logger.debug(`GMTerminal suggests the selector ${issued.selector} (using ${profile.user ?? ''})`)
            }
            this.deps.logger.info(`GMTerminal: issued a one-time connection token for ${profile.name}`)
            return issued.token
        } catch (e) {
            // The usual prompts follow (GMTerminal's own password / OTP / approval)
            this.deps.logger.warn(`GMTerminal: no connection token for ${profile.name}, falling back to the login prompts: ${errorMessage(e)}`)
            return undefined
        }
    }

    private targetForKey (key: string): { profile: HostProfile, target: GmtTarget } | undefined {
        for (const target of this.targets.values()) {
            if (!target.useToken) {
                continue
            }
            const profile = this.profileOf(target)
            if (profile?.user && hostPasswordKey(profile, profile.user) === key) {
                return { profile, target }
            }
        }
        return undefined
    }

    /**
     * The secret store for the connection manager: a token host's password is a connection token
     * minted for this login. Everything else (and a host whose token cannot be had) goes to `base`.
     */
    wrapSecrets (base: SecretStore): SecretStore {
        return {
            get: async key => {
                const hit = this.targetForKey(key)
                if (hit) {
                    const token = await this.mint(hit.profile, hit.target)
                    if (token !== undefined) {
                        return token
                    }
                }
                return base.get(key)
            },
            set: (key, value) => base.set(key, value),
            delete: key => base.delete(key),
        }
    }

    /**
     * The connection UI for the connection manager: the host key of a GMTerminal bastion is
     * checked against the keys the server listed; a key it does not list is rejected. Without a
     * list (an older server) the usual question is asked.
     */
    wrapUi (base: ConnectionUi): ConnectionUi {
        const wrapped: ConnectionUi = {
            askUsername: p => base.askUsername(p),
            askPassword: (p, user, retry) => base.askPassword(p, user, retry),
            askPassphrase: (p, keyPath, retry) => base.askPassphrase(p, keyPath, retry),
            offerToSave: (p, offer) => base.offerToSave(p, offer),
            askKeyboardInteractive: (p, name, instructions, prompts) => base.askKeyboardInteractive(p, name, instructions, prompts),
            confirmHostKey: (p, q) => this.confirmHostKey(base, p, q),
            confirmProxyCommand: (p, command) => base.confirmProxyCommand(p, command),
            showError: message => base.showError(message),
        }
        if (base.isProxyCommandApproved) {
            wrapped.isProxyCommandApproved = command => base.isProxyCommandApproved!(command)
        }
        if (base.confirmAlternativePort) {
            wrapped.confirmAlternativePort = (p, forward, port) => base.confirmAlternativePort!(p, forward, port)
        }
        if (base.confirmForgetPassword) {
            // A token host's "saved password" was a one-time token: nothing to forget
            wrapped.confirmForgetPassword = (p, q) => (this.target(p.id)?.useToken ? Promise.resolve(false) : base.confirmForgetPassword!(p, q))
        }
        return wrapped
    }

    private async confirmHostKey (base: ConnectionUi, p: HostProfile, q: HostKeyQuestion): Promise<HostKeyDecision> {
        const target = this.target(p.id)
        if (!target || q.status !== 'unknown') {
            return base.confirmHostKey(p, q)
        }
        const pinned = hostKeyFingerprints(target.hostKeys)
        if (!pinned.length) {
            return base.confirmHostKey(p, q)
        }
        if (pinned.some(k => k.type === q.keyType && k.fingerprint === q.fingerprint)) {
            this.deps.logger.info(`GMTerminal: bastion host key ${q.keyType} ${q.fingerprint} matches the key the server lists`)
            return 'once'
        }
        base.showError(t('The host key of the GMTerminal bastion {0}:{1} ({2} {3}) is not one the GMTerminal server lists. The connection was rejected.', p.host, p.port, q.keyType, q.fingerprint))
        return 'reject'
    }

    dispose (): void {
        this.changeEmitter.dispose()
    }
}
