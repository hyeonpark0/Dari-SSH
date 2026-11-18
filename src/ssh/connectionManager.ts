/**
 * Pool of SSH connections (Tabby: SSHMultiplexerService).
 * Terminals, the SFTP file system and port forwards acquire a reference; a connection closes
 * when the last reference is released (or on explicit disconnect).
 *
 * Jump hosts (CONN-02/03): each hop is itself a pooled connection, so two hosts behind the same
 * bastion share one bastion connection. A connection holds a reference on the hop it tunnels
 * through and releases it when it disconnects.
 */
import { Emitter, Event } from '../core/event'
import { Logger, prefixedLogger } from '../core/log'
import { HostProfile, isFtpHost } from '../config/profile'
import { t } from '../core/l10n'
import { ConnectionDeps, SshConnection } from './connection'
import { HostKeyInfo } from './hostKey'

export interface ConnectionManagerDeps extends Omit<ConnectionDeps, 'logger'> {
    /** Jump hosts for a profile, first hop first (throws for unknown hosts or cycles) */
    resolveJumpChain?: (profile: HostProfile) => HostProfile[]
}

export class ConnectionManager {
    private pooled = new Map<string, SshConnection>()
    private keys = new Map<SshConnection, string>()
    private unpooled = new Set<SshConnection>()
    private readonly changeEmitter = new Emitter<void>()

    /** Fires whenever any connection changes state, is added/removed, or its forwards change. */
    readonly onDidChange: Event<void> = this.changeEmitter.event

    constructor (
        private readonly deps: ConnectionManagerDeps,
        private readonly logger: Logger,
    ) { }

    private create (profile: HostProfile, via: SshConnection | undefined): SshConnection {
        const conn = new SshConnection(profile, { ...this.deps, logger: prefixedLogger(this.logger, profile.name) }, via)
        let released = false
        conn.onDidChangeState(state => {
            if (state === 'disconnected') {
                this.forget(conn)
                if (via && !released) {
                    released = true
                    via.unref()
                }
            }
            this.changeEmitter.fire()
        })
        conn.forwards.onDidChange(() => this.changeEmitter.fire())
        return conn
    }

    private forget (conn: SshConnection): void {
        const key = this.keys.get(conn)
        if (key !== undefined && this.pooled.get(key) === conn) {
            this.pooled.delete(key)
        }
        this.keys.delete(conn)
        this.unpooled.delete(conn)
    }

    /**
     * Returns `profile`'s connection with one reference taken (and `via`'s reference handed over
     * to it, or released if the connection already existed).
     */
    private acquireOne (profile: HostProfile, via: SshConnection | undefined, shared: boolean): SshConnection {
        if (!shared) {
            const conn = this.create(profile, via)
            this.unpooled.add(conn)
            conn.ref()
            return conn
        }
        const key = via ? `${profile.id}|via:${this.keys.get(via) ?? via.profile.id}` : profile.id
        let conn = this.pooled.get(key)
        if (conn && conn.state === 'disconnected') {
            this.pooled.delete(key)
            conn = undefined
        }
        if (conn) {
            via?.unref() // the existing connection already holds its own reference on the hop
        } else {
            conn = this.create(profile, via)
            this.pooled.set(key, conn)
            this.keys.set(conn, key)
            this.changeEmitter.fire()
        }
        conn.ref()
        return conn
    }

    /**
     * Returns a connection with one reference taken; call `unref()` when done.
     * `reuseConnection: false` profiles get a private connection per caller (jump hops are still shared).
     * Throws when the jump host chain cannot be resolved.
     */
    acquire (profile: HostProfile, opts: { shared?: boolean } = {}): SshConnection {
        if (isFtpHost(profile)) {
            // CONN-35: everything that needs SSH ends here for an FTP host, with a message that says why
            throw new Error(t('{0} is an FTP host: terminals, port forwarding and server tools need SSH. Open its files with "Open Remote Folder".', profile.name))
        }
        const chain = this.deps.resolveJumpChain?.(profile) ?? []
        let via: SshConnection | undefined
        for (const hop of chain) {
            via = this.acquireOne(hop, via, true)
        }
        return this.acquireOne(profile, via, opts.shared ?? profile.reuseConnection)
    }

    /**
     * The host key the server presents now (host key manager "re-check"): a private connection that
     * stops before authentication. Jump hosts are connected (and verified) as usual.
     */
    async probeHostKey (profile: HostProfile, preferAlgorithms?: string[]): Promise<HostKeyInfo> {
        const conn = this.acquire(profile, { shared: false })
        try {
            return await conn.probeHostKey(preferAlgorithms)
        } finally {
            conn.unref()
        }
    }

    /** The shared connection for a host (not jump-hop or private ones). */
    get (profileId: string): SshConnection | undefined {
        return [...this.pooled.values()].find(c => c.profile.id === profileId)
    }

    isConnected (profileId: string): boolean {
        return this.connections().some(c => c.profile.id === profileId && c.state === 'connected')
    }

    connections (): SshConnection[] {
        return [...this.pooled.values(), ...this.unpooled]
    }

    disconnect (profileId: string): void {
        for (const c of this.connections()) {
            if (c.profile.id === profileId) {
                c.disconnect()
            }
        }
    }

    disconnectAll (): void {
        for (const c of this.connections()) {
            c.disconnect()
        }
    }

    dispose (): void {
        this.disconnectAll()
        this.changeEmitter.dispose()
    }
}
