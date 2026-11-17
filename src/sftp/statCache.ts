/**
 * SFTP-17: short-lived cache for stat and directory listings of one host.
 * Expanding a folder makes VS Code stat every child; the listing already carries those attributes,
 * so they are answered from memory instead of one SFTP round trip each. The provider no longer
 * answers listings themselves from here (`readDirectory` always asks the server, so the explorer's
 * Refresh shows the current state); it only stores them to fill the child stats.
 * Entries expire after `ttlMs`; every change we make (and every change the poller detects)
 * invalidates the path, its parent listing and everything below it.
 */
import { posix as posixPath } from 'path'

interface Entry<T> {
    value: T
    at: number
}

export class StatCache<S> {
    private stats = new Map<string, Entry<S>>()
    private dirs = new Map<string, Entry<[string, S][]>>()

    constructor (
        public ttlMs: number,
        private readonly now: () => number = Date.now,
    ) { }

    private fresh<T> (map: Map<string, Entry<T>>, key: string): T | undefined {
        const e = map.get(key)
        if (!e) {
            return undefined
        }
        if (this.ttlMs <= 0 || this.now() - e.at > this.ttlMs) {
            map.delete(key)
            return undefined
        }
        return e.value
    }

    getStat (p: string): S | undefined {
        return this.fresh(this.stats, p)
    }

    setStat (p: string, value: S): void {
        if (this.ttlMs > 0) {
            this.stats.set(p, { value, at: this.now() })
        }
    }

    getDir (p: string): [string, S][] | undefined {
        return this.fresh(this.dirs, p)
    }

    /** Stores a listing and the stat of every child in it. */
    setDir (p: string, entries: [string, S][]): void {
        if (this.ttlMs <= 0) {
            return
        }
        const at = this.now()
        this.dirs.set(p, { value: entries, at })
        for (const [name, stat] of entries) {
            this.stats.set(posixPath.join(p, name), { value: stat, at })
        }
    }

    /** Forgets `p`, everything below it and the listing of its parent. */
    invalidate (p: string): void {
        const below = p.endsWith('/') ? p : p + '/'
        for (const map of [this.stats, this.dirs] as Map<string, unknown>[]) {
            for (const key of [...map.keys()]) {
                if (key === p || key.startsWith(below)) {
                    map.delete(key)
                }
            }
        }
        this.dirs.delete(posixPath.dirname(p))
    }

    clear (): void {
        this.stats.clear()
        this.dirs.clear()
    }

    get size (): number {
        return this.stats.size + this.dirs.size
    }
}
