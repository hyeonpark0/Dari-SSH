/**
 * Port forwards over one SSH connection (FWD-01…13).
 * Mirrors Tabby's ForwardedPort + SSHSession.addPortForward, on ssh2 and Node `net`.
 *
 *   local   — listen on this PC, connect from the server to target   (ssh -L)
 *   remote  — the server listens, connect from this PC to target      (ssh -R)
 *   dynamic — SOCKS5 proxy on this PC, connections exit at the server (ssh -D)
 */
import { createServer, connect as netConnect, Server, Socket } from 'net'
import type { SshConnection } from '../ssh/connection'
import { Emitter, Event } from '../core/event'
import { Logger } from '../core/log'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { describeForward, ForwardSpec } from './spec'
import { handleSocks5Connection, pipeBoth } from './socks'

export type ForwardState = 'starting' | 'active' | 'error'

export interface ActiveForward {
    id: number
    spec: ForwardSpec
    state: ForwardState
    error?: string
    /** Port actually listened on (differs from spec.bindPort when it was 0) */
    actualPort?: number
    /** Open connections right now */
    connections: number
    /** Started automatically from the host's settings */
    fromProfile: boolean
}

interface Entry {
    info: ActiveForward
    server?: Server
    sockets: Set<Socket>
}

export class ForwardManager {
    private entries = new Map<number, Entry>()
    private nextId = 1
    private readonly changeEmitter = new Emitter<void>()
    readonly onDidChange: Event<void> = this.changeEmitter.event

    constructor (
        private readonly conn: SshConnection,
        private readonly logger: Logger,
        private readonly showError: (message: string) => void,
        private readonly confirmAlternativePort: (forward: string, port: number) => Promise<boolean> = () => Promise.resolve(false),
    ) {
        conn.onTcpConnection(ev => this.handleRemoteConnection(ev.info.destIP, ev.info.destPort, ev.accept, ev.reject))
    }

    list (): ActiveForward[] {
        return [...this.entries.values()].map(e => ({ ...e.info }))
    }

    private changed (): void {
        this.changeEmitter.fire()
    }

    /** Starts the host's configured forwards; failures are reported, not thrown (FWD-06). */
    async startProfileForwards (): Promise<void> {
        for (const spec of this.conn.profile.forwards) {
            try {
                await this.startWithFallback(spec, true)
            } catch (e) {
                this.showError(t('SSH {0}: port forwarding failed — {1}: {2}', this.conn.profile.name, describeForward(spec), errorMessage(e)))
            }
        }
    }

    /**
     * FWD-09: like start(), but when the local port is taken, offers the next free port
     * (the setting itself is not changed).
     */
    async startWithFallback (spec: ForwardSpec, fromProfile = false): Promise<ActiveForward> {
        try {
            return await this.start(spec, fromProfile)
        } catch (e) {
            if (!isPortInUse(e) || spec.type === 'remote' || spec.bindPort === 0) {
                throw e
            }
            const free = await findFreePort(spec.bindHost, spec.bindPort + 1)
            if (free === undefined || !await this.confirmAlternativePort(describeForward(spec), free)) {
                throw e
            }
            return this.start({ ...spec, bindPort: free }, fromProfile)
        }
    }

    async start (spec: ForwardSpec, fromProfile = false): Promise<ActiveForward> {
        const entry: Entry = {
            info: { id: this.nextId++, spec, state: 'starting', connections: 0, fromProfile },
            sockets: new Set(),
        }
        this.entries.set(entry.info.id, entry)
        this.changed()
        try {
            if (spec.type === 'remote') {
                entry.info.actualPort = await this.conn.forwardIn(spec.bindHost, spec.bindPort)
            } else {
                entry.server = spec.type === 'local' ? this.localServer(entry) : this.socksServer(entry)
                entry.info.actualPort = await listen(entry.server, spec.bindHost, spec.bindPort)
            }
            entry.info.state = 'active'
            this.logger.info(`forward started: ${describeForward(spec, entry.info.actualPort)}`)
            this.changed()
            return { ...entry.info }
        } catch (e) {
            entry.server?.close()
            this.entries.delete(entry.info.id)
            this.changed()
            throw new Error(friendlyListenError(e, spec), { cause: e })
        }
    }

    async stop (id: number): Promise<void> {
        const entry = this.entries.get(id)
        if (!entry) {
            return
        }
        this.entries.delete(id)
        entry.server?.close()
        for (const s of entry.sockets) {
            s.destroy()
        }
        if (entry.info.spec.type === 'remote' && entry.info.actualPort !== undefined) {
            await this.conn.unforwardIn(entry.info.spec.bindHost, entry.info.actualPort).catch(e => {
                this.logger.warn(`unforwardIn failed: ${errorMessage(e)}`)
            })
        }
        this.logger.info(`forward stopped: ${describeForward(entry.info.spec, entry.info.actualPort)}`)
        this.changed()
    }

    /** Closes local listeners; remote forwards end with the connection (FWD-13). */
    stopAll (): void {
        if (!this.entries.size) {
            return
        }
        for (const entry of this.entries.values()) {
            entry.server?.close()
            for (const s of entry.sockets) {
                s.destroy()
            }
        }
        this.entries.clear()
        this.changed()
    }

    private track (entry: Entry, sock: Socket, closed: Promise<void>): void {
        entry.sockets.add(sock)
        entry.info.connections++
        this.changed()
        void closed.then(() => {
            entry.sockets.delete(sock)
            entry.info.connections = Math.max(0, entry.info.connections - 1)
            this.changed()
        })
    }

    private localServer (entry: Entry): Server {
        const { targetHost, targetPort } = entry.info.spec
        return createServer(sock => {
            sock.on('error', () => sock.destroy())
            sock.pause()
            this.conn.forwardOut(targetHost, targetPort, sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0).then(channel => {
                this.track(entry, sock, new Promise<void>(resolve => pipeBoth(sock, channel, resolve)))
                sock.resume()
            }, e => {
                this.logger.warn(`local forward: server refused ${targetHost}:${targetPort}: ${errorMessage(e)}`)
                sock.destroy()
            })
        })
    }

    private socksServer (entry: Entry): Server {
        return createServer(sock => {
            handleSocks5Connection(
                sock,
                (host, port) => this.conn.forwardOut(host, port, sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0),
                closed => this.track(entry, sock, closed),
            )
        })
    }

    private handleRemoteConnection (destIP: string, destPort: number, accept: () => import('ssh2').ClientChannel, reject: () => void): void {
        const entry = [...this.entries.values()].find(e =>
            e.info.spec.type === 'remote' && e.info.state === 'active' && e.info.actualPort === destPort)
        if (!entry) {
            // Tabby: reject connections for ports we did not ask for
            this.logger.warn(`rejected remote forwarded connection for unknown port ${destIP}:${destPort}`)
            reject()
            return
        }
        const { targetHost, targetPort } = entry.info.spec
        const sock = netConnect(targetPort, targetHost)
        sock.once('connect', () => {
            const channel = accept()
            this.track(entry, sock, new Promise<void>(resolve => pipeBoth(sock, channel, resolve)))
        })
        sock.once('error', e => {
            this.logger.warn(`remote forward: cannot reach ${targetHost}:${targetPort}: ${e.message}`)
            reject()
        })
    }
}

function listen (server: Server, host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
            server.off('error', reject)
            const addr = server.address()
            resolve(typeof addr === 'object' && addr ? addr.port : port)
        })
    })
}

/** The error start() throws when the local port is taken */
export function isPortInUse (e: unknown): boolean {
    const cause = (e as { cause?: unknown })?.cause
    return (e as NodeJS.ErrnoException)?.code === 'EADDRINUSE' || (cause as NodeJS.ErrnoException)?.code === 'EADDRINUSE'
}

/** First port from `from` (up to `tries` ports) that can be listened on at `host`; else one the OS picks. */
export async function findFreePort (host: string, from: number, tries = 20): Promise<number | undefined> {
    const attempt = async (port: number): Promise<number | undefined> => {
        const server = createServer()
        try {
            return await listen(server, host, port)
        } catch {
            return undefined
        } finally {
            server.close()
        }
    }
    for (let port = from; port < from + tries && port <= 65535; port++) {
        const ok = await attempt(port)
        if (ok !== undefined) {
            return ok
        }
    }
    return attempt(0)
}

function friendlyListenError (e: unknown, spec: ForwardSpec): string {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'EADDRINUSE') {
        return t('Port {0}:{1} is already in use by another program', spec.bindHost, spec.bindPort)
    }
    if (code === 'EACCES') {
        return t('No permission to open port {0}:{1} (ports below 1024 require administrator privileges)', spec.bindHost, spec.bindPort)
    }
    if (code === 'EADDRNOTAVAIL') {
        return t('Address {0} is not available on this PC', spec.bindHost)
    }
    if (spec.type === 'remote') {
        return t('The server refused to forward port {0}:{1} ({2}). Check the AllowTcpForwarding / GatewayPorts settings of sshd', spec.bindHost, spec.bindPort, errorMessage(e))
    }
    return errorMessage(e)
}
