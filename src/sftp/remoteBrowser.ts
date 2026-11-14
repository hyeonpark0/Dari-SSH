/**
 * SFTP-25: model of the remote path browser (a QuickPick that walks the server's folders).
 * No `vscode` import — the item list and path handling are unit tested; src/ui/remoteBrowser.ts
 * renders it.
 */
import { posix as posixPath } from 'path'

export type BrowseMode = 'folder' | 'file'

export type EntryType = 'directory' | 'file' | 'other'

export interface BrowserEntry {
    name: string
    type: EntryType
}

export type BrowserItem =
    | { kind: 'select', path: string }
    | { kind: 'up', path: string }
    | { kind: 'home', path: string }
    | { kind: 'directory', name: string, path: string }
    | { kind: 'file', name: string, path: string }

/** Folders first, then files; each sorted case-insensitively with dot entries last. */
function compareEntries (a: BrowserEntry, b: BrowserEntry): number {
    const rank = (e: BrowserEntry): number => (e.type === 'directory' ? 0 : 1) * 2 + (e.name.startsWith('.') ? 1 : 0)
    return rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
}

/**
 * Items for one folder: "select this folder" (folder mode), "..", home (when elsewhere), then
 * sub-folders and — in file mode — files.
 */
export function browserItems (current: string, entries: BrowserEntry[], mode: BrowseMode, home?: string): BrowserItem[] {
    const items: BrowserItem[] = []
    if (mode === 'folder') {
        items.push({ kind: 'select', path: current })
    }
    if (current !== '/') {
        items.push({ kind: 'up', path: posixPath.dirname(current) })
    }
    if (home && home !== current) {
        items.push({ kind: 'home', path: home })
    }
    for (const e of [...entries].sort(compareEntries)) {
        const path = posixPath.join(current, e.name)
        if (e.type === 'directory') {
            items.push({ kind: 'directory', name: e.name, path })
        } else if (mode === 'file' && e.type === 'file') {
            items.push({ kind: 'file', name: e.name, path })
        }
    }
    return items
}

/**
 * A path typed into the browser: absolute (`/etc`), home-relative (`~/app`) or relative to the
 * current folder (`sub/dir`, `..`). Returns undefined for input that is just a filter.
 */
export function typedPath (current: string, input: string, home?: string): string | undefined {
    const v = input.trim()
    if (v.startsWith('/')) {
        return posixPath.normalize(v)
    }
    if ((v === '~' || v.startsWith('~/')) && home) {
        return posixPath.normalize(posixPath.join(home, v.slice(1)))
    }
    if (v === '..' || v.startsWith('../') || v.startsWith('./') || v.includes('/')) {
        return posixPath.normalize(posixPath.join(current, v))
    }
    return undefined
}
