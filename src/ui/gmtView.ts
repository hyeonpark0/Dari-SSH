/**
 * GMTerminal in the sidebar (DARI-01/02): registered servers, and below each the assets the user
 * may open (group → asset → account) from the self API. Clicking an account opens an SSH terminal
 * through the bastion; the account's menu also opens a remote folder (sftp://) and adds a port
 * forward when the rules allow them.
 *
 * Errors (token expired or revoked, server unreachable, TLS) show as a row under the server, with
 * the action that fixes them.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage, isCancelled } from '../core/util'
import { mustConfirm, testOnly } from '../core/unattended'
import { openSshTerminal } from '../terminal/sshPty'
import { GmtAccount, GmtApiError, GmtAsset, GmtClient, isInsecureUrl, normalizeServerUrl, SCOPE_CONNECT, SCOPE_READ } from '../gmt/api'
import { assetAllows, buildAssetTree, buildSelector, GmtGroupNode, GmtServer, serverLabel } from '../gmt/model'
import { GmtServerStore } from '../gmt/servers'
import { GmtConnector } from '../gmt/connector'
import { addRemoteFolder, askRemotePath, CommandContext } from './common'
import { Register } from './commands'

export class GmtServerItem {
    readonly kind = 'gmtServer'
    constructor (readonly server: GmtServer) { }
}

export class GmtGroupItem {
    readonly kind = 'gmtGroup'
    constructor (readonly server: GmtServer, readonly group: GmtGroupNode) { }
}

export class GmtAssetItem {
    readonly kind = 'gmtAsset'
    constructor (readonly server: GmtServer, readonly asset: GmtAsset, readonly parentKey: string) { }
}

export class GmtAccountItem {
    readonly kind = 'gmtAccount'
    constructor (readonly server: GmtServer, readonly asset: GmtAsset, readonly account: GmtAccount, readonly parentKey: string) { }
}

export class GmtMessageItem {
    readonly kind = 'gmtMessage'
    constructor (readonly server: GmtServer, readonly text: string, readonly icon: string, readonly tooltip?: string, readonly command?: vscode.Command) { }
}

export type GmtItem = GmtServerItem | GmtGroupItem | GmtAssetItem | GmtAccountItem | GmtMessageItem

/** What the tree knows about a server's assets */
interface AssetState {
    assets?: GmtAsset[]
    error?: GmtApiError
    loading?: Promise<void>
}

/** Dialog answers for the E2E suite (only in extension tests) */
export type GmtDialogHook = (dialog: { message: string, detail?: string, buttons: string[] }) => string | undefined

export type GmtConnectMode = 'terminal' | 'files' | 'forward'

export class GmtController implements vscode.TreeDataProvider<GmtItem>, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<GmtItem | undefined>()
    readonly onDidChangeTreeData = this.changeEmitter.event
    private readonly states = new Map<string, AssetState>()
    private readonly disposables: vscode.Disposable[] = []
    /** E2E: answers the modal dialogs instead of showing them */
    testDialogs?: GmtDialogHook

    constructor (
        readonly ctx: CommandContext,
        readonly servers: GmtServerStore,
        readonly connector: GmtConnector,
        readonly newClient: (server: GmtServer, token: string) => GmtClient,
    ) {
        const sub = servers.onDidChange(() => this.refresh())
        this.disposables.push(new vscode.Disposable(() => sub.dispose()))
    }

    refresh (): void {
        this.changeEmitter.fire(undefined)
    }

    /** Reloads the assets of one server (or all) */
    reload (serverId?: string): void {
        for (const id of serverId ? [serverId] : [...this.states.keys()]) {
            this.states.delete(id)
        }
        this.refresh()
    }

    /** A modal question; the E2E suite answers it through `testDialogs` */
    async ask (message: string, detail: string | undefined, ...buttons: string[]): Promise<string | undefined> {
        if (this.ctx.testMode && this.testDialogs) {
            return this.testDialogs({ message, detail, buttons })
        }
        return vscode.window.showWarningMessage(message, { modal: true, ...(detail ? { detail } : {}) }, ...buttons)
    }

    async client (server: GmtServer): Promise<GmtClient> {
        const token = await this.servers.token(server.id)
        if (!token) {
            throw new GmtApiError('unauthorized', t('No API token is saved for {0}. Set the token first.', server.label))
        }
        return this.newClient(server, token)
    }

    private load (server: GmtServer): AssetState {
        let state = this.states.get(server.id)
        if (state) {
            return state
        }
        state = {}
        const s = state
        s.loading = (async () => {
            try {
                s.assets = await (await this.client(server)).assets()
                this.ctx.logger.info(`GMTerminal ${server.url}: ${s.assets.length} assets`)
            } catch (e) {
                s.error = e instanceof GmtApiError ? e : new GmtApiError('unreachable', errorMessage(e))
                this.ctx.logger.warn(`GMTerminal ${server.url}: ${errorMessage(e)}`)
            } finally {
                s.loading = undefined
                if (this.states.get(server.id) === s) {
                    this.changeEmitter.fire(undefined)
                }
            }
        })()
        this.states.set(server.id, s)
        return s
    }

    /** The assets of a server, loading them if needed (throws the load error) */
    async assetsOf (server: GmtServer): Promise<GmtAsset[]> {
        const state = this.load(server)
        await state.loading
        if (state.error) {
            throw state.error
        }
        return state.assets ?? []
    }

    getChildren (item?: GmtItem): GmtItem[] {
        if (!item) {
            return this.servers.list().sort((a, b) => a.label.localeCompare(b.label)).map(s => new GmtServerItem(s))
        }
        if (item instanceof GmtServerItem) {
            const state = this.load(item.server)
            if (state.loading) {
                return [new GmtMessageItem(item.server, t('Loading assets…'), 'loading~spin')]
            }
            if (state.error) {
                return [this.errorItem(item.server, state.error)]
            }
            const tree = buildAssetTree(state.assets ?? [])
            if (!tree.groups.length && !tree.assets.length) {
                return [new GmtMessageItem(item.server, t('No assets you may open'), 'info')]
            }
            return this.groupChildren(item.server, tree)
        }
        if (item instanceof GmtGroupItem) {
            return this.groupChildren(item.server, item.group)
        }
        if (item instanceof GmtAssetItem) {
            if (!item.asset.accounts.length) {
                return [new GmtMessageItem(item.server, t('No accounts you may use'), 'info')]
            }
            return item.asset.accounts.map(a => new GmtAccountItem(item.server, item.asset, a, item.parentKey))
        }
        return []
    }

    private groupChildren (server: GmtServer, group: GmtGroupNode): GmtItem[] {
        return [
            ...group.groups.map(g => new GmtGroupItem(server, g)),
            ...group.assets.map(a => new GmtAssetItem(server, a, group.key)),
        ]
    }

    private errorItem (server: GmtServer, e: GmtApiError): GmtMessageItem {
        const arg = new GmtServerItem(server)
        if (e.kind === 'unauthorized' || (e.kind === 'forbidden' && e.code === 'auth.token_scope_missing')) {
            return new GmtMessageItem(server, t('{0} Click to set a new API token.', e.message), 'key', e.message,
                { command: 'dari.gmtSetToken', title: t('Set API token'), arguments: [arg] })
        }
        const hint = e.kind === 'tls'
            ? t('Install the server\'s CA certificate in the operating system (or set NODE_EXTRA_CA_CERTS), then refresh.')
            : t('Click to try again.')
        return new GmtMessageItem(server, e.message, e.kind === 'tls' ? 'lock' : 'error', `${e.message}\n\n${hint}`,
            { command: 'dari.gmtRefresh', title: t('Refresh'), arguments: [arg] })
    }

    getTreeItem (item: GmtItem): vscode.TreeItem {
        if (item instanceof GmtServerItem) {
            const s = item.server
            const ti = new vscode.TreeItem(s.label, vscode.TreeItemCollapsibleState.Expanded)
            ti.id = `gmt:${s.id}`
            ti.description = s.label === serverLabel(s.url) ? undefined : serverLabel(s.url)
            ti.tooltip = s.url
            ti.contextValue = 'gmt.server'
            ti.iconPath = new vscode.ThemeIcon(isInsecureUrl(s.url) ? 'unlock' : 'server-environment')
            return ti
        }
        if (item instanceof GmtGroupItem) {
            const ti = new vscode.TreeItem(item.group.name, vscode.TreeItemCollapsibleState.Expanded)
            ti.id = `gmt:${item.server.id}:g:${item.group.key}`
            ti.contextValue = 'gmt.group'
            ti.iconPath = vscode.ThemeIcon.Folder
            return ti
        }
        if (item instanceof GmtAssetItem) {
            const a = item.asset
            const single = a.accounts.length === 1
            const ti = new vscode.TreeItem(a.name, vscode.TreeItemCollapsibleState.Collapsed)
            ti.id = `gmt:${item.server.id}:a:${item.parentKey}:${a.id}`
            ti.description = a.address !== a.name ? a.address : undefined
            const tip = new vscode.MarkdownString()
            tip.appendText(`${a.name}\n${a.address}\n`)
            tip.appendText(t('Accounts: {0}', a.accounts.map(x => x.name).join(', ')) + '\n')
            if (a.actions.length) {
                tip.appendText(t('Allowed: {0}', a.actions.join(', ')) + '\n')
            }
            ti.tooltip = tip
            ti.contextValue = 'gmt.asset'
            ti.iconPath = new vscode.ThemeIcon('vm')
            if (single) {
                ti.description = [ti.description, a.accounts[0].name].filter(Boolean).join(' · ')
            }
            return ti
        }
        if (item instanceof GmtAccountItem) {
            const allow = assetAllows(item.asset)
            const ti = new vscode.TreeItem(item.account.name, vscode.TreeItemCollapsibleState.None)
            ti.id = `gmt:${item.server.id}:a:${item.parentKey}:${item.asset.id}:${item.account.id}`
            ti.description = item.account.username !== item.account.name ? item.account.username : undefined
            ti.tooltip = t('Open an SSH terminal to {0}@{1} through GMTerminal', item.account.name, item.asset.name)
            ti.contextValue = `gmt.account${allow.files ? '.files' : ''}${allow.forward || allow.remoteForward ? '.forward' : ''}`
            const connected = this.connectedTo(item)
            ti.iconPath = new vscode.ThemeIcon(connected ? 'vm-running' : 'account', connected ? new vscode.ThemeColor('charts.green') : undefined)
            ti.command = { command: 'dari.gmtConnect', title: t('Open terminal'), arguments: [item] }
            return ti
        }
        const ti = new vscode.TreeItem(item.text, vscode.TreeItemCollapsibleState.None)
        ti.iconPath = new vscode.ThemeIcon(item.icon)
        ti.tooltip = item.tooltip ?? item.text
        ti.contextValue = 'gmt.message'
        if (item.command) {
            ti.command = item.command
        }
        return ti
    }

    private connectedTo (item: GmtAccountItem): boolean {
        const id = [...this.ctx.store.all()].find(p => {
            const tg = this.connector.target(p.id)
            return tg && tg.serverId === item.server.id && tg.assetId === item.asset.id && tg.account.id === item.account.id
        })?.id
        return !!id && this.ctx.manager.isConnected(id)
    }

    /**
     * Opens what `mode` asks for on an account: a terminal, a remote folder, or a port forward.
     * The host profile is made (and refreshed) from the server each time; it is not saved.
     */
    async open (server: GmtServer, asset: GmtAsset, account: GmtAccount, mode: GmtConnectMode): Promise<vscode.Terminal | undefined> {
        const profile = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('GMTerminal: preparing {0}@{1}…', account.name, asset.name) },
            () => this.connector.prepare(server, asset, account),
        )
        this.ctx.store.addTransient(profile)
        if (mode === 'terminal') {
            return openSshTerminal(profile, this.ctx.manager, this.ctx.logger)
        }
        if (mode === 'files') {
            const remote = await askRemotePath(this.ctx, profile, t('SSH: {0} — Open remote folder', profile.name))
            if (remote) {
                await addRemoteFolder(this.ctx, profile, remote)
            }
            return undefined
        }
        await vscode.commands.executeCommand('dari.addForward', { profileId: profile.id })
        return undefined
    }

    /**
     * Registers a server: asks the address (unless given) and the API token, checks the token
     * against the server, then saves it. `url` comes from a link: the caller has asked the user.
     */
    async addServer (opts: { url?: string, token?: string, label?: string } = {}): Promise<GmtServer | undefined> {
        let url = opts.url ? normalizeServerUrl(opts.url) : undefined
        if (!url) {
            const typed = await vscode.window.showInputBox({
                title: t('GMTerminal: Add server'),
                prompt: t('Address of the GMTerminal server (the web console), e.g. https://gmt.example.com'),
                placeHolder: 'https://',
                ignoreFocusOut: true,
                validateInput: v => (normalizeServerUrl(v) ? undefined : t('Enter an https:// address without a user name, query or fragment')),
            })
            url = typed ? normalizeServerUrl(typed) : undefined
            if (!url) {
                return undefined
            }
        }
        if (isInsecureUrl(url)) {
            const go = t('Use it anyway')
            if (await this.ask(t('{0} is not encrypted (http).', url), t('The API token and every answer would cross the network readable by anyone on the way. Use https unless the server is on this computer.'), go) !== go) {
                return undefined
            }
        }
        const existing = this.servers.byUrl(url)
        const token = opts.token ?? await this.askToken(existing?.label ?? serverLabel(url))
        if (!token) {
            return undefined
        }
        const probe: GmtServer = existing ?? { id: 'probe', label: serverLabel(url), url }
        const me = await this.verifyToken(probe, token)
        if (!me) {
            return undefined
        }
        const server = await this.servers.add(url, token, opts.label)
        this.reload(server.id)
        void vscode.window.showInformationMessage(me.scopes.includes(SCOPE_CONNECT)
            ? t('GMTerminal {0}: signed in as {1}.', server.label, me.displayName)
            : t('GMTerminal {0}: signed in as {1}. The token has no self.connect scope, so GMTerminal asks for your login when you connect.', server.label, me.displayName))
        return server
    }

    private async askToken (label: string): Promise<string | undefined> {
        const token = await vscode.window.showInputBox({
            title: t('GMTerminal: API token for {0}', label),
            prompt: t('A personal API token from the GMTerminal web console (My account → API tokens) with the self.read scope; add self.connect to log in without typing a password. It is kept in the OS keychain.'),
            password: true,
            ignoreFocusOut: true,
            validateInput: v => (v.trim() ? undefined : t('Enter the token')),
        })
        return token?.trim() || undefined
    }

    /** Checks a token against the server; shows why it failed. Undefined when it did not work. */
    private async verifyToken (server: GmtServer, token: string): Promise<{ displayName: string, scopes: string[] } | undefined> {
        try {
            const me = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: t('GMTerminal: checking {0}…', server.url) },
                () => this.newClient(server, token).self(),
            )
            if (me.scopes.length && !me.scopes.includes(SCOPE_READ)) {
                void vscode.window.showErrorMessage(t('The token has no self.read scope, so Dari SSH cannot list your assets. Make a token with self.read (and self.connect).'))
                return undefined
            }
            return me
        } catch (e) {
            if (isCancelled(e)) {
                return undefined
            }
            void vscode.window.showErrorMessage(t('GMTerminal: {0}', errorMessage(e)))
            return undefined
        }
    }

    async setToken (server: GmtServer, token?: string): Promise<void> {
        const value = token ?? await this.askToken(server.label)
        if (!value || !await this.verifyToken(server, value)) {
            return
        }
        await this.servers.setToken(server.id, value)
        this.reload(server.id)
    }

    async removeServer (server: GmtServer, confirm: unknown, revoke?: boolean): Promise<void> {
        let doRevoke = revoke === true
        if (mustConfirm(this.ctx.testMode, confirm)) {
            const remove = t('Remove')
            const removeRevoke = t('Remove and revoke the token')
            const pick = await this.ask(t('Remove the GMTerminal server {0}?', server.label),
                t('Its API token is deleted from the OS keychain. "Remove and revoke the token" also makes the token unusable on the server.'), remove, removeRevoke)
            if (pick !== remove && pick !== removeRevoke) {
                return
            }
            doRevoke = pick === removeRevoke
        }
        if (doRevoke) {
            try {
                await (await this.client(server)).revokeToken()
            } catch (e) {
                void vscode.window.showWarningMessage(t('GMTerminal: the token could not be revoked on the server ({0}). Revoke it in the web console.', errorMessage(e)))
            }
        }
        const ids = await this.connector.forgetServer(server.id)
        for (const id of ids) {
            this.ctx.fs.release(id)
            this.ctx.manager.disconnect(id)
        }
        this.ctx.store.removeTransient(ids)
        await this.servers.remove(server.id)
        this.states.delete(server.id)
    }

    /** The server of a command argument: a tree row, `{ serverId }`, or a pick */
    async serverArg (arg: unknown, title: string): Promise<GmtServer | undefined> {
        if (arg instanceof GmtServerItem || arg instanceof GmtMessageItem || arg instanceof GmtAccountItem || arg instanceof GmtAssetItem || arg instanceof GmtGroupItem) {
            return arg.server
        }
        const id = (arg as { serverId?: unknown } | undefined)?.serverId
        if (typeof id === 'string') {
            return this.servers.get(id)
        }
        const all = this.servers.list()
        if (all.length <= 1) {
            return all[0]
        }
        const pick = await vscode.window.showQuickPick(all.map(s => ({ label: s.label, description: s.url, server: s })), { title })
        return pick?.server
    }

    /** The account of a command argument: an account row, or `{ serverId, assetId, accountId }` */
    async accountArg (arg: unknown): Promise<{ server: GmtServer, asset: GmtAsset, account: GmtAccount } | undefined> {
        if (arg instanceof GmtAccountItem) {
            return { server: arg.server, asset: arg.asset, account: arg.account }
        }
        if (arg instanceof GmtAssetItem) {
            const account = arg.asset.accounts.length === 1 ? arg.asset.accounts[0] : await this.pickAccount(arg.asset)
            return account ? { server: arg.server, asset: arg.asset, account } : undefined
        }
        const a = arg as { serverId?: unknown, assetId?: unknown, accountId?: unknown } | undefined
        if (typeof a?.serverId === 'string' && typeof a.assetId === 'string') {
            const server = this.servers.get(a.serverId)
            if (!server) {
                return undefined
            }
            const asset = await (await this.client(server)).asset(a.assetId)
            const account = typeof a.accountId === 'string' ? asset.accounts.find(x => x.id === a.accountId) : await this.pickAccount(asset)
            return account ? { server, asset, account } : undefined
        }
        return undefined
    }

    async pickAccount (asset: GmtAsset): Promise<GmtAccount | undefined> {
        if (asset.accounts.length === 1) {
            return asset.accounts[0]
        }
        const pick = await vscode.window.showQuickPick(
            asset.accounts.map(a => ({ label: a.name, description: a.username !== a.name ? a.username : undefined, account: a })),
            { title: t('GMTerminal: account on {0}', asset.name) },
        )
        return pick?.account
    }

    dispose (): void {
        this.changeEmitter.dispose()
        for (const d of this.disposables) {
            d.dispose()
        }
    }
}

/** Registers the GMTerminal commands (`dari.gmt*`) */
export function registerGmtCommands (g: GmtController, reg: Register): vscode.Disposable[] {
    const openWith = (mode: GmtConnectMode) => async (arg: unknown) => {
        const target = await g.accountArg(arg)
        if (target) {
            const allow = assetAllows(target.asset)
            if ((mode === 'files' && !allow.files) || (mode === 'forward' && !allow.forward && !allow.remoteForward)) {
                throw new Error(t('GMTerminal does not allow this on {0}.', target.asset.name))
            }
            return g.open(target.server, target.asset, target.account, mode)
        }
        return undefined
    }
    return [
        reg('gmtAddServer', t('Add GMTerminal server'), async arg => {
            const a = (arg ?? {}) as { url?: unknown, token?: unknown, label?: unknown }
            // SEC-26: a token or label from arguments only in extension tests
            return g.addServer({
                ...(typeof a.url === 'string' ? { url: a.url } : {}),
                ...testOnly(g.ctx.testMode, typeof a.token === 'string' ? { token: a.token } : {}, {}),
                ...(typeof a.label === 'string' ? { label: a.label } : {}),
            })
        }),
        reg('gmtRefresh', t('Refresh GMTerminal assets'), async arg => {
            const server = arg === undefined ? undefined : await g.serverArg(arg, t('GMTerminal: Refresh'))
            g.reload(server?.id)
        }),
        reg('gmtSetToken', t('Set GMTerminal API token'), async arg => {
            const server = await g.serverArg(arg, t('GMTerminal: Set API token'))
            if (server) {
                const token = (arg as { token?: unknown } | undefined)?.token
                await g.setToken(server, testOnly(g.ctx.testMode, typeof token === 'string' ? token : undefined, undefined))
            }
        }),
        reg('gmtRemoveServer', t('Remove GMTerminal server'), async arg => {
            const server = await g.serverArg(arg, t('GMTerminal: Remove server'))
            if (server) {
                const a = arg as { confirm?: unknown, revoke?: unknown } | undefined
                await g.removeServer(server, a?.confirm, a?.revoke === true)
            }
        }),
        reg('gmtOpenConsole', t('Open the GMTerminal web console'), async arg => {
            const server = await g.serverArg(arg, t('GMTerminal: Open web console'))
            if (server) {
                await vscode.env.openExternal(vscode.Uri.parse(server.url))
            }
        }),
        reg('gmtConnect', t('Open terminal'), openWith('terminal')),
        reg('gmtOpenFolder', t('Open remote folder'), openWith('files')),
        reg('gmtAddForward', t('Add port forward'), openWith('forward')),
        reg('gmtCopySelector', t('Copy SSH user name'), async arg => {
            const target = await g.accountArg(arg)
            if (!target) {
                return
            }
            const me = await (await g.client(target.server)).self()
            const selector = buildSelector(me.username, target.account, target.asset.id)
            await vscode.env.clipboard.writeText(selector)
            void vscode.window.showInformationMessage(t('Copied {0}', selector))
        }),
    ]
}
