/**
 * UI-10: moving hosts and whole groups between groups. Groups only exist as the `group` path of
 * hosts ("Prod/Web"), so every move is a set of `group` changes. No `vscode` import (unit tested).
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

/** Every group path in use, including parents ("Prod", "Prod/Web"), sorted. */
export function allGroups (hosts: GroupedHost[]): string[] {
    const set = new Set<string>()
    for (const h of hosts) {
        const parts = normalizeGroup(h.group)?.split('/') ?? []
        for (let i = 1; i <= parts.length; i++) {
            set.add(parts.slice(0, i).join('/'))
        }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
}
