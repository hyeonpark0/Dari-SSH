/**
 * SFTP-18: what the change poller looks at. SFTP has no change notification and nothing runs on
 * the server, so watched folders are listed again every few seconds and compared.
 *
 * VS Code watches an opened remote folder recursively. Listing a whole tree every few seconds is
 * out of the question, so a recursive watch polls its root plus the folders below it that VS Code
 * itself listed (the explorer lists a folder when it is expanded) — the most recent ones, up to a
 * limit. VS Code's watcher excludes (`files.watcherExclude`, e.g. `** /node_modules/* /**`) are kept
 * out. No `vscode` import: unit tested.
 */
import { posix as posixPath } from 'path'

/** child name → kind:size:mtime */
export type Listing = Map<string, string>

export interface ListingDiff {
    created: string[]
    changed: string[]
    deleted: string[]
}

export interface StatLike {
    kind?: string | null
    size: number
    mtimeMs: number
}

export function entrySignature (stat: StatLike): string {
    return `${stat.kind ?? '?'}:${stat.size}:${stat.mtimeMs}`
}

export function listingOf (entries: readonly { name: string, stat: StatLike }[]): Listing {
    return new Map(entries.map(e => [e.name, entrySignature(e.stat)]))
}

export function diffListing (before: Listing, now: Listing): ListingDiff {
    const diff: ListingDiff = { created: [], changed: [], deleted: [] }
    for (const [name, sig] of now) {
        const old = before.get(name)
        if (old === undefined) {
            diff.created.push(name)
        } else if (old !== sig) {
            diff.changed.push(name)
        }
    }
    for (const name of before.keys()) {
        if (!now.has(name)) {
            diff.deleted.push(name)
        }
    }
    return diff
}

/** `p` is strictly below `root` (both absolute POSIX paths) */
export function isBelow (root: string, p: string): boolean {
    const base = root.endsWith('/') ? root : root + '/'
    return p !== root && p.startsWith(base)
}

/**
 * A VS Code glob (`**`, `*`, `?`, `{a,b}`, `[...]`) as a regular expression over a whole path.
 * A leading `** /` may match nothing, and a trailing `/**` also matches the folder itself.
 */
export function globToRegExp (glob: string): RegExp {
    let re = ''
    let braces = 0
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i]
        if (c === '*') {
            if (glob[i + 1] === '*') {
                const atStart = i === 0 || glob[i - 1] === '/'
                if (atStart && glob[i + 2] === '/') {
                    re += '(?:.*/)?'
                    i += 2
                } else if (atStart && i + 2 === glob.length && i > 0) {
                    // "a/**": the trailing slash is already in re; also match "a" itself
                    re = re.slice(0, -1) + '(?:/.*)?'
                    i += 1
                } else {
                    re += '.*'
                    i += 1
                }
            } else {
                re += '[^/]*'
            }
        } else if (c === '?') {
            re += '[^/]'
        } else if (c === '{') {
            braces++
            re += '(?:'
        } else if (c === '}' && braces > 0) {
            braces--
            re += ')'
        } else if (c === ',' && braces > 0) {
            re += '|'
        } else if (c === '[') {
            const end = glob.indexOf(']', i + 1)
            if (end < 0) {
                re += '\\['
            } else {
                const body = glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')
                re += `[${body}]`
                i = end
            }
        } else {
            re += c.replace(/[.+^$()|\\\]]/g, m => '\\' + m)
        }
    }
    return new RegExp(`^${re}$`)
}

/** Folders whose listing the poller should not compare (they are inside an excluded area) */
export class WatchExcludes {
    private readonly patterns: RegExp[]

    constructor (globs: readonly string[] = []) {
        this.patterns = []
        for (const g of globs) {
            try {
                this.patterns.push(globToRegExp(g))
            } catch {
                // a pattern we cannot read excludes nothing
            }
        }
    }

    /** `dir` (absolute) itself matches an exclude — relative globs are matched below `root` */
    excludes (root: string, dir: string): boolean {
        if (!this.patterns.length) {
            return false
        }
        const rel = isBelow(root, dir) ? dir.slice((root.endsWith('/') ? root : root + '/').length) : ''
        return this.patterns.some(re => re.test(dir) || (rel !== '' && re.test(rel)))
    }
}

/**
 * Folders below a recursive watch root that VS Code listed, most recent last, each with the
 * listing it saw (the poller's baseline; undefined = take the next poll as the baseline).
 */
export class TrackedFolders {
    private readonly dirs = new Map<string, Listing | undefined>()

    constructor (readonly max: number) { }

    get size (): number {
        return this.dirs.size
    }

    /** VS Code listed `dir`: poll it (again most recent) and compare with this listing */
    touch (dir: string, listing: Listing | undefined): void {
        this.dirs.delete(dir)
        this.dirs.set(dir, listing)
        while (this.dirs.size > this.max) {
            const oldest = this.dirs.keys().next().value as string
            this.dirs.delete(oldest)
        }
    }

    has (dir: string): boolean {
        return this.dirs.has(dir)
    }

    baseline (dir: string): Listing | undefined {
        return this.dirs.get(dir)
    }

    /** New baseline after a poll, without moving the folder in the order */
    setBaseline (dir: string, listing: Listing | undefined): void {
        if (this.dirs.has(dir)) {
            this.dirs.set(dir, listing)
        }
    }

    /** The folder is gone: stop polling it and everything below it */
    remove (dir: string): void {
        for (const d of [...this.dirs.keys()]) {
            if (d === dir || isBelow(dir, d)) {
                this.dirs.delete(d)
            }
        }
    }

    /** Our own change in `dir`: take the next poll as the baseline */
    forget (dir: string): void {
        if (this.dirs.has(dir)) {
            this.dirs.set(dir, undefined)
        }
    }

    list (): string[] {
        return [...this.dirs.keys()]
    }
}

export function parentOf (p: string): string {
    return posixPath.dirname(p)
}
