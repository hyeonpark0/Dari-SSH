/**
 * UI-10: moving hosts and whole groups between groups. Groups are the `group` path of hosts
 * ("Prod/Web"), so every move is a set of `group` changes. UI-40: a group with no hosts yet is
 * kept in `dari.hostGroups` ("saved groups") until a host moves in. No `vscode` import (unit tested).
 */

export interface GroupedHost {
    id: string
    group?: string
}

/** "Prod / Web/" → "Prod/Web"; empty → undefined (no group) */
export function normalizeGroup (group: string | undefined): string | undefined {
    const parts = (group ?? '').split('/').map(s => s.trim()).filter(Boolean)
    return parts.length ? parts.join('/') : undefined
}

function inGroup (host: GroupedHost, group: string): boolean {
    const g = normalizeGroup(host.group)
    return g === group || (g?.startsWith(group + '/') ?? false)
}

/** New group of each host whose group changes (undefined = no group). */
export type GroupChanges = Map<string, string | undefined>

export function moveHosts (hosts: GroupedHost[], ids: string[], target: string | undefined): GroupChanges {
    const to = normalizeGroup(target)
    const changes: GroupChanges = new Map()
    for (const h of hosts) {
        if (ids.includes(h.id) && normalizeGroup(h.group) !== to) {
            changes.set(h.id, to)
        }
    }
    return changes
}

/**
 * Moves group `source` (with its sub-groups) under `targetParent` (undefined = top level).
 * Returns an error string when the group would end up inside itself.
 */
export function moveGroup (hosts: GroupedHost[], source: string, targetParent: string | undefined): GroupChanges | string {
    const from = normalizeGroup(source)
    if (!from) {
        return new Map()
    }
    const parent = normalizeGroup(targetParent)
    if (parent && (parent === from || parent.startsWith(from + '/'))) {
        return 'into itself'
    }
    const name = from.split('/').pop()!
    return renameGroup(hosts, from, parent ? `${parent}/${name}` : name)
}

/** Renames group `from` to `to` (a full path), keeping the hosts' sub-groups. */
export function renameGroup (hosts: GroupedHost[], from: string, to: string | undefined): GroupChanges {
    const src = normalizeGroup(from)
    const dst = normalizeGroup(to)
    const changes: GroupChanges = new Map()
    if (!src || src === dst) {
        return changes
    }
    for (const h of hosts) {
        if (!inGroup(h, src)) {
            continue
        }
        const rest = normalizeGroup(h.group)!.slice(src.length).replace(/^\//, '')
        changes.set(h.id, normalizeGroup([dst, rest].filter(Boolean).join('/')))
    }
    return changes
}

/** Every group path in use by hosts or saved (empty groups), including parents ("Prod", "Prod/Web"), sorted. */
export function allGroups (hosts: GroupedHost[], saved: readonly string[] = []): string[] {
    const set = new Set<string>()
    for (const g of [...hosts.map(h => h.group), ...saved]) {
        const parts = normalizeGroup(g)?.split('/') ?? []
        for (let i = 1; i <= parts.length; i++) {
            set.add(parts.slice(0, i).join('/'))
        }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
}

/** Names of the saved groups directly below `parent` (undefined = top level), e.g. "Web" for "Prod/Web" in "Prod". */
export function savedChildNames (saved: readonly string[], parent: string | undefined): string[] {
    const base = normalizeGroup(parent)
    const names = new Set<string>()
    for (const s of saved) {
        const g = normalizeGroup(s)
        if (!g) {
            continue
        }
        const rest = base ? (g.startsWith(base + '/') ? g.slice(base.length + 1) : undefined) : g
        if (rest) {
            names.add(rest.split('/')[0])
        }
    }
    return [...names]
}

/** Why a new group name is refused: no name, a slash at either end (or an empty part), or the group exists. */
export type GroupNameProblem = 'empty' | 'slash' | 'exists'

/** Full path of a new group `name` (may hold "/" for sub-groups) under `parent`, or why it can't be made. */
export function checkNewGroup (parent: string | undefined, name: string, existing: readonly string[]): { path: string } | { problem: GroupNameProblem } {
    const n = name.trim()
    if (!n) {
        return { problem: 'empty' }
    }
    if (n.split('/').some(part => !part.trim())) {
        return { problem: 'slash' }
    }
    const path = normalizeGroup([normalizeGroup(parent), n].filter(Boolean).join('/'))!
    return existing.includes(path) ? { problem: 'exists' } : { path }
}

/** Hosts with `changes` applied */
export function applyGroupChanges<T extends GroupedHost> (hosts: T[], changes: GroupChanges): T[] {
    return hosts.map(h => (changes.has(h.id) ? { ...h, group: changes.get(h.id) } : h))
}

/** Saved groups worth keeping: normalized, once each, and only those no host is in (or below) yet. */
export function pruneSavedGroups (hosts: GroupedHost[], saved: readonly string[]): string[] {
    const keep: string[] = []
    for (const s of saved) {
        const g = normalizeGroup(s)
        if (g && !keep.includes(g) && !hosts.some(h => inGroup(h, g))) {
            keep.push(g)
        }
    }
    return keep.sort((a, b) => a.localeCompare(b))
}

/** Saved groups after renaming group `from` to `to` (sub-groups follow; an empty `to` lifts them to the top). */
export function renameSavedGroups (saved: readonly string[], from: string, to: string | undefined): string[] {
    const src = normalizeGroup(from)
    const dst = normalizeGroup(to)
    return saved.map(s => {
        const g = normalizeGroup(s)
        if (!src || !g || !(g === src || g.startsWith(src + '/'))) {
            return g
        }
        return normalizeGroup([dst, g.slice(src.length).replace(/^\//, '')].filter(Boolean).join('/'))
    }).filter((g): g is string => !!g)
}

/** Saved groups after moving group `source` under `targetParent` (undefined = top level), like moveGroup. */
export function moveSavedGroups (saved: readonly string[], source: string, targetParent: string | undefined): string[] | string {
    const from = normalizeGroup(source)
    const parent = normalizeGroup(targetParent)
    if (!from) {
        return [...saved]
    }
    if (parent && (parent === from || parent.startsWith(from + '/'))) {
        return 'into itself'
    }
    const name = from.split('/').pop()!
    return renameSavedGroups(saved, from, parent ? `${parent}/${name}` : name)
}

export interface GroupDeletion {
    /** Group of each host that moves up */
    changes: GroupChanges
    /** Saved groups afterwards (already pruned) */
    saved: string[]
    /** Where the hosts and sub-groups go: the parent group, undefined = top level */
    parent: string | undefined
}

/**
 * Deletes group `path`. Its hosts and sub-groups move up one level (into the parent group, or to
 * the top), so no host is ever removed; an empty group simply goes away. The parent stays.
 */
export function deleteGroup (hosts: GroupedHost[], saved: readonly string[], path: string): GroupDeletion {
    const g = normalizeGroup(path)
    const parent = g?.includes('/') ? g.slice(0, g.lastIndexOf('/')) : undefined
    if (!g) {
        return { changes: new Map(), saved: pruneSavedGroups(hosts, saved), parent }
    }
    const changes = renameGroup(hosts, g, parent)
    // A saved `g` becomes its parent, which keeps the parent visible when nothing else does
    const next = renameSavedGroups(saved, g, parent)
    return { changes, saved: pruneSavedGroups(applyGroupChanges(hosts, changes), next), parent }
}
