/**
 * UI-10: move hosts and groups in the sidebar — drag and drop, or "Move to Group…" / "Rename
 * Group…" for the keyboard. Only my hosts (settings) move; ~/.ssh/config hosts are read-only.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { allGroups, GroupChanges, moveGroup, moveHosts, normalizeGroup, renameGroup } from '../config/groupMove'
import { CommandContext } from './common'
import type { Register } from './commands'
import { GroupNode, HostNode, Node, SectionNode } from './hostTree'

const MIME = 'application/vnd.code.tree.dari.hosts'

async function apply (ctx: CommandContext, changes: GroupChanges): Promise<void> {
    await ctx.store.updateHosts(new Map([...changes].map(([id, group]) => [id, { group }])))
}

function readOnlyNotice (): void {
    void vscode.window.showInformationMessage(t('SSH: ~/.ssh/config hosts can\'t be moved. Use "Copy to my hosts" first.'))
}

/** Group a drop target stands for: undefined = top level of my hosts, null = not a valid target */
function targetGroup (target: Node | undefined): string | undefined | null {
    if (!target) {
        return undefined
    }
    if (target instanceof SectionNode) {
        return target.source === 'settings' ? undefined : null
    }
    if (target instanceof GroupNode) {
        return target.source === 'settings' ? target.path : null
    }
    if (target instanceof HostNode) {
        return target.profile.source === 'settings' ? normalizeGroup(target.profile.group) : null
    }
    return null
}

export class HostDragAndDrop implements vscode.TreeDragAndDropController<Node> {
    readonly dragMimeTypes = [MIME]
    readonly dropMimeTypes = [MIME]

    constructor (private readonly ctx: CommandContext) { }

    handleDrag (source: readonly Node[], data: vscode.DataTransfer): void {
        const movable = source.filter(n => n instanceof HostNode || n instanceof GroupNode)
        if (movable.length) {
            data.set(MIME, new vscode.DataTransferItem(movable))
        }
    }

    async handleDrop (target: Node | undefined, data: vscode.DataTransfer): Promise<void> {
        const nodes = data.get(MIME)?.value as Node[] | undefined
        if (!nodes?.length) {
            return
        }
        const to = targetGroup(target)
        if (to === null || nodes.some(n => (n instanceof HostNode && n.profile.source !== 'settings') || (n instanceof GroupNode && n.source !== 'settings'))) {
            readOnlyNotice()
            return
        }
        const hosts = this.ctx.store.userHosts()
        const changes: GroupChanges = new Map()
        const ids = nodes.filter((n): n is HostNode => n instanceof HostNode).map(n => n.profile.id)
        for (const [id, group] of moveHosts(hosts, ids, to)) {
            changes.set(id, group)
        }
        for (const g of nodes.filter((n): n is GroupNode => n instanceof GroupNode)) {
            const moved = moveGroup(hosts, g.path, to)
            if (typeof moved === 'string') {
                void vscode.window.showWarningMessage(t('SSH: a group can\'t be moved into itself.'))
                return
            }
            for (const [id, group] of moved) {
                changes.set(id, group)
            }
        }
        await apply(this.ctx, changes)
    }
}

/** Tree commands get (clicked, selected[]); the palette gets nothing */
function hostsFrom (ctx: CommandContext, clicked: unknown, selected: unknown): string[] {
    const nodes = (Array.isArray(selected) && selected.length ? selected : [clicked]).filter((n): n is HostNode => n instanceof HostNode)
    return nodes.filter(n => n.profile.source === 'settings').map(n => n.profile.id)
}

export async function pickGroup (ctx: CommandContext, title: string, current?: string): Promise<string | undefined | null> {
    const none = { label: `$(circle-slash) ${t('(no group)')}`, group: undefined as string | undefined }
    const create = { label: `$(add) ${t('New group…')}`, group: undefined as string | undefined, create: true }
    const existing = allGroups(ctx.store.userHosts()).filter(g => g !== current).map(g => ({ label: `$(folder) ${g}`, group: g as string | undefined }))
    const pick = await vscode.window.showQuickPick<{ label: string, group: string | undefined, create?: boolean }>([none, ...existing, create], { title })
    if (!pick) {
        return null
    }
    if (pick.create) {
        const name = await vscode.window.showInputBox({ title, prompt: t('Group name (use / for sub-groups, e.g. Prod/Web)'), ignoreFocusOut: true, validateInput: v => (normalizeGroup(v) ? undefined : t('Enter a name')) })
        return name === undefined ? null : normalizeGroup(name)
    }
    return pick.group
}

async function moveToGroup (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    let ids = hostsFrom(ctx, clicked, selected)
    if (!ids.length) {
        const picks = await vscode.window.showQuickPick(ctx.store.userHosts().map(h => ({ label: h.name, description: h.group, id: h.id })), { title: t('SSH: Move to group'), canPickMany: true })
        ids = picks?.map(p => p.id) ?? []
    }
    if (!ids.length) {
        return
    }
    const group = await pickGroup(ctx, t('SSH: Move {0} host(s) to group', ids.length))
    if (group !== null) {
        await apply(ctx, moveHosts(ctx.store.userHosts(), ids, group))
    }
}

async function renameGroupCommand (ctx: CommandContext, clicked: unknown): Promise<void> {
    let from = clicked instanceof GroupNode && clicked.source === 'settings' ? clicked.path : undefined
    if (!from) {
        const pick = await vscode.window.showQuickPick(allGroups(ctx.store.userHosts()), { title: t('SSH: Rename group') })
        from = pick
    }
    if (!from) {
        return
    }
    const to = await vscode.window.showInputBox({
        title: t('SSH: Rename group {0}', from),
        prompt: t('New name; a full path moves it (e.g. Prod/Web). Empty: hosts go to the top level'),
        value: from,
        ignoreFocusOut: true,
    })
    if (to !== undefined) {
        await apply(ctx, renameGroup(ctx.store.userHosts(), from, to))
    }
}

export function registerMoveCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('moveToGroup', t('Move to group'), (clicked, selected) => moveToGroup(ctx, clicked, selected)),
        reg('renameGroup', t('Rename group'), clicked => renameGroupCommand(ctx, clicked)),
    ]
}
