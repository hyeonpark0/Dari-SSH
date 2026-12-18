/**
 * Sidebar host list (UI-01…08). Replaces Tabby's "Profiles & connections" tab.
 * Sections: my hosts (settings) and ~/.ssh/config; groups from the `group` path ("Prod/Web")
 * and, for my hosts, the groups kept while empty in dari.hostGroups (UI-40).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { escapeMarkdown } from '../core/util'
import { describeProfile, HostProfile, isFtpHost } from '../config/profile'
import { savedChildNames } from '../config/groupMove'
import { ProfileStore } from '../config/profileStore'
import { ConnectionManager } from '../ssh/connectionManager'
import { ActiveForward } from '../forward/forwarder'
import { describeForward } from '../forward/spec'
import type { HostStatusSource } from './hostListStatus'
import type { HostStatusEntry } from '../ssh/hostListStatus'

export type Node = SectionNode | GroupNode | HostNode | ForwardNode

export class SectionNode {
    readonly kind = 'section'
    constructor (readonly label: string, readonly source: 'settings' | 'sshConfig', readonly hosts: HostProfile[]) { }
}

export class GroupNode {
    readonly kind = 'group'
    constructor (readonly key: string, readonly label: string, readonly hosts: HostProfile[], readonly depth: number) { }

    /** "settings" (my hosts) or "sshConfig" */
    get source (): string {
        return this.key.split('/')[0]
    }

    /** Full group path, e.g. "Prod/Web" */
    get path (): string {
        return this.key.split('/').slice(1).join('/')
    }
}

export class HostNode {
    readonly kind = 'host'
    constructor (readonly profile: HostProfile) { }
}

export class ForwardNode {
    readonly kind = 'forward'
    constructor (readonly profile: HostProfile, readonly forward: ActiveForward) { }
}

/** Commands receive either a tree node or nothing (palette); normalize to a profile. */
export function profileFromArg (arg: unknown): HostProfile | undefined {
    if (arg instanceof HostNode) {
        return arg.profile
    }
    return undefined
}

function groupPath (p: HostProfile): string[] {
    return (p.group ?? '').split('/').map(s => s.trim()).filter(Boolean)
}

/**
 * Direct children of a set of hosts at a given group depth: sub-groups first, then hosts.
 * `saved` (my hosts only) adds the groups kept while empty (UI-40).
 */
function childrenOf (hosts: HostProfile[], depth: number, keyPrefix: string, saved: readonly string[] = []): Node[] {
    const groups = new Map<string, HostProfile[]>()
    for (const name of savedChildNames(saved, keyPrefix.split('/').slice(1).join('/'))) {
        groups.set(name, [])
    }
    const direct: HostProfile[] = []
    for (const h of hosts) {
        const g = groupPath(h)
        if (g.length > depth) {
            const name = g[depth]
            groups.set(name, [...(groups.get(name) ?? []), h])
        } else {
            direct.push(h)
        }
    }
    const groupNodes = [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, hs]) => new GroupNode(`${keyPrefix}/${name}`, name, hs, depth + 1))
    const hostNodes = direct
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(h => new HostNode(h))
    return [...groupNodes, ...hostNodes]
}

export class HostTreeProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<Node | undefined>()
    readonly onDidChangeTreeData = this.changeEmitter.event
    private readonly disposables: vscode.Disposable[] = []

    constructor (
        private readonly store: ProfileStore,
        private readonly manager: ConnectionManager,
        private readonly status?: HostStatusSource,
        /** CONN-35: connection state of FTP hosts */
        private readonly ftp?: { isConnected (hostId: string): boolean, readonly onDidChange: vscode.Event<string> },
    ) {
        this.disposables.push(store.onDidChange(() => this.refresh()))
        if (ftp) {
            this.disposables.push(ftp.onDidChange(() => this.refresh()))
        }
        const sub = manager.onDidChange(() => this.refresh())
        this.disposables.push(new vscode.Disposable(() => sub.dispose()))
        if (status) {
            this.disposables.push(status.onDidChange(() => this.refresh()))
        }
    }

    refresh (): void {
        this.changeEmitter.fire(undefined)
    }

    getChildren (node?: Node): Node[] {
        if (!node) {
            const mine = this.store.userHosts()
            const fromConfig = this.store.sshConfigHosts()
            if (!fromConfig.length) {
                return childrenOf(mine, 0, 'settings', this.store.savedGroups())
            }
            const sections: Node[] = []
            if (mine.length || this.store.savedGroups().length) {
                sections.push(new SectionNode(t('My hosts'), 'settings', mine))
            }
            sections.push(new SectionNode('~/.ssh/config', 'sshConfig', fromConfig))
            return sections
        }
        if (node instanceof SectionNode) {
            return childrenOf(node.hosts, 0, node.source, this.savedOf(node.source))
        }
        if (node instanceof GroupNode) {
            return childrenOf(node.hosts, node.depth, node.key, this.savedOf(node.source))
        }
        if (node instanceof HostNode) {
            return this.forwardsOf(node.profile).map(f => new ForwardNode(node.profile, f))
        }
        return []
    }

    /** Every group row of my hosts, depth first, with the item the sidebar shows (tests) */
    myGroups (): { path: string, item: vscode.TreeItem }[] {
        const out: { path: string, item: vscode.TreeItem }[] = []
        const walk = (nodes: Node[]): void => {
            for (const n of nodes) {
                if (n instanceof SectionNode && n.source === 'settings') {
                    walk(this.getChildren(n))
                } else if (n instanceof GroupNode && n.source === 'settings') {
                    out.push({ path: n.path, item: this.getTreeItem(n) })
                    walk(this.getChildren(n))
                }
            }
        }
        walk(this.getChildren())
        return out
    }

    private savedOf (source: string): string[] {
        return source === 'settings' ? this.store.savedGroups() : []
    }

    private forwardsOf (p: HostProfile): ActiveForward[] {
        return this.manager.get(p.id)?.forwards.list() ?? []
    }

    getTreeItem (node: Node): vscode.TreeItem {
        if (node instanceof ForwardNode) {
            return this.forwardItem(node)
        }
        if (node instanceof SectionNode) {
            return this.sectionItem(node)
        }
        if (node instanceof GroupNode) {
            return this.groupItem(node)
        }
        return this.hostItem(node)
    }

    private forwardItem (node: ForwardNode): vscode.TreeItem {
        const f = node.forward
        const item = new vscode.TreeItem(describeForward(f.spec, f.actualPort), vscode.TreeItemCollapsibleState.None)
        item.id = `forward:${node.profile.id}:${f.id}`
        item.contextValue = f.spec.type === 'remote' ? 'forward.remote' : 'forward.local'
        const parts = [f.state === 'starting' ? t('Starting') : f.state === 'error' ? t('Error') : t('Connections: {0}', f.connections)]
        if (f.spec.description) {
            parts.push(f.spec.description)
        }
        item.description = parts.join(' · ')
        item.tooltip = [
            describeForward(f.spec, f.actualPort),
            f.spec.description,
            f.fromProfile ? t('(started automatically from host settings)') : undefined,
        ].filter(Boolean).join('\n')
        item.iconPath = new vscode.ThemeIcon(f.state === 'error' ? 'error' : 'arrow-swap', f.state === 'active' ? new vscode.ThemeColor('charts.blue') : undefined)
        return item
    }

    private sectionItem (node: SectionNode): vscode.TreeItem {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded)
        item.id = `section:${node.source}`
        item.contextValue = `section.${node.source}`
        item.iconPath = new vscode.ThemeIcon(node.source === 'sshConfig' ? 'file-code' : 'account')
        item.description = `${node.hosts.length}`
        return item
    }

    private groupItem (node: GroupNode): vscode.TreeItem {
        // UI-40: a group kept while empty has nothing to expand
        const empty = !this.getChildren(node).length
        const item = new vscode.TreeItem(node.label, empty ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Expanded)
        item.id = `group:${node.key}`
        item.contextValue = node.source === 'settings' ? 'group.settings' : 'group.sshConfig'
        item.iconPath = vscode.ThemeIcon.Folder
        if (empty) {
            item.description = t('no hosts')
        }
        return item
    }

    private hostItem (node: HostNode): vscode.TreeItem {
        const p = node.profile
        const ftpHost = isFtpHost(p)
        const connected = ftpHost ? !!this.ftp?.isConnected(p.id) : this.manager.isConnected(p.id)
        const hasForwards = this.forwardsOf(p).length > 0
        const item = new vscode.TreeItem(p.name, hasForwards ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None)
        item.id = `host:${p.source}:${p.id}`
        item.description = connected ? t('{0}  ● connected', describeProfile(p)) : describeProfile(p)
        // FTP hosts: files only, so the menus show no terminal, forwards or server tools
        // FTPS hosts (.tls) also get "Replace Trusted FTPS Certificate…" (SEC-29)
        const tls = p.protocol === 'ftps' || p.protocol === 'ftps-implicit' ? '.tls' : ''
        item.contextValue = `${ftpHost ? 'ftp' : 'host'}.${p.source}${tls}${connected ? '.connected' : ''}`
        item.iconPath = new vscode.ThemeIcon(
            p.icon ?? (ftpHost ? 'cloud' : connected ? 'vm-running' : 'vm'),
            connected ? new vscode.ThemeColor('charts.green') : p.color ? new vscode.ThemeColor(p.color) : undefined,
        )
        // Server status of a connected host: the reading first (the end is cut off in a narrow sidebar)
        const status = connected ? this.status?.get(p.id) : undefined
        const reading = status?.reading
        if (status && this.status) {
            item.resourceUri = this.status.resourceUri(p.id)
        }
        if (reading?.text) {
            item.description = `● ${reading.text}  ${describeProfile(p)}`
            if (reading.brief.high) {
                item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('dari.hostStatusWarningForeground'))
            }
        }
        item.tooltip = this.hostTooltip(p, status)
        return item
    }

    /** Host tooltip: address, auth or protocol, notes, and the server status lines of a connected host */
    private hostTooltip (p: HostProfile, status: HostStatusEntry | undefined): vscode.MarkdownString {
        const tip = new vscode.MarkdownString()
        tip.appendMarkdown(`**${escapeMarkdown(p.name)}**\n\n`)
        tip.appendText(`${describeProfile(p)}\n`)
        if (isFtpHost(p)) {
            const kind = p.protocol === 'ftp' ? t('FTP (unencrypted)') : p.protocol === 'ftps-implicit' ? t('FTPS (implicit TLS)') : t('FTPS (explicit TLS)')
            tip.appendText(t('Protocol: {0} (files only)', kind) + '\n')
        } else {
            tip.appendText((p.privateKeys.length ? t('Authentication: {0} (keys: {1})', p.auth, p.privateKeys.join(', ')) : t('Authentication: {0}', p.auth)) + '\n')
        }
        if (p.remotePath) {
            tip.appendText(t('Remote path: {0}', p.remotePath) + '\n')
        }
        if (p.source === 'sshConfig') {
            tip.appendText(t('Imported from ~/.ssh/config (read-only)') + '\n')
        }
        if (p.unsupported.length) {
            tip.appendText(t('Settings not supported yet: {0}', p.unsupported.join(', ')) + '\n')
        }
        const statusLines = status ? this.status?.tooltipLines(p.id) : undefined
        if (statusLines?.length) {
            tip.appendMarkdown('\n---\n\n')
            tip.appendText(statusLines.join('\n') + '\n')
        }
        return tip
    }

    dispose (): void {
        this.changeEmitter.dispose()
        for (const d of this.disposables) {
            d.dispose()
        }
    }
}
