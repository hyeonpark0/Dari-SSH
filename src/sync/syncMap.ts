/**
 * Links between a local folder and a folder on a server (`dari.sync`), for upload on save,
 * upload / download and compare. No `vscode` import (unit tested).
 */
import * as path from 'path'

export interface SyncLink {
    /** Absolute local folder */
    local: string
    /** Host name or id */
    host: string
    /** Absolute remote folder */
    remote: string
    uploadOnSave: boolean
    /** Glob patterns relative to the folder (`**`, `*`, `?`); a pattern without "/" matches a name anywhere */
    ignore: string[]
}

export const DEFAULT_IGNORE = ['.git', 'node_modules', '.vscode', '.DS_Store']

export function parseSyncLinks (raw: unknown): SyncLink[] {
    if (!Array.isArray(raw)) {
        return []
    }
    return raw.filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null)
        .filter(s => typeof s.local === 'string' && s.local.trim() && typeof s.host === 'string' && s.host.trim() && typeof s.remote === 'string' && s.remote.startsWith('/'))
        .map(s => ({
            local: (s.local as string).trim(),
            host: (s.host as string).trim(),
            remote: (s.remote as string).replace(/\/+$/, '') || '/',
            uploadOnSave: s.uploadOnSave !== false,
            ignore: Array.isArray(s.ignore) ? s.ignore.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : DEFAULT_IGNORE,
        }))
}

export function linkToSetting (l: SyncLink): Record<string, unknown> {
    return {
        local: l.local,
        host: l.host,
        remote: l.remote,
        ...(l.uploadOnSave ? {} : { uploadOnSave: false }),
        ...(JSON.stringify(l.ignore) === JSON.stringify(DEFAULT_IGNORE) ? {} : { ignore: l.ignore }),
    }
}

function norm (p: string, platform: NodeJS.Platform): string {
    const n = path.resolve(p).replace(/[\\/]+$/, '')
    return platform === 'win32' ? n.toLowerCase() : n
}

/** Path of `file` inside `folder` with "/" separators, or undefined when it is outside */
export function relativeInside (folder: string, file: string, platform: NodeJS.Platform): string | undefined {
    const f = norm(folder, platform)
    const p = norm(file, platform)
    if (p === f) {
        return ''
    }
    const sep = platform === 'win32' ? '\\' : '/'
    if (!p.startsWith(f + sep) && !p.startsWith(f + '/')) {
        return undefined
    }
    return path.resolve(file).slice(path.resolve(folder).replace(/[\\/]+$/, '').length + 1).replace(/\\/g, '/')
}

/** The innermost link that contains `file` */
export function findLink (links: SyncLink[], file: string, platform: NodeJS.Platform): { link: SyncLink, relative: string } | undefined {
    let best: { link: SyncLink, relative: string } | undefined
    for (const link of links) {
        const relative = relativeInside(link.local, file, platform)
        if (relative !== undefined && (!best || link.local.length > best.link.local.length)) {
            best = { link, relative }
        }
    }
    return best
}

export function remotePathFor (link: SyncLink, relative: string): string {
    return relative ? path.posix.join(link.remote, relative) : link.remote
}

/** Glob → RegExp: `**` any depth, `*` within a name, `?` one character */
export function globToRegExp (pattern: string): RegExp {
    let re = ''
    const p = pattern.replace(/^\.?\//, '').replace(/\/+$/, '')
    for (let i = 0; i < p.length; i++) {
        const c = p[i]
        if (c === '*' && p[i + 1] === '*') {
            const slash = p[i + 2] === '/'
            re += slash ? '(?:.*/)?' : '.*'
            i += slash ? 2 : 1
        } else if (c === '*') {
            re += '[^/]*'
        } else if (c === '?') {
            re += '[^/]'
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
        }
    }
    return new RegExp(`^${re}$`)
}

/**
 * True when `relative` (or one of its parent folders) matches a pattern. Patterns without "/"
 * match a file or folder name at any depth, like .gitignore.
 */
export function isIgnored (relative: string, patterns: string[]): boolean {
    const parts = relative.split('/').filter(Boolean)
    return patterns.some(pattern => {
        const re = globToRegExp(pattern)
        if (!pattern.replace(/\/+$/, '').includes('/')) {
            return parts.some(part => re.test(part))
        }
        return parts.some((_, i) => re.test(parts.slice(0, i + 1).join('/')))
    })
}

/** The link whose local folder is exactly `folder` (for Explorer decorations) */
export function linkAt (links: SyncLink[], folder: string, platform: NodeJS.Platform): SyncLink | undefined {
    return links.find(l => relativeInside(l.local, folder, platform) === '')
}
