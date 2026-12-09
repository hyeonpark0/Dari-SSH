/**
 * `sftp://<hostId>/<absolute path>` FileSystemProvider (SFTP-01…16).
 * Remote files open in the normal VS Code editor; nothing is installed on the server.
 *
 * The URI authority is the host profile id — never a user name or password (SEC-04).
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { Logger } from '../core/log'
import { t } from '../core/l10n'
import { errorMessage, isCancelled, NeedsUserError, Semaphore, withTimeout } from '../core/util'
import { HostProfile, isFtpHost } from '../config/profile'
import type { FtpConnections } from '../ftp/ftpConnections'
import { ConnectionManager } from '../ssh/connectionManager'
import { SshConnection } from '../ssh/connection'
import * as ops from './sftpOps'
import { openRemoteFs, RemoteEntry, RemoteFs } from './remoteFs'
import { StatCache } from './statCache'
import { isListableName } from './safeNames'
import { probeSudo, SudoAuth, SudoError, SudoProblem, SudoRemoteFs, SudoSymlinkError } from './sudoFs'
import { diffListing, isBelow, Listing, listingOf, TrackedFolders, WatchExcludes } from './watchTracking'
import { ID_COMMAND, isWritable, parseIdOutput, RemoteIdentity } from './writable'

export const SFTP_SCHEME = 'sftp'

export function sftpUri (hostId: string, remotePath: string): vscode.Uri {
    return vscode.Uri.from({ scheme: SFTP_SCHEME, authority: hostId, path: posixPath.normalize('/' + remotePath) })
}

function remotePathOf (uri: vscode.Uri): string {
    return uri.path || '/'
}

function toFileType (s: ops.RemoteStat): vscode.FileType {
    const base = (k: ops.EntryKind | null | undefined): vscode.FileType =>
        k === 'directory' ? vscode.FileType.Directory : k === 'file' ? vscode.FileType.File : vscode.FileType.Unknown
    if (s.kind === 'symlink') {
        return vscode.FileType.SymbolicLink | (s.targetKind ? base(s.targetKind) : vscode.FileType.Unknown)
    }
    return base(s.kind)
}

/** The globs of `files.watcherExclude` that are turned on */
function configuredWatcherExcludes (uri: vscode.Uri): string[] {
    const map = vscode.workspace.getConfiguration('files', uri).get<Record<string, boolean>>('watcherExclude') ?? {}
    return Object.entries(map).filter(([, on]) => on === true).map(([glob]) => glob)
}

/** One event per type and URI (a folder can be both a recursive watch's root and below another) */
function dedupeEvents (events: vscode.FileChangeEvent[]): vscode.FileChangeEvent[] {
    const seen = new Set<string>()
    return events.filter(e => {
        const key = `${e.type} ${e.uri.toString()}`
        if (seen.has(key)) {
            return false
        }
        seen.add(key)
        return true
    })
}

interface Watcher {
    uri: vscode.Uri
    count: number
    busy: boolean
    /** size:mtime of a watched file */
    file?: string
    /** child name → kind:size:mtime of a watched directory */
    children?: Listing
    /** Recursive watch (an opened remote folder): also the folders below it that VS Code listed */
    below?: TrackedFolders
    excludes?: WatchExcludes
}

/** SFTP-37: how long after the window opens connections for reopened files stay quiet */
const QUIET_AFTER_START_MS = 30_000

export class SftpFileSystemProvider implements vscode.FileSystemProvider, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
    readonly onDidChangeFile = this.changeEmitter.event

    /** UI-35: fires with the host id when a connection the file system uses drops without being released */
    private readonly lostEmitter = new vscode.EventEmitter<string>()
    readonly onDidLoseConnection = this.lostEmitter.event

    /** One long-lived reference per host while the file system uses it (released on disconnect). */
    private readonly holds = new Map<string, SshConnection>()

    /**
     * SFTP-37: right after the window opens, VS Code reopens remote files and folders by itself.
     * Until then connections are quiet (no password or host key prompt: saved passwords, keys and
     * the agent still work); a host that needs the user gets one "Connect" notification instead.
     */
    private quietUntil = Date.now() + QUIET_AFTER_START_MS
    /** Hosts already offered to connect (once per window, until they connect) */
    private readonly offered = new Set<string>()

    constructor (
        private readonly resolveHost: (id: string) => HostProfile | undefined,
        private readonly manager: ConnectionManager,
        private readonly logger: Logger,
        /** CONN-35: FTP / FTPS hosts get their files from here instead of an SSH connection */
        readonly ftp?: FtpConnections,
    ) { }

    /** The profile of an FTP host that is connected now (watchers poll only those) */
    private connectedFtp (hostId: string): HostProfile | undefined {
        const profile = this.resolveHost(hostId)
        return profile && isFtpHost(profile) && this.ftp?.isConnected(hostId) ? profile : undefined
    }

    private connectionFor (profile: HostProfile): SshConnection {
        const held = this.holds.get(profile.id)
        if (held && held.state !== 'disconnected') {
            return held
        }
        const conn = this.manager.acquire(profile, { shared: true })
        this.holds.set(profile.id, conn)
        conn.onDidChangeState(state => {
            if (state === 'disconnected' && this.holds.get(profile.id) === conn) {
                // Still held: nobody asked for this disconnect (network, server restart, keepalive timeout)
                this.holds.delete(profile.id)
                this.caches.get(profile.id)?.clear()
                this.lostEmitter.fire(profile.id)
            }
        })
        return conn
    }

    /** SFTP-35: connections whose server has no SFTP subsystem; their files go through shell commands */
    private readonly shellOnly = new WeakSet<SshConnection>()
    private readonly shellHostIds = new Set<string>()

    /** Hosts whose files go through shell commands (for diagnostics) */
    shellModeCount (): number {
        return this.shellHostIds.size
    }

    /** File access for a connection: SFTP, or shell commands when the server has no SFTP */
    private async remoteFor (conn: SshConnection): Promise<RemoteFs> {
        const known = this.shellOnly.has(conn)
        const rfs = await openRemoteFs(conn, known)
        if (rfs.kind === 'shell' && !known) {
            this.shellOnly.add(conn)
            this.shellHostIds.add(conn.profile.id)
            this.logger.info(`${conn.profile.name}: no SFTP subsystem, using shell commands for files`)
            void vscode.window.showInformationMessage(t('SSH {0}: the server has no SFTP, so files are read and saved with shell commands (cat, mv). This works, but large folders are slower.', conn.profile.name))
        }
        return rfs
    }

    /** Connects on first use, e.g. a remote file still open after a window reload (SFTP-15). */
    private async remote (uri: vscode.Uri, options: { interactive?: boolean } = {}): Promise<RemoteFs> {
        const quiet = !options.interactive && Date.now() < this.quietUntil
        try {
            return await this.remoteNow(uri, quiet)
        } catch (e) {
            if (e instanceof NeedsUserError) {
                const profile = this.resolveHost(uri.authority)
                if (profile) {
                    this.offerToConnect(profile)
                }
                throw vscode.FileSystemError.Unavailable(t('{0} is not connected yet: connect to open its files', profile?.name ?? uri.authority))
            }
            throw e
        }
    }

    /** Test hook (E2E): reads after this are quiet for `ms`, as right after the window opened */
    quietFor (ms: number): void {
        this.quietUntil = Date.now() + ms
        this.offered.clear()
    }

    /**
     * SFTP-37: one notification for a host whose files VS Code tried to reopen; "Connect" connects
     * asking as usual and has VS Code read that host's open files and folders again.
     */
    private offerToConnect (profile: HostProfile): void {
        if (this.offered.has(profile.id)) {
            return
        }
        this.offered.add(profile.id)
        const connect = t('Connect')
        void vscode.window.showInformationMessage(
            t('{0}: remote files of this host were open. Connect to reopen them (a password may be needed).', profile.name),
            connect,
        ).then(async pick => {
            if (pick === connect) {
                await this.connectAndReopen(profile.id)
            }
        })
    }

    /** Connects to `hostId` (asking as usual), then has VS Code read its open files and folders again */
    async connectAndReopen (hostId: string): Promise<boolean> {
        try {
            await this.remote(sftpUri(hostId, '/'), { interactive: true })
        } catch (e) {
            this.logger.warn(`${hostId}: connect to reopen files failed: ${errorMessage(e)}`)
            this.offered.delete(hostId)
            return false
        }
        this.offered.delete(hostId)
        const open = new Map<string, vscode.Uri>()
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            if (folder.uri.scheme === 'sftp' && folder.uri.authority === hostId) {
                open.set(folder.uri.toString(), folder.uri)
            }
        }
        for (const tab of vscode.window.tabGroups.all.flatMap(g => g.tabs)) {
            const input = tab.input
            const uri = input instanceof vscode.TabInputText ? input.uri : input instanceof vscode.TabInputTextDiff ? input.modified : undefined
            if (uri?.scheme === 'sftp' && uri.authority === hostId) {
                open.set(uri.toString(), uri)
            }
        }
        if (open.size) {
            this.changeEmitter.fire([...open.values()].map(uri => ({ type: vscode.FileChangeType.Changed, uri })))
        }
        return true
    }

    private async remoteNow (uri: vscode.Uri, quiet: boolean): Promise<RemoteFs> {
        const profile = this.resolveHost(uri.authority)
        if (!profile) {
            throw vscode.FileSystemError.Unavailable(t('Unknown SSH host: {0} (it was removed from the host list or is a quick connect host)', uri.authority))
        }
        if (isFtpHost(profile)) {
            if (!this.ftp) {
                throw vscode.FileSystemError.Unavailable(profile.name)
            }
            try {
                return await this.ftp.remoteFs(profile, { quiet })
            } catch (e) {
                if (e instanceof NeedsUserError) {
                    throw e
                }
                if (isCancelled(e)) {
                    throw vscode.FileSystemError.Unavailable(t('{0}: connection cancelled', profile.name))
                }
                throw vscode.FileSystemError.Unavailable(`${profile.name}: ${errorMessage(e)}`)
            }
        }
        let conn: SshConnection
        try {
            conn = this.connectionFor(profile)
        } catch (e) {
            throw vscode.FileSystemError.Unavailable(`${profile.name}: ${errorMessage(e)}`)
        }
        if (conn.state !== 'connected') {
            try {
                await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: t('SSH: Connecting to {0}…', profile.name), cancellable: true },
                    (_progress, token) => {
                        const abort = new AbortController()
                        token.onCancellationRequested(() => abort.abort())
                        return conn.connect(abort.signal, { quiet })
                    },
                )
            } catch (e) {
                if (e instanceof NeedsUserError) {
                    throw e
                }
                if (isCancelled(e)) {
                    throw vscode.FileSystemError.Unavailable(t('{0}: connection cancelled', profile.name))
                }
                throw vscode.FileSystemError.Unavailable(`${profile.name}: ${errorMessage(e)}`)
            }
        }
        try {
            return await this.remoteFor(conn)
        } catch (e) {
            throw vscode.FileSystemError.Unavailable(`${profile.name}: ${errorMessage(e)}`)
        }
    }

    /** Runs an SFTP operation; retries once if the connection dropped meanwhile (SFTP-16). */
    /** SFTP-22: requests in flight per host (explorer + search can fire hundreds of stats at once) */
    private readonly limits = new Map<string, Semaphore>()
    static readonly MAX_CONCURRENT_REQUESTS = 16

    private run<T> (uri: vscode.Uri, op: (rfs: RemoteFs) => Promise<T>): Promise<T> {
        let limit = this.limits.get(uri.authority)
        if (!limit) {
            limit = new Semaphore(SftpFileSystemProvider.MAX_CONCURRENT_REQUESTS)
            this.limits.set(uri.authority, limit)
        }
        return limit.run(() => this.runUnlimited(uri, op))
    }

    private async runUnlimited<T> (uri: vscode.Uri, op: (rfs: RemoteFs) => Promise<T>): Promise<T> {
        let rfs = await this.remote(uri)
        try {
            return await this.withSudo(uri, rfs, op)
        } catch (e) {
            const code = ops.sftpErrorCode(e)
            const lost = code === ops.SFTP_STATUS.NO_CONNECTION || code === ops.SFTP_STATUS.CONNECTION_LOST ||
                /No response from server|not connected|channel/i.test(errorMessage(e))
            if (!lost) {
                throw this.mapError(e, uri)
            }
            this.logger.warn(`SFTP connection lost, retrying ${uri.toString()}`)
            rfs = await this.remote(uri)
            try {
                return await this.withSudo(uri, rfs, op)
            } catch (e2) {
                throw this.mapError(e2, uri)
            }
        }
    }

    // SFTP-36: sudo for files that need root, per host, until turned off or the window closes

    private readonly sudo = new Map<string, SudoAuth>()
    private readonly sudoEmitter = new vscode.EventEmitter<string>()
    /** sudo was turned on or off for a host (id) */
    readonly onDidChangeSudo = this.sudoEmitter.event
    private readonly deniedEmitter = new vscode.EventEmitter<vscode.Uri>()
    /** Saving a file failed for lack of permission on a host without sudo */
    readonly onDidDenyWrite = this.deniedEmitter.event

    sudoEnabled (hostId: string): boolean {
        return this.sudo.has(hostId)
    }

    sudoHosts (): string[] {
        return [...this.sudo.keys()]
    }

    /** Connects if needed and checks whether sudo works for files (passwordless, else with `password`) */
    async probeSudo (hostId: string, password?: string): Promise<{ ok: true, auth: SudoAuth } | { ok: false, problem: SudoProblem }> {
        await this.remote(sftpUri(hostId, '/'), { interactive: true })
        const conn = this.holds.get(hostId)
        if (!conn || conn.state !== 'connected') {
            throw vscode.FileSystemError.Unavailable(hostId)
        }
        return probeSudo(conn, password)
    }

    /** The login user of the host's connection (whose password sudo asks for) */
    loginUser (hostId: string): string | undefined {
        return this.holds.get(hostId)?.username
    }

    enableSudo (hostId: string, auth: SudoAuth): void {
        this.sudo.set(hostId, auth)
        this.sudoChanged(hostId)
    }

    disableSudo (hostId: string): void {
        if (this.sudo.delete(hostId)) {
            this.sudoChanged(hostId)
        }
    }

    /** Open editors of the host read their stat again: VS Code updates their read-only state */
    private sudoChanged (hostId: string): void {
        this.caches.get(hostId)?.clear()
        this.sudoEmitter.fire(hostId)
        const open = vscode.workspace.textDocuments
            .filter(d => d.uri.scheme === SFTP_SCHEME && d.uri.authority === hostId && !d.isDirty)
            .map(d => ({ type: vscode.FileChangeType.Changed, uri: d.uri }))
        if (open.length) {
            this.changeEmitter.fire(open)
        }
    }

    private static deniedCode (e: unknown): boolean {
        return ops.sftpErrorCode(e) === ops.SFTP_STATUS.PERMISSION_DENIED ||
            (e instanceof vscode.FileSystemError && e.code === 'NoPermissions')
    }

    /** Runs `op` as the login user; when that is refused and sudo is on for the host, again through sudo */
    private async withSudo<T> (uri: vscode.Uri, rfs: RemoteFs, op: (rfs: RemoteFs) => Promise<T>): Promise<T> {
        try {
            return await op(rfs)
        } catch (e) {
            const auth = this.sudo.get(uri.authority)
            const conn = this.holds.get(uri.authority)
            if (!auth || !conn || !SftpFileSystemProvider.deniedCode(e) || e instanceof SudoError) {
                throw e
            }
            try {
                return await op(new SudoRemoteFs(conn, auth))
            } catch (e2) {
                if (e2 instanceof SudoError && (e2.problem === 'wrong-password' || e2.problem === 'password' || e2.problem === 'denied')) {
                    // The password changed or sudo was taken away: stop using it for this host
                    this.logger.warn(`${uri.authority}: ${e2.message}, sudo for files turned off`)
                    this.disableSudo(uri.authority)
                }
                throw e2
            }
        }
    }

    private mapError (e: unknown, uri: vscode.Uri): Error {
        if (e instanceof vscode.FileSystemError) {
            return e
        }
        if (e instanceof SudoSymlinkError) {
            // SEC-28: the message names the link and its target
            return vscode.FileSystemError.NoPermissions(e.message)
        }
        if (e instanceof SudoError) {
            return vscode.FileSystemError.NoPermissions(`${remotePathOf(uri)}: ${e.message}`)
        }
        switch (ops.sftpErrorCode(e)) {
            case ops.SFTP_STATUS.NO_SUCH_FILE: return vscode.FileSystemError.FileNotFound(uri)
            case ops.SFTP_STATUS.PERMISSION_DENIED: return vscode.FileSystemError.NoPermissions(uri)
            case ops.SFTP_STATUS.FILE_ALREADY_EXISTS: return vscode.FileSystemError.FileExists(uri)
            case ops.SFTP_STATUS.NO_CONNECTION:
            case ops.SFTP_STATUS.CONNECTION_LOST: return vscode.FileSystemError.Unavailable(uri)
        }
        return new vscode.FileSystemError(`${errorMessage(e)} (${remotePathOf(uri)})`)
    }

    /**
     * SFTP-18: there is no change notification over SFTP (and nothing runs on the server), so poll.
     * Only polls while the host is connected — a watcher never triggers a reconnect or a password prompt.
     * Files: size/mtime. Directories: their children. A recursive watch (VS Code watches an opened
     * remote folder this way) also polls the folders below it that VS Code listed — the explorer
     * lists a folder when it is expanded — the most recent {@link MAX_TRACKED_FOLDERS}, outside the
     * watcher excludes (`files.watcherExclude`).
     */
    watch (uri: vscode.Uri, options?: { readonly recursive?: boolean, readonly excludes?: readonly string[] }): vscode.Disposable {
        const recursive = !!options?.recursive
        const key = `${recursive ? 'r' : 'n'} ${uri.toString()}`
        const existing = this.watchers.get(key)
        if (existing) {
            existing.count++
            return new vscode.Disposable(() => this.unwatch(key))
        }
        const w: Watcher = { uri, count: 1, busy: false }
        if (recursive) {
            w.below = new TrackedFolders(SftpFileSystemProvider.MAX_TRACKED_FOLDERS)
            // VS Code passes files.watcherExclude for an opened folder, not always for other watchers
            const given = options?.excludes ?? []
            w.excludes = new WatchExcludes(given.length ? given : configuredWatcherExcludes(uri))
        }
        this.watchers.set(key, w)
        this.ensurePollTimer()
        return new vscode.Disposable(() => this.unwatch(key))
    }

    /** Folders below one recursive watch that are polled besides its root */
    static readonly MAX_TRACKED_FOLDERS = 40
    /** Folder listings per recursive watch in flight during one poll */
    private static readonly POLL_CONCURRENCY = 4

    private readonly watchers = new Map<string, Watcher>()
    private pollTimer?: ReturnType<typeof setInterval>
    private pollSeconds = 0

    private unwatch (key: string): void {
        const w = this.watchers.get(key)
        if (w && --w.count <= 0) {
            this.watchers.delete(key)
        }
        if (!this.watchers.size && this.pollTimer) {
            clearInterval(this.pollTimer)
            this.pollTimer = undefined
        }
    }

    /** Re-reads the poll interval setting (seconds, 0 = off). */
    setPollInterval (seconds: number): void {
        if (seconds === this.pollSeconds) {
            return
        }
        this.pollSeconds = seconds
        if (this.pollTimer) {
            clearInterval(this.pollTimer)
            this.pollTimer = undefined
        }
        this.ensurePollTimer()
    }

    private ensurePollTimer (): void {
        if (this.pollTimer || this.pollSeconds <= 0 || !this.watchers.size) {
            return
        }
        this.pollTimer = setInterval(() => void this.pollAll(), this.pollSeconds * 1000)
    }

    /** For tests and diagnostics: the folders a recursive watch of `root` polls besides the root */
    trackedFolders (root: vscode.Uri): string[] {
        return this.watchers.get(`r ${root.toString()}`)?.below?.list() ?? []
    }

    /**
     * VS Code listed a folder (readDirectory): that listing is what the explorer shows now, so it is
     * the baseline of every watch that polls this folder, and a recursive watch above it starts
     * polling it.
     */
    private noteListing (uri: vscode.Uri, listing: Listing): void {
        const p = remotePathOf(uri)
        for (const w of this.watchers.values()) {
            if (w.uri.authority !== uri.authority) {
                continue
            }
            const root = remotePathOf(w.uri)
            if (root === p) {
                w.children = listing
            } else if (w.below && isBelow(root, p) && !w.excludes?.excludes(root, p)) {
                w.below.touch(p, listing)
            }
        }
    }

    /** Lists `dir` and compares with `before`; 'gone' when it no longer exists */
    private async pollFolder (rfs: RemoteFs, dirUri: vscode.Uri, before: Listing | undefined, events: vscode.FileChangeEvent[]): Promise<Listing | 'gone'> {
        let list: RemoteEntry[]
        try {
            list = await rfs.list(remotePathOf(dirUri))
        } catch (e) {
            const code = ops.sftpErrorCode(e)
            if (code === ops.SFTP_STATUS.NO_SUCH_FILE) {
                return 'gone'
            }
            throw e
        }
        const now = listingOf(list)
        if (before) {
            const diff = diffListing(before, now)
            const at = (name: string): vscode.Uri => vscode.Uri.joinPath(dirUri, name)
            events.push(
                ...diff.created.map(n => ({ type: vscode.FileChangeType.Created, uri: at(n) })),
                ...diff.changed.map(n => ({ type: vscode.FileChangeType.Changed, uri: at(n) })),
                ...diff.deleted.map(n => ({ type: vscode.FileChangeType.Deleted, uri: at(n) })),
            )
        }
        return now
    }

    private async pollAll (): Promise<void> {
        const events: vscode.FileChangeEvent[] = []
        await Promise.all([...this.watchers.values()].map(async w => {
            const conn = this.holds.get(w.uri.authority)
            const ftpHost = this.connectedFtp(w.uri.authority)
            if (w.busy || (!ftpHost && conn?.state !== 'connected')) {
                return
            }
            w.busy = true
            try {
                const rfs = ftpHost ? await this.ftp!.remoteFs(ftpHost) : await this.remoteFor(conn!)
                const p = remotePathOf(w.uri)
                let st: ops.RemoteStat | undefined
                try {
                    st = await rfs.stat(p)
                } catch (e) {
                    if (ops.sftpErrorCode(e) === ops.SFTP_STATUS.NO_SUCH_FILE) {
                        if (w.file || w.children) {
                            events.push({ type: vscode.FileChangeType.Deleted, uri: w.uri })
                        }
                        w.file = undefined
                        w.children = undefined
                        w.below?.remove(p)
                        return
                    }
                    throw e
                }
                const isDir = st.kind === 'directory' || st.targetKind === 'directory'
                if (!isDir) {
                    const sig = `${st.size}:${st.mtimeMs}`
                    if (w.file !== undefined && w.file !== sig) {
                        events.push({ type: vscode.FileChangeType.Changed, uri: w.uri })
                    }
                    w.file = sig
                    return
                }
                const now = await this.pollFolder(rfs, w.uri, w.children, events)
                w.children = now === 'gone' ? undefined : now
                const below = w.below
                if (below?.size) {
                    const limit = new Semaphore(SftpFileSystemProvider.POLL_CONCURRENCY)
                    await Promise.all(below.list().map(dir => limit.run(async () => {
                        if (!below.has(dir)) {
                            return // removed with a parent that is gone
                        }
                        try {
                            const listed = await this.pollFolder(rfs, w.uri.with({ path: dir }), below.baseline(dir), events)
                            if (listed === 'gone') {
                                // the parent's listing reports the deletion (when it is polled)
                                below.remove(dir)
                            } else {
                                below.setBaseline(dir, listed)
                            }
                        } catch (e) {
                            this.logger.debug(`watch poll failed for ${dir} on ${w.uri.authority}: ${errorMessage(e)}`)
                        }
                    })))
                }
            } catch (e) {
                this.logger.debug(`watch poll failed for ${w.uri.toString()}: ${errorMessage(e)}`)
            } finally {
                w.busy = false
            }
        }))
        if (events.length) {
            for (const e of events) {
                this.caches.get(e.uri.authority)?.invalidate(remotePathOf(e.uri))
            }
            this.changeEmitter.fire(dedupeEvents(events))
        }
    }

    /** After our own change, refresh watcher baselines so the next poll doesn't report it again. */
    private forgetBaselines (uri: vscode.Uri): void {
        this.caches.get(uri.authority)?.invalidate(remotePathOf(uri))
        const p = remotePathOf(uri)
        const parent = posixPath.dirname(p)
        for (const w of this.watchers.values()) {
            if (w.uri.authority !== uri.authority) {
                continue
            }
            const root = remotePathOf(w.uri)
            if (root === p || root === parent) {
                w.file = undefined
                w.children = undefined
            }
            w.below?.forget(p)
            w.below?.forget(parent)
        }
    }

    /** SFTP-17: per-host stat / listing cache; 0 turns it off */
    private readonly caches = new Map<string, StatCache<ops.RemoteStat>>()
    private cacheMs = 3000

    setCacheSeconds (seconds: number): void {
        this.cacheMs = Math.max(0, seconds) * 1000
        for (const c of this.caches.values()) {
            c.ttlMs = this.cacheMs
            c.clear()
        }
    }

    private cacheFor (hostId: string): StatCache<ops.RemoteStat> {
        let c = this.caches.get(hostId)
        if (!c) {
            c = new StatCache<ops.RemoteStat>(this.cacheMs)
            this.caches.set(hostId, c)
        }
        return c
    }

    /**
     * Files open in an editor are always stat'ed on the server: VS Code compares that mtime before
     * saving, and a cached value could hide a change made on the server (SFTP-19).
     */
    private isOpenInEditor (uri: vscode.Uri): boolean {
        const key = uri.toString()
        return vscode.workspace.textDocuments.some(d => d.uri.toString() === key)
    }

    /** SFTP-14: the remote user's uid/gids, looked up once per connection (`id`). */
    private readonly identities = new WeakMap<SshConnection, Promise<RemoteIdentity | undefined>>()

    private identity (hostId: string): Promise<RemoteIdentity | undefined> {
        const conn = this.holds.get(hostId)
        if (!conn || conn.state !== 'connected') {
            return Promise.resolve(undefined)
        }
        let who = this.identities.get(conn)
        if (!who) {
            who = withTimeout(conn.exec(ID_COMMAND, { maxBytes: 4096 }), 5000)
                .then(r => (r.code === 0 ? parseIdOutput(r.stdout.toString('utf8')) : undefined))
                .catch(e => {
                    this.logger.debug(`id lookup failed on ${hostId}: ${errorMessage(e)}`)
                    return undefined
                })
            this.identities.set(conn, who)
        }
        return who
    }

    private async toFileStat (uri: vscode.Uri, s: ops.RemoteStat): Promise<vscode.FileStat> {
        const type = toFileType(s)
        const stat: vscode.FileStat = { type, size: s.size, mtime: s.mtimeMs, ctime: s.mtimeMs }
        if (!(type & vscode.FileType.Directory) && !this.sudo.has(uri.authority) && !isWritable(s, await this.identity(uri.authority))) {
            stat.permissions = vscode.FilePermission.Readonly
        }
        return stat
    }

    async stat (uri: vscode.Uri): Promise<vscode.FileStat> {
        const p = remotePathOf(uri)
        const cache = this.cacheFor(uri.authority)
        let s = this.isOpenInEditor(uri) ? undefined : cache.getStat(p)
        if (!s) {
            s = await this.run(uri, rfs => rfs.stat(p))
            cache.setStat(p, s)
        }
        return this.toFileStat(uri, s)
    }

    /**
     * Always asks the server: the explorer's Refresh and an expanded folder must show what is there
     * now. The listing still fills the stat cache, so the stat of every child that VS Code asks for
     * right after it is answered from memory (SFTP-17).
     */
    async readDirectory (uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        const p = remotePathOf(uri)
        const all = await this.run(uri, rfs => rfs.list(p))
        // SEC-18: a name that would be a path on this PC is never listed (and so never downloaded)
        const list = all.filter(e => isListableName(e.name))
        if (list.length < all.length) {
            this.logger.warn(`${uri.authority}:${p}: left out ${all.length - list.length} entr(ies) whose names would be paths on this PC: ${all.filter(e => !isListableName(e.name)).map(e => JSON.stringify(e.name)).join(', ')}`)
        }
        this.cacheFor(uri.authority).setDir(p, list.map(e => [e.name, e.stat]))
        this.noteListing(uri, listingOf(list))
        return list.map(e => [e.name, toFileType(e.stat)])
    }

    /** Files above this size ask before being loaded into memory (SFTP-20). 0 = never ask. */
    largeFileBytes = 50 * 1024 * 1024
    private approvedLarge = new Set<string>()

    async readFile (uri: vscode.Uri): Promise<Uint8Array> {
        const p = remotePathOf(uri)
        if (this.largeFileBytes > 0 && !this.approvedLarge.has(uri.toString())) {
            const st = await this.run(uri, rfs => rfs.stat(p))
            if (st.size > this.largeFileBytes) {
                const open = t('Open')
                const pick = await vscode.window.showWarningMessage(
                    t('{0} is a large file ({1} MB). The whole file will be downloaded to open it.', posixPath.basename(p), (st.size / 1024 / 1024).toFixed(1)),
                    { modal: true, detail: t('You can change the threshold with the dari.sftp.largeFileWarningMB setting.') },
                    open,
                )
                if (pick !== open) {
                    throw vscode.FileSystemError.Unavailable(t('{0}: opening the large file was cancelled', p))
                }
                this.approvedLarge.add(uri.toString())
            }
        }
        return this.run(uri, rfs => rfs.readFile(p))
    }

    /** Permission bits (mode & 0o7777) of a remote file. */
    async permissions (uri: vscode.Uri): Promise<number> {
        return (await this.run(uri, rfs => rfs.stat(remotePathOf(uri)))).permissions
    }

    /** SFTP-29: chmod */
    async chmod (uri: vscode.Uri, mode: number): Promise<void> {
        await this.run(uri, rfs => rfs.chmod(remotePathOf(uri), mode))
        this.forgetBaselines(uri)
        this.changeEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }])
    }

    async writeFile (uri: vscode.Uri, content: Uint8Array, options: { create: boolean, overwrite: boolean }): Promise<void> {
        try {
            await this.write(uri, content, options)
        } catch (e) {
            if (e instanceof vscode.FileSystemError && e.code === 'NoPermissions' && !this.sudo.has(uri.authority)) {
                this.deniedEmitter.fire(uri)
            }
            throw e
        }
    }

    private async write (uri: vscode.Uri, content: Uint8Array, options: { create: boolean, overwrite: boolean }): Promise<void> {
        const p = remotePathOf(uri)
        await this.run(uri, async rfs => {
            const exists = await rfs.exists(p)
            if (!exists && !options.create) {
                throw vscode.FileSystemError.FileNotFound(uri)
            }
            if (exists && options.create && !options.overwrite) {
                throw vscode.FileSystemError.FileExists(uri)
            }
            if (exists && (await rfs.stat(p)).kind === 'directory') {
                throw vscode.FileSystemError.FileIsADirectory(uri)
            }
            const how = await rfs.writeFile(p, content)
            if (how === 'in-place' && rfs.kind !== 'sudo') {
                this.logger.info(`${uri.authority}:${p} — no write permission on the folder, saved directly into the file`)
            }
            this.forgetBaselines(uri)
            this.changeEmitter.fire([{ type: exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }])
        })
    }

    async createDirectory (uri: vscode.Uri): Promise<void> {
        await this.run(uri, rfs => rfs.mkdir(remotePathOf(uri)))
        this.forgetBaselines(uri)
        this.changeEmitter.fire([{ type: vscode.FileChangeType.Created, uri }])
    }

    async delete (uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        await this.run(uri, rfs => rfs.remove(remotePathOf(uri), options.recursive))
        this.forgetBaselines(uri)
        this.changeEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }])
    }

    /** Removed by a command on the server (not through this provider): drop cached listings, tell the explorer */
    notifyDeleted (uri: vscode.Uri): void {
        this.forgetBaselines(uri)
        this.changeEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }])
    }

    /** Created or changed by a command on the server (e.g. a tar upload): drop cached listings, tell the explorer */
    notifyChanged (uri: vscode.Uri, created: boolean): void {
        this.forgetBaselines(uri)
        const parent = uri.with({ path: posixPath.dirname(uri.path) })
        this.changeEmitter.fire([
            { type: created ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed, uri },
            { type: vscode.FileChangeType.Changed, uri: parent },
        ])
    }

    async rename (oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        if (oldUri.authority !== newUri.authority) {
            throw vscode.FileSystemError.NoPermissions(t('Moving between different hosts is not supported'))
        }
        const from = remotePathOf(oldUri)
        const to = remotePathOf(newUri)
        await this.run(oldUri, async rfs => {
            if (await rfs.exists(to)) {
                if (!options.overwrite) {
                    throw vscode.FileSystemError.FileExists(newUri)
                }
                await rfs.rename(from, to, true)
            } else {
                await rfs.rename(from, to, false)
            }
        })
        this.forgetBaselines(oldUri)
        this.forgetBaselines(newUri)
        this.changeEmitter.fire([
            { type: vscode.FileChangeType.Deleted, uri: oldUri },
            { type: vscode.FileChangeType.Created, uri: newUri },
        ])
    }

    /** Home directory (realpath of "."), used as the default for "Open Remote Folder". */
    async homeDirectory (hostId: string): Promise<string> {
        const uri = sftpUri(hostId, '/')
        return this.run(uri, rfs => rfs.realpath('.'))
    }

    /**
     * Connects again after a lost connection and tells VS Code to re-read everything of that host
     * (explorer folders, open editors).
     */
    async reconnect (hostId: string, roots: vscode.Uri[]): Promise<void> {
        await this.remote(sftpUri(hostId, '/'), { interactive: true })
        this.changeEmitter.fire(roots.map(uri => ({ type: vscode.FileChangeType.Changed, uri })))
    }

    /** Drops the file system's hold on a host (explicit disconnect). */
    release (hostId: string): void {
        // An explicit disconnect also ends sudo for its files (a lost connection does not)
        this.disableSudo(hostId)
        this.caches.get(hostId)?.clear()
        this.ftp?.disconnect(hostId)
        const conn = this.holds.get(hostId)
        if (conn) {
            this.holds.delete(hostId)
            conn.unref()
        }
    }

    releaseAll (): void {
        for (const id of [...this.holds.keys()]) {
            this.release(id)
        }
    }

    dispose (): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer)
        }
        this.releaseAll()
        this.changeEmitter.dispose()
        this.lostEmitter.dispose()
        this.sudoEmitter.dispose()
        this.deniedEmitter.dispose()
    }
}
