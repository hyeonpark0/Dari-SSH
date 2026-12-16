/**
 * GMTerminal pieces without I/O (DARI-01/02/04): the asset tree, SSH selectors, the transient
 * host profile a connection uses, and the `vscode://kopensource.dari-ssh/connect` query.
 * No `vscode` import (unit tested).
 */
import { t } from '../core/l10n'
import { HostProfile, PROFILE_DEFAULTS } from '../config/profile'
import { GmtAccount, GmtAsset, normalizeServerUrl } from './api'

/** A registered GMTerminal server (the API token is in SecretStorage, not here) */
export interface GmtServer {
    id: string
    /** Shown in the tree */
    label: string
    /** Canonical URL (normalizeServerUrl) */
    url: string
}

/** A group in the asset tree: sub-groups first, then assets */
export interface GmtGroupNode {
    /** Group ids from the top, joined by `/` (stable tree item ids) */
    key: string
    name: string
    groups: GmtGroupNode[]
    assets: GmtAsset[]
}

/**
 * Builds the group → asset tree. An asset in several groups appears under each; one in no group
 * sits at the top. Groups and assets are sorted by name.
 */
export function buildAssetTree (assets: readonly GmtAsset[]): GmtGroupNode {
    const root: GmtGroupNode = { key: '', name: '', groups: [], assets: [] }
    const byKey = new Map<string, GmtGroupNode>([['', root]])
    for (const asset of assets) {
        if (!asset.groups.length) {
            root.assets.push(asset)
            continue
        }
        for (const path of asset.groups) {
            let parent = root
            for (const step of path) {
                const key = parent.key ? `${parent.key}/${step.id || step.name}` : (step.id || step.name)
                let node = byKey.get(key)
                if (!node) {
                    node = { key, name: step.name, groups: [], assets: [] }
                    byKey.set(key, node)
                    parent.groups.push(node)
                }
                parent = node
            }
            if (!parent.assets.some(a => a.id === asset.id)) {
                parent.assets.push(asset)
            }
        }
    }
    const sort = (n: GmtGroupNode): void => {
        n.groups.sort((a, b) => a.name.localeCompare(b.name))
        n.assets.sort((a, b) => a.name.localeCompare(b.name))
        n.groups.forEach(sort)
    }
    sort(root)
    return root
}

/** A selector part GMTerminal's parser takes as it is (its `selector_safe`) */
export function selectorSafe (s: string): boolean {
    return s.length > 0 && s.length <= 128 && !/[#:@"'\\]/.test(s) && !/[\s\p{Cc}]/u.test(s)
}

/**
 * The SSH user name that selects an account of an asset through the bastion: `user#account#assetId`
 * (GMTerminal M1-15). The account goes by name, as GMTerminal's own hint does, or by id when the
 * name has characters the selector cannot carry.
 */
export function buildSelector (user: string, account: GmtAccount, assetId: string): string {
    const acc = selectorSafe(account.name) ? account.name : account.id
    return `${user}#${acc}#${assetId}`
}

/** What the rules let the user do on an asset (an upper bound: every operation is checked again) */
export function assetAllows (asset: GmtAsset): { terminal: boolean, files: boolean, forward: boolean, remoteForward: boolean } {
    const a = new Set(asset.actions)
    // An empty list comes from a server that does not report actions: offer everything, the bastion decides
    const all = a.size === 0
    return {
        terminal: all || a.has('connect'),
        files: all || a.has('upload') || a.has('download'),
        forward: all || a.has('port_forward'),
        remoteForward: all || a.has('remote_forward'),
    }
}

/** Host profile id of an account of an asset on a server (stable, so reopened folders find it) */
export function gmtProfileId (serverId: string, assetId: string, accountId: string): string {
    const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
    return `gmt-${safe(serverId)}-${safe(assetId)}-${safe(accountId)}`
}

export function isGmtProfileId (id: string): boolean {
    return id.startsWith('gmt-')
}

/** What a transient GMTerminal host is made from */
export interface GmtTargetSpec {
    server: GmtServer
    asset: { id: string, name: string }
    account: GmtAccount
    /** GMTerminal user name */
    user: string
    /** Bastion SSH endpoint */
    host: string
    port: number
    /** Log in with a one-time connection token (the API token has `self.connect`) */
    useToken: boolean
}

/**
 * The host profile for a connection through the bastion. With a connection token the password
 * comes first (the token, then the usual prompts); without, the normal order (keys, agent,
 * keyboard-interactive, password), so GMTerminal's own password / OTP / web approval prompts work.
 */
export function buildGmtProfile (spec: GmtTargetSpec): HostProfile {
    return {
        ...PROFILE_DEFAULTS,
        id: gmtProfileId(spec.server.id, spec.asset.id, spec.account.id),
        name: `${spec.account.name}@${spec.asset.name} (${spec.server.label})`,
        group: `GMTerminal/${spec.server.label}`,
        host: spec.host,
        port: spec.port,
        user: buildSelector(spec.user, spec.account, spec.asset.id),
        auth: spec.useToken ? 'password' : 'auto',
        privateKeys: [],
        jumpHosts: [],
        forwards: [],
        loginScripts: [],
        icon: 'shield',
        source: 'quick',
        unsupported: [],
    }
}

/** The asset `query` names: its id, or its name (case-insensitive) when only one has it */
export function findAsset (assets: readonly GmtAsset[], query: string): GmtAsset | { error: string } {
    const byId = assets.find(a => a.id.toLowerCase() === query.toLowerCase())
    if (byId) {
        return byId
    }
    const named = assets.filter(a => a.name === query || a.name.toLowerCase() === query.toLowerCase())
    if (named.length === 1) {
        return named[0]
    }
    return { error: named.length ? t('Several assets are called {0}; use the asset id.', query) : t('No asset {0} that you may open.', query) }
}

/**
 * The account `wanted` names on an asset (id, name, then login name); without one, the only
 * account. Undefined when the user has to pick.
 */
export function findAccount (asset: GmtAsset, wanted?: string): GmtAccount | undefined {
    if (wanted) {
        return asset.accounts.find(a => a.id.toLowerCase() === wanted.toLowerCase() || a.name === wanted)
            ?? asset.accounts.find(a => a.username === wanted)
    }
    return asset.accounts.length === 1 ? asset.accounts[0] : undefined
}

/** A parsed `connect` URI */
export interface GmtConnectRequest {
    /** Canonical server URL */
    server: string
    asset: string
    account?: string
}

/** Query parameters that would carry a secret: a link with one is refused outright */
const SECRET_PARAM = /pass|token|secret|key|otp|cred|auth/i
const MAX_PARAM = 512

/**
 * Reads `server=&asset=&account=` of `vscode://kopensource.dari-ssh/connect`. The link opens
 * nothing by itself: the caller matches the server and asks the user. A link that tries to carry
 * a secret (a token, a password) is refused: GMTerminal links never need one.
 */
export function parseConnectQuery (query: string): GmtConnectRequest | { error: string } {
    const params = new URLSearchParams(query)
    for (const name of params.keys()) {
        if (SECRET_PARAM.test(name)) {
            return { error: t('The link carries a secret ({0}). Dari SSH never takes passwords or tokens from links.', name) }
        }
    }
    const get = (name: string): string | undefined => {
        const all = params.getAll(name)
        if (all.length > 1) {
            return undefined
        }
        const v = all[0]?.trim()
        return v && v.length <= MAX_PARAM && !/\p{Cc}/u.test(v) ? v : undefined
    }
    const rawServer = get('server')
    const server = rawServer ? normalizeServerUrl(rawServer) : undefined
    if (!server) {
        return { error: t('The link has no valid GMTerminal server address.') }
    }
    const asset = get('asset')
    if (!asset) {
        return { error: t('The link does not say which asset to open.') }
    }
    if (params.has('account') && !get('account')) {
        return { error: t('The link has an invalid account.') }
    }
    const account = get('account')
    return { server, asset, ...(account ? { account } : {}) }
}

/** The registered server with this canonical URL */
export function matchServer (servers: readonly GmtServer[], url: string): GmtServer | undefined {
    const wanted = normalizeServerUrl(url)
    return wanted ? servers.find(s => normalizeServerUrl(s.url) === wanted) : undefined
}

/** A short label for a server URL: its host (and port), e.g. `gmt.example.com` */
export function serverLabel (url: string): string {
    try {
        const u = new URL(url)
        return u.host + (u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '')
    } catch {
        return url
    }
}
