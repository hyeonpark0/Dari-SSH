/**
 * UI-10: move hosts and groups in the sidebar — drag and drop, or "Move to Group…" / "Rename
 * Group…" for the keyboard. Only my hosts (settings) move; ~/.ssh/config hosts are read-only.
 * UI-40: "New Group…" makes a group before any host is in it; "Delete Group" removes one.
 * TERM-32: local files and folders dropped on a host are uploaded to it (terminalDrop.ts).
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { mustConfirm, testOnly } from '../core/unattended'
import {
    allGroups, checkNewGroup, deleteGroup, GroupChanges, GroupNameProblem, moveGroup, moveHosts, moveSavedGroups, normalizeGroup,
    pruneSavedGroups, renameGroup, renameSavedGroups,
} from '../config/groupMove'
import { CommandContext } from './common'
import type { Register } from './commands'
import { GroupNode, HostNode, Node, SectionNode } from './hostTree'
import { dropOnHost } from './terminalDrop'

const MIME = 'application/vnd.code.tree.dari.hosts'
/** Files from the OS or the Explorer */
const URI_LIST = 'text/uri-list'

/** Writes the hosts' new groups, then the saved (empty) groups: `saved` if given, without those hosts now fill */
async function apply (ctx: CommandContext, changes: GroupChanges, saved?: string[]): Promise<void> {
    await ctx.store.updateHosts(new Map([...changes].map(([id, group]) => [id, { group }])))
    const before = ctx.store.savedGroups()
    const next = pruneSavedGroups(ctx.store.userHosts(), saved ?? before)
    if (next.join('\n') !== before.join('\n')) {
        await ctx.store.setSavedGroups(next)
    }
}

/** Every group of my hosts, the empty ones included */
function knownGroups (ctx: CommandContext): string[] {
    return allGroups(ctx.store.userHosts(), ctx.store.savedGroups())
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
    readonly dropMimeTypes = [MIME, URI_LIST]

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
            const files = data.get(URI_LIST)
            if (files) {
                if (target instanceof HostNode) {
                    await dropOnHost(this.ctx, target.profile, await files.asString())
                } else {
                    void vscode.window.showInformationMessage(t('SSH: drop files on a host to upload them there.'))
                }
            }
            return
        }
        const to = targetGroup(target)
        if (to === null || nodes.some(n => (n instanceof HostNode && n.profile.source !== 'settings') || (n instanceof GroupNode && n.source !== 'settings'))) {
            readOnlyNotice()
            return
        }
        const hosts = this.ctx.store.userHosts()
        let saved = this.ctx.store.savedGroups()
        const changes: GroupChanges = new Map()
        const ids = nodes.filter((n): n is HostNode => n instanceof HostNode).map(n => n.profile.id)
        for (const [id, group] of moveHosts(hosts, ids, to)) {
            changes.set(id, group)
        }
        for (const g of nodes.filter((n): n is GroupNode => n instanceof GroupNode)) {
            const moved = moveGroup(hosts, g.path, to)
            const movedSaved = moveSavedGroups(saved, g.path, to)
            if (typeof moved === 'string' || typeof movedSaved === 'string') {
                void vscode.window.showWarningMessage(t('SSH: a group can\'t be moved into itself.'))
                return
            }
            for (const [id, group] of moved) {
                changes.set(id, group)
            }
            saved = movedSaved
        }
        await apply(this.ctx, changes, saved)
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
    const existing = knownGroups(ctx).filter(g => g !== current).map(g => ({ label: `$(folder) ${g}`, group: g as string | undefined }))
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

/** Scripted: `{ hosts: [ids], group }`; no group = the top level. Returns how many hosts moved. */
interface MoveArgs { hosts?: string[], group?: string }

async function moveToGroup (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<number | undefined> {
    if (isArgs(clicked)) {
        const a = clicked as MoveArgs
        const changes = moveHosts(ctx.store.userHosts(), a.hosts ?? [], a.group)
        await apply(ctx, changes)
        return changes.size
    }
    let ids = hostsFrom(ctx, clicked, selected)
    if (!ids.length) {
        const picks = await vscode.window.showQuickPick(ctx.store.userHosts().map(h => ({ label: h.name, description: h.group, id: h.id })), { title: t('SSH: Move to group'), canPickMany: true })
        ids = picks?.map(p => p.id) ?? []
    }
    if (!ids.length) {
        return undefined
    }
    const group = await pickGroup(ctx, t('SSH: Move {0} host(s) to group', ids.length))
    if (group === null) {
        return undefined
    }
    const changes = moveHosts(ctx.store.userHosts(), ids, group)
    await apply(ctx, changes)
    return changes.size
}

/** A plain argument object from executeCommand, not a tree node */
function isArgs (arg: unknown): boolean {
    return !!arg && typeof arg === 'object' && !(arg instanceof GroupNode) && !(arg instanceof HostNode) && !(arg instanceof SectionNode)
}

/**
 * Scripted rename: `{ from, to }` (full paths; an empty `to` lifts the contents to the top level).
 * SEC-26: outside test mode `to` only fills in the name box.
 */
interface RenameArgs { from?: string, to?: string }

async function renameGroupCommand (ctx: CommandContext, clicked: unknown): Promise<string | undefined> {
    const a: RenameArgs = isArgs(clicked) ? clicked as RenameArgs : {}
    let from = clicked instanceof GroupNode && clicked.source === 'settings' ? clicked.path : normalizeGroup(a.from)
    if (!from) {
        from = await vscode.window.showQuickPick(knownGroups(ctx), { title: t('SSH: Rename group') })
    }
    if (!from) {
        return undefined
    }
    const to = testOnly(ctx.testMode, a.to, undefined) ?? await vscode.window.showInputBox({
        title: t('SSH: Rename group {0}', from),
        prompt: t('New name; a full path moves it (e.g. Prod/Web). Empty: hosts go to the top level'),
        value: a.to ?? from,
        ignoreFocusOut: true,
    })
    if (to === undefined) {
        return undefined
    }
    await apply(ctx, renameGroup(ctx.store.userHosts(), from, to), renameSavedGroups(ctx.store.savedGroups(), from, to))
    return normalizeGroup(to) ?? ''
}

function problemText (problem: GroupNameProblem, path: string): string {
    switch (problem) {
        case 'empty':
            return t('Enter a name')
        case 'slash':
            return t('A group name can\'t start or end with "/" or have an empty part between two "/"')
        case 'exists':
            return t('The group "{0}" already exists', path)
    }
}

/**
 * Scripted: `{ parent, name }`; parent = full path of the group to make it in (none: the top level).
 * SEC-26: outside test mode `name` only fills in the name box.
 */
interface NewGroupArgs { parent?: string, name?: string }
type NewGroupResult = { path: string } | { refused: GroupNameProblem }

/** Where a new group goes: in the clicked group, next to the clicked host, else at the top level */
function newGroupParent (arg: unknown): string | undefined {
    if (arg instanceof GroupNode) {
        return arg.source === 'settings' ? arg.path : undefined
    }
    if (arg instanceof HostNode) {
        return arg.profile.source === 'settings' ? normalizeGroup(arg.profile.group) : undefined
    }
    return isArgs(arg) ? normalizeGroup((arg as NewGroupArgs).parent) : undefined
}

async function newGroup (ctx: CommandContext, arg: unknown): Promise<NewGroupResult | undefined> {
    const parent = newGroupParent(arg)
    const given = isArgs(arg) ? (arg as NewGroupArgs).name : undefined
    let name = testOnly(ctx.testMode, given, undefined)
    if (name === undefined) {
        name = await vscode.window.showInputBox({
            title: parent ? t('SSH: New group in {0}', parent) : t('SSH: New group'),
            prompt: t('Group name (use / for sub-groups, e.g. Prod/Web)'),
            value: given,
            ignoreFocusOut: true,
            validateInput: v => {
                const r = checkNewGroup(parent, v, knownGroups(ctx))
                return 'problem' in r ? problemText(r.problem, normalizeGroup([parent, v].filter(Boolean).join('/')) ?? v) : undefined
            },
        })
        if (name === undefined) {
            return undefined
        }
    }
    const r = checkNewGroup(parent, name, knownGroups(ctx))
    if ('problem' in r) {
        return { refused: r.problem }
    }
    await ctx.store.setSavedGroups(pruneSavedGroups(ctx.store.userHosts(), [...ctx.store.savedGroups(), r.path]))
    return { path: r.path }
}

/** Scripted: `{ path, confirm }`; `confirm: false` deletes a group that has hosts without asking (test mode only, SEC-26) */
interface DeleteGroupArgs { path?: string, confirm?: boolean }
type DeleteGroupResult = { path: string, movedHosts: number, movedTo: string } | { refused: 'notFound' | 'readOnly' }

async function deleteGroupCommand (ctx: CommandContext, arg: unknown): Promise<DeleteGroupResult | undefined> {
    if (arg instanceof GroupNode && arg.source !== 'settings') {
        readOnlyNotice()
        return { refused: 'readOnly' }
    }
    const a: DeleteGroupArgs = isArgs(arg) ? arg as DeleteGroupArgs : {}
    let path = arg instanceof GroupNode ? arg.path : normalizeGroup(a.path)
    if (!path && !isArgs(arg)) {
        path = await vscode.window.showQuickPick(knownGroups(ctx), { title: t('SSH: Delete group') })
    }
    if (!path) {
        return undefined
    }
    if (!knownGroups(ctx).includes(path)) {
        return { refused: 'notFound' }
    }
    const d = deleteGroup(ctx.store.userHosts(), ctx.store.savedGroups(), path)
    if (d.changes.size && mustConfirm(ctx.testMode, a.confirm)) {
        // Hosts are never deleted with a group: they move up one level
        const yes = t('Delete Group')
        const detail = d.parent
            ? t('Its {0} host(s) and sub-groups move up to "{1}". No host is deleted.', d.changes.size, d.parent)
            : t('Its {0} host(s) and sub-groups move up to the top level. No host is deleted.', d.changes.size)
        if (await vscode.window.showWarningMessage(t('Delete the group "{0}"?', path), { modal: true, detail }, yes) !== yes) {
            return undefined
        }
    }
    await apply(ctx, d.changes, d.saved)
    return { path, movedHosts: d.changes.size, movedTo: d.parent ?? '' }
}

export function registerMoveCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('moveToGroup', t('Move to group'), (clicked, selected) => moveToGroup(ctx, clicked, selected)),
        reg('renameGroup', t('Rename group'), clicked => renameGroupCommand(ctx, clicked)),
        reg('newGroup', t('New group'), arg => newGroup(ctx, arg)),
        reg('deleteGroup', t('Delete group'), arg => deleteGroupCommand(ctx, arg)),
    ]
}
