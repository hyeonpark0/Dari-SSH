import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { Logger } from './core/log'
import { setTranslator } from './core/l10n'
import { CONFIG_SECTION, defaultKnownHostsPath, ProfileStore } from './config/profileStore'
import { SecretStore } from './config/secrets'
import { migrateLegacySettings } from './config/legacyMigration'
import { ConnectionManager } from './ssh/connectionManager'
import { KnownHostsStore } from './ssh/knownHosts'
import { clientId } from './ssh/clientId'
import { SFTP_SCHEME, SftpFileSystemProvider } from './sftp/sftpFileSystem'
import { FtpConnections, FtpDialogHook } from './ftp/ftpConnections'
import { PIN_FILE_NAME } from './ftp/ftpPinFile'
import { registerCommands } from './ui/commands'
import { HostNode, HostTreeProvider } from './ui/hostTree'
import { HostStatusMonitor } from './ui/hostListStatus'
import { openSshTerminal, sshPtyFor } from './terminal/sshPty'
import { VscodeConnectionUi } from './ui/prompts'
import { ConnectionHolds, RecentHosts } from './ui/common'
import { registerTerminalProfile, trackActiveTerminal } from './ui/terminalCommands'
import { createConnectionStatus } from './ui/statusBar'
import { createLogStatus } from './ui/terminalLogging'
import { createServerStatusBar } from './ui/serverStatusBar'
import { watchSaves } from './ui/sync'
import { watchLostConnections } from './ui/connectionLost'
import { setupTerminalSessions } from './ui/terminalSession'
import { initCommandHistory } from './ui/terminalSuggest'
import { HostDragAndDrop } from './ui/hostMove'
import { SnippetTreeProvider } from './ui/snippetView'
import { registerFileSystemSafely, warnAboutOldExtension } from './ui/conflicts'
import { LogRing } from './core/diagnostics'
import { registerDiagnosticsCommands } from './ui/diagnostics'
import { registrar } from './ui/commands'
import { HostEditorTestOptions, messageHostEditor } from './ui/hostEditor'
import { messageHostDetails, registerHostDetails } from './ui/hostDetails'
import { registerAgent, stopAgentServer } from './ui/agent'
import { createAgentTools } from './ui/agentTools'
import { AgentPolicyService, agentPolicyTestHooks, createAgentPolicy } from './ui/agentPolicy'
import { GmtClient } from './gmt/api'
import { GmtServer } from './gmt/model'
import { GmtServerStore } from './gmt/servers'
import { GmtConnector } from './gmt/connector'
import { GmtController, GmtDialogHook, GmtItem, registerGmtCommands } from './ui/gmtView'
import { GmtUriOutcome, handleGmtUri, registerGmtUriHandler } from './ui/gmtUri'

const KNOWN_HOSTS_FALLBACK_KEY = 'knownHostsFallback'

let manager: ConnectionManager | undefined
let fileSystem: SftpFileSystemProvider | undefined

/** Public API returned from activate() — used by the E2E tests and available to other extensions. */
export interface DariApi {
    /** Opens an SSH terminal for a host id from the host list; undefined if the id is unknown. */
    openTerminal(hostId: string): vscode.Terminal | undefined
    /** The host list item of a host id (as the sidebar shows it); undefined if the id is unknown. */
    hostTreeItem(hostId: string): vscode.TreeItem | undefined
    /** The group rows of my hosts in the host list, empty groups included (only in extension tests) */
    hostTreeGroups?(): { path: string, item: vscode.TreeItem }[]
    /** Folders below a watched remote folder that the change poller also lists (only in extension tests) */
    trackedFolders?(root: vscode.Uri): string[]
    /**
     * What an SSH terminal writes to the screen, escape sequences included; undefined for other terminals.
     * Only in extension tests: VS Code keeps terminal output away from other extensions, so this does too.
     */
    terminalOutput?(terminal: vscode.Terminal, listener: (data: string) => void): vscode.Disposable | undefined
    /**
     * SEC-14: hands a message to the open host editor of a host as its page would, returns the answers.
     * Only in extension tests: it can read a saved password, so other extensions never get it.
     */
    hostEditorMessage?(hostId: string, message: { type: string, [key: string]: unknown }, options?: HostEditorTestOptions): Promise<unknown[]>
    /**
     * UI-41: hands a message to the connection details view as its page would; returns the shown host,
     * the view id and the answers. Only in extension tests: it can read a saved password.
     */
    hostDetailsMessage?(message: unknown): Promise<{ hostId: string | undefined, viewId: string | undefined, replies: unknown[] }>
    /** SEC-29: answers the FTPS certificate dialogs instead of showing them; undefined shows them again (only in extension tests) */
    ftpCertificateDialogs?(hook: FtpDialogHook | undefined): void
    /** SEC-29: the FTPS fingerprints trusted in a dialog; `value` replaces them (only in extension tests) */
    ftpSavedCertificates?(value?: Record<string, string>): Promise<Record<string, string>>
    /** TERM-32: drops a `text/uri-list` on a host of the host list, as VS Code would (only in extension tests) */
    hostDrop?(hostId: string, uriList: string): Promise<void>
    /** SFTP-37: reads are quiet for `ms`, as right after the window opened (only in extension tests) */
    fsQuietFor?(ms: number): void
    /** DARI-01: the GMTerminal tree, depth first, as the sidebar shows it (only in extension tests) */
    gmtTree?(): Promise<{ depth: number, label: string, description?: string, contextValue?: string }[]>
    /** DARI-04: answers the GMTerminal dialogs instead of showing them (only in extension tests) */
    gmtDialogs?(hook: GmtDialogHook | undefined): void
    /** DARI-04: handles a `vscode://kopensource.dari-ssh/...` link as VS Code would (only in extension tests) */
    gmtHandleUri?(uri: string): Promise<GmtUriOutcome>
}

export async function activate (context: vscode.ExtensionContext): Promise<DariApi> {
    const started = Date.now()
    // Before anything builds a message: translate through the l10n bundles of VS Code (DOC-02)
    setTranslator((message, ...args) => vscode.l10n.t(message, ...args))
    const channel = vscode.window.createOutputChannel('Dari SSH', { log: true })
    context.subscriptions.push(channel)
    // The last log lines are also kept for "Copy Diagnostics"
    const ring = new LogRing()
    const logger = createLogger(channel, ring)

    const secrets: SecretStore = {
        get: key => Promise.resolve(context.secrets.get(key)),
        set: (key, value) => Promise.resolve(context.secrets.store(key, value)),
        delete: key => Promise.resolve(context.secrets.delete(key)),
    }

    // DARI_TEST_KNOWN_HOSTS: the E2E run uses its own file instead of the user's ~/.ssh/known_hosts
    const knownHosts = new KnownHostsStore(process.env.DARI_TEST_KNOWN_HOSTS || defaultKnownHostsPath(), {
        get: () => context.globalState.get<string[]>(KNOWN_HOSTS_FALLBACK_KEY, []),
        set: lines => Promise.resolve(context.globalState.update(KNOWN_HOSTS_FALLBACK_KEY, lines)),
    })

    const ui = new VscodeConnectionUi(file => {
        void vscode.window.showTextDocument(vscode.Uri.file(file))
    }, context.globalState, profile => {
        void vscode.commands.executeCommand('dari.manageHostKeys', { profileId: profile.id, host: profile.host, port: profile.port })
    })

    // DARI-01/02: GMTerminal servers (tokens in the keychain) and connections through its bastion
    const version = String((context.extension.packageJSON as { version?: string }).version)
    const gmtServers = new GmtServerStore(context.globalState, secrets)
    context.subscriptions.push(gmtServers)
    const newGmtClient = (server: GmtServer, token: string) => new GmtClient(server.url, token, { userAgent: `dari-ssh/${version}`, language: vscode.env.language })
    const gmtConnector = new GmtConnector({
        server: id => gmtServers.get(id),
        token: id => gmtServers.token(id),
        client: newGmtClient,
        state: context.globalState,
        logger,
    })
    context.subscriptions.push(gmtConnector)

    const config = () => vscode.workspace.getConfiguration(CONFIG_SECTION)
    manager = new ConnectionManager({
        // A GMTerminal host logs in with a one-time token, and its bastion key is the one the server lists
        ui: gmtConnector.wrapUi(ui),
        secrets: gmtConnector.wrapSecrets(secrets),
        knownHosts,
        // Security-relevant settings are read from user settings only (SEC-01)
        verifyHostKeys: () => config().inspect<boolean>('verifyHostKeys')?.globalValue ?? true,
        agentPath: () => config().inspect<string>('agentPath')?.globalValue || undefined,
        x11Display: () => config().inspect<string>('x11Display')?.globalValue || undefined,
        // DARI-03: Dari and its version in the SSH version string and GMT_CLIENT (dari.sendClientName)
        clientId: () => (config().get<boolean>('sendClientName', true)
            ? clientId(version)
            : undefined),
        homedir: os.homedir(),
        env: process.env,
        platform: process.platform,
        // store is created below; this only runs when a connection is acquired
        resolveJumpChain: profile => store.jumpChain(profile),
    }, logger)
    const connections = manager
    context.subscriptions.push({ dispose: () => connections.dispose() })

    const store = new ProfileStore(secrets, logger)
    context.subscriptions.push(store)
    // DARI-02: GMTerminal hosts used before come back, so their remote folders reopen after a reload
    for (const profile of gmtConnector.restoredProfiles()) {
        store.addTransient(profile)
    }

    // Register the file system before the first reload so sftp:// editors restored on startup resolve
    // CONN-35: FTP / FTPS hosts (files only)
    const ftpConnections = new FtpConnections(secrets, ui, context.globalState, path.join(context.globalStorageUri.fsPath, PIN_FILE_NAME), logger)
    context.subscriptions.push(ftpConnections)
    const fsProvider = new SftpFileSystemProvider(id => store.get(id), connections, logger, ftpConnections)
    if (context.extensionMode === vscode.ExtensionMode.Test) {
        // SFTP-37: the E2E suite opens remote files from the start; its own step turns the quiet start on
        fsProvider.quietFor(0)
    }
    fileSystem = fsProvider
    context.subscriptions.push(fsProvider)
    // Another extension (usually the pre-rename build) may own sftp:// already: keep going without files
    const fileSystemOk = registerFileSystemSafely(SFTP_SCHEME, fsProvider, logger, context.subscriptions)
    const applySftpSettings = () => {
        const c = config()
        fsProvider.setPollInterval(Math.max(0, c.get<number>('sftp.watchInterval', 5)))
        fsProvider.largeFileBytes = Math.max(0, c.get<number>('sftp.largeFileWarningMB', 50)) * 1024 * 1024
        fsProvider.setCacheSeconds(c.get<number>('sftp.cacheSeconds', 3))
    }
    applySftpSettings()
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration(`${CONFIG_SECTION}.sftp`)) {
            applySftpSettings()
        }
    }))
    await migrateLegacySettings(CONFIG_SECTION, logger)
    await store.reload()

    const hostStatus = new HostStatusMonitor(connections, logger)
    context.subscriptions.push(hostStatus)
    const tree = new HostTreeProvider(store, connections, hostStatus, ftpConnections)

    const holds = new ConnectionHolds(connections)
    context.subscriptions.push({ dispose: () => holds.releaseAll() })
    const commandContext = {
        store,
        manager: connections,
        fs: fsProvider,
        secrets,
        logger,
        showLog: () => channel.show(true),
        ui,
        recent: new RecentHosts(context.globalState, () => config().get<number>('recentHostsCount', 5)),
        holds,
        knownHosts,
        extensionUri: context.extensionUri,
        // SEC-26: arguments that skip a confirmation are for the E2E suite only
        testMode: context.extensionMode === vscode.ExtensionMode.Test,
    }
    // AI-02: the host allowlist and approvals that agent tools go through
    const agentPolicy = createAgentPolicy(commandContext)
    context.subscriptions.push(agentPolicy)
    // AI-03/04: what agents can do (each call asks the policy first)
    const agentTools = createAgentTools(commandContext)
    const hostDnd = new HostDragAndDrop(commandContext)
    const hostsView = vscode.window.createTreeView('dari.hosts', {
        treeDataProvider: tree,
        showCollapseAll: true,
        canSelectMany: true,
        dragAndDropController: hostDnd,
    })
    context.subscriptions.push(tree, hostsView)
    // DARI-01/02/04: GMTerminal assets, their commands and vscode://kopensource.dari-ssh/connect links
    const gmt = new GmtController(commandContext, gmtServers, gmtConnector, newGmtClient)
    context.subscriptions.push(gmt, vscode.window.createTreeView('dari.gmt', { treeDataProvider: gmt, showCollapseAll: true }))
    context.subscriptions.push(...registerGmtCommands(gmt, registrar(commandContext)), registerGmtUriHandler(gmt))
    const snippetTree = new SnippetTreeProvider()
    context.subscriptions.push(snippetTree, vscode.window.createTreeView('dari.snippetView', { treeDataProvider: snippetTree, dragAndDropController: snippetTree }))
    context.subscriptions.push(
        ...registerCommands(commandContext),
        ...registerDiagnosticsCommands(commandContext, registrar(commandContext), ring, version),
        // UI-41: connection details of the selected host (Secondary Side Bar)
        ...registerHostDetails(commandContext, hostsView, registrar(commandContext), context.secrets.onDidChange),
        // AI-01: agents through a local MCP server, with the tools (AI-03/04) going through the allowlist and approvals (AI-02)
        ...registerAgent(commandContext, registrar(commandContext), {
            tools: () => agentTools,
            policy: () => agentPolicy,
            storageUri: context.globalStorageUri,
            state: context.globalState,
            version,
        }),
        registerTerminalProfile(commandContext),
        trackActiveTerminal(),
        createConnectionStatus(commandContext),
        createLogStatus(),
        createServerStatusBar(commandContext),
        watchSaves(commandContext),
        watchLostConnections(commandContext),
        initCommandHistory(context.globalState),
        setupTerminalSessions(commandContext, context.workspaceState, context.globalState),
    )

    void warnAboutOldExtension(fileSystemOk)

    // PKG-04: activation cost, visible in the output channel
    logger.info(`Dari SSH activated in ${Date.now() - started} ms (VS Code ${vscode.version})`)

    return {
        openTerminal: hostId => {
            const profile = store.get(hostId)
            return profile ? openSshTerminal(profile, connections, logger) : undefined
        },
        hostTreeItem: hostId => {
            const profile = store.get(hostId)
            return profile ? tree.getTreeItem(new HostNode(profile)) : undefined
        },
        // Test hooks stay out of the object other extensions get (SEC-14, SEC-15)
        ...(context.extensionMode === vscode.ExtensionMode.Test
            ? buildTestHooks({ store, tree, fsProvider, ftpConnections, agentPolicy, gmt, gmtServers, hostDnd })
            : {}),
    }
}

/** Every log line goes to the output channel and to the ring that "Copy Diagnostics" reads */
function createLogger (channel: vscode.LogOutputChannel, ring: LogRing): Logger {
    return {
        debug: m => {
            channel.debug(m)
            ring.add('debug', m)
        },
        info: m => {
            channel.info(m)
            ring.add('info', m)
        },
        warn: m => {
            channel.warn(m)
            ring.add('warn', m)
        },
        error: m => {
            channel.error(m)
            ring.add('error', m)
        },
    }
}

/** The parts of activate() the E2E suite reaches through the test hooks of DariApi */
interface TestHookDeps {
    store: ProfileStore
    tree: HostTreeProvider
    fsProvider: SftpFileSystemProvider
    ftpConnections: FtpConnections
    agentPolicy: AgentPolicyService
    gmt: GmtController
    gmtServers: GmtServerStore
    hostDnd: HostDragAndDrop
}

/** The test-only members of DariApi (only in extension tests) */
function buildTestHooks ({ store, tree, fsProvider, ftpConnections, agentPolicy, gmt, gmtServers, hostDnd }: TestHookDeps) {
    return {
        hostTreeGroups: () => tree.myGroups(),
        trackedFolders: (root: vscode.Uri) => fsProvider.trackedFolders(root),
        terminalOutput: (terminal: vscode.Terminal, listener: (data: string) => void) => sshPtyFor(terminal)?.onDidWrite(listener),
        hostEditorMessage: (hostId: string, message: { type: string, [key: string]: unknown }, options?: HostEditorTestOptions) => messageHostEditor(hostId, message, options),
        hostDetailsMessage: (message: unknown) => messageHostDetails(message),
        // AI-02: the policy, and answers for its dialogs
        agentPolicy: () => ({ policy: agentPolicy, hooks: agentPolicyTestHooks(agentPolicy) }),
        ftpCertificateDialogs: (hook: FtpDialogHook | undefined) => {
            ftpConnections.testDialogs = hook
        },
        ftpSavedCertificates: (value?: Record<string, string>) => ftpConnections.savedCertificates(value),
        fsQuietFor: (ms: number) => fsProvider.quietFor(ms),
        gmtTree: async () => {
            const rows: { depth: number, label: string, description?: string, contextValue?: string }[] = []
            const walk = async (items: GmtItem[], depth: number): Promise<void> => {
                for (const item of items) {
                    const ti = gmt.getTreeItem(item)
                    const label = typeof ti.label === 'string' ? ti.label : ti.label?.label ?? ''
                    rows.push({ depth, label, ...(typeof ti.description === 'string' ? { description: ti.description } : {}), ...(ti.contextValue ? { contextValue: ti.contextValue } : {}) })
                    if (ti.collapsibleState !== vscode.TreeItemCollapsibleState.None) {
                        await walk(gmt.getChildren(item), depth + 1)
                    }
                }
            }
            // Wait for every server's assets (or error) before reading the rows
            await Promise.all(gmtServers.list().map(s => gmt.assetsOf(s).catch(() => undefined)))
            await walk(gmt.getChildren(), 0)
            return rows
        },
        gmtDialogs: (hook: GmtDialogHook | undefined) => {
            gmt.testDialogs = hook
        },
        gmtHandleUri: (uri: string) => handleGmtUri(gmt, vscode.Uri.parse(uri)),
        hostDrop: async (hostId: string, uriList: string) => {
            const profile = store.get(hostId)
            if (profile) {
                const data = new vscode.DataTransfer()
                data.set('text/uri-list', new vscode.DataTransferItem(uriList))
                await hostDnd.handleDrop(new HostNode(profile), data)
            }
        },
    }
}

export async function deactivate (): Promise<void> {
    // Release first so shutting down is not reported as a lost connection
    fileSystem?.releaseAll()
    manager?.disconnectAll()
    await stopAgentServer()
}
