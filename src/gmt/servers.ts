/**
 * Registered GMTerminal servers (DARI-01): the list (id, label, URL) lives in the extension's
 * global state, each API token in SecretStorage (the OS keychain) under `dari:gmt:token:<id>`.
 * Nothing about GMTerminal goes into settings.json. No `vscode` import (unit tested).
 */
import { randomBytes } from 'crypto'
import { Emitter, Event } from '../core/event'
import { SecretStore } from '../config/secrets'
import { normalizeServerUrl } from './api'
import { GmtServer, matchServer, serverLabel } from './model'

const LIST_KEY = 'dari.gmt.servers'

/** The part of vscode.Memento the registry uses */
export interface StateStore {
    get<T>(key: string, fallback: T): T
    update(key: string, value: unknown): PromiseLike<void>
}

export function gmtTokenKey (serverId: string): string {
    return `dari:gmt:token:${serverId}`
}

function isServer (v: unknown): v is GmtServer {
    const s = v as GmtServer | null
    return !!s && typeof s === 'object' && typeof s.id === 'string' && typeof s.url === 'string' && typeof s.label === 'string'
}

export class GmtServerStore {
    private readonly changeEmitter = new Emitter<void>()
    readonly onDidChange: Event<void> = this.changeEmitter.event

    /**
     * The list as this window last wrote it, read from the global state once. Not read back on
     * every call: VS Code echoes each global state write to the extension host and replaces the
     * whole state with that snapshot, so right after two quick writes it can briefly hand back
     * the older one, and a server registered a moment ago would be missing.
     */
    private servers: GmtServer[]

    constructor (private readonly state: StateStore, private readonly secrets: SecretStore) {
        this.servers = state.get<unknown[]>(LIST_KEY, []).filter(isServer)
    }

    list (): GmtServer[] {
        return [...this.servers]
    }

    private async write (servers: GmtServer[]): Promise<void> {
        this.servers = servers
        await this.state.update(LIST_KEY, servers)
    }

    get (id: string): GmtServer | undefined {
        return this.list().find(s => s.id === id)
    }

    byUrl (url: string): GmtServer | undefined {
        return matchServer(this.list(), url)
    }

    async token (id: string): Promise<string | undefined> {
        return this.secrets.get(gmtTokenKey(id))
    }

    /**
     * Registers a server (or replaces the token of the one with the same URL). Throws for an
     * address that is not an http(s) URL.
     */
    async add (url: string, token: string, label?: string): Promise<GmtServer> {
        const canonical = normalizeServerUrl(url)
        if (!canonical) {
            throw new Error(`invalid server URL: ${url}`)
        }
        const existing = this.byUrl(canonical)
        const server: GmtServer = existing
            ? { ...existing, ...(label ? { label } : {}) }
            : { id: randomBytes(6).toString('hex'), label: label?.trim() || serverLabel(canonical), url: canonical }
        // Token first: a listed server without a token would show "no token" for a moment
        await this.secrets.set(gmtTokenKey(server.id), token)
        await this.write([...this.list().filter(s => s.id !== server.id), server])
        this.changeEmitter.fire()
        return server
    }

    async setToken (id: string, token: string): Promise<void> {
        await this.secrets.set(gmtTokenKey(id), token)
        this.changeEmitter.fire()
    }

    async rename (id: string, label: string): Promise<void> {
        await this.write(this.list().map(s => (s.id === id ? { ...s, label } : s)))
        this.changeEmitter.fire()
    }

    /** Forgets the server and deletes its token from the keychain */
    async remove (id: string): Promise<void> {
        await this.write(this.list().filter(s => s.id !== id))
        await this.secrets.delete(gmtTokenKey(id))
        this.changeEmitter.fire()
    }

    dispose (): void {
        this.changeEmitter.dispose()
    }
}
