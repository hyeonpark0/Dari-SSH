/**
 * Upload by dropping files on an SSH terminal (TERM-30). VS Code turns a file or folder dropped on
 * a terminal into its local path, typed as input. For an extension terminal that input reaches
 * `handleInput`, so a piece of input that is nothing but existing local paths is taken as a drop:
 * the files are uploaded into the shell's current folder instead of the paths being typed.
 *
 * A pasted path that exists locally looks the same as a drop, and the server picks the current
 * folder, so the user always confirms before anything is uploaded (SEC-27).
 *
 * The current folder comes from the shell's OSC 7 report, else from a window title in the common
 * `user@host: dir` form (bash's default PS1 on Debian / Ubuntu sets it), else the user picks one.
 * No `vscode` import (unit tested).
 */
import * as path from 'path'

/** Longest input looked at; a drop of many files with long names still fits */
const MAX_INPUT = 64 * 1024
const MAX_PATHS = 500

// eslint-disable-next-line no-control-regex
const BRACKETED = /^\x1b\[200~([\s\S]*)\x1b\[201~$/

function isAbsoluteFor (p: string, platform: NodeJS.Platform): boolean {
    return platform === 'win32' ? /^([a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(p) : p.startsWith('/')
}

/**
 * The local paths in `data` when it is nothing but paths of files or folders that exist (separated
 * by spaces, each maybe in quotes); otherwise undefined and the input is typed as usual.
 */
export function droppedPaths (
    data: string,
    exists: (p: string) => boolean,
    platform: NodeJS.Platform = process.platform,
): string[] | undefined {
    if (data.length < 2 || data.length > MAX_INPUT) {
        return undefined
    }
    const text = (BRACKETED.exec(data)?.[1] ?? data).replace(/[ \t]+$/, '')
    // eslint-disable-next-line no-control-regex
    if (!text || /[\x00-\x1f\x7f]/.test(text) || !/[\\/]/.test(text)) {
        return undefined
    }
    const pathApi = platform === 'win32' ? path.win32 : path.posix
    const check = (p: string): string | undefined => {
        if (!isAbsoluteFor(p, platform)) {
            return undefined
        }
        const full = pathApi.normalize(p)
        return exists(full) ? full : undefined
    }

    // Candidates for the path that starts at `i`, longest first: quoted, or up to a later space
    const candidates = (i: number): { path: string, end: number }[] => {
        const out: { path: string, end: number }[] = []
        const q = text[i]
        if (q === '"' || q === '\'') {
            // '' or \' inside single quotes (PowerShell / POSIX quoting), "" inside double quotes
            let j = i + 1
            let value = ''
            while (j < text.length) {
                if (text[j] === q && text[j + 1] === q) {
                    value += q
                    j += 2
                } else if (q === '\'' && text.startsWith('\'\\\'\'', j)) {
                    value += '\''
                    j += 4
                } else if (text[j] === q) {
                    break
                } else {
                    value += text[j++]
                }
            }
            if (j < text.length) {
                const p = check(value)
                if (p) {
                    out.push({ path: p, end: j + 1 })
                }
            }
            return out
        }
        const ends: number[] = []
        for (let j = i + 1; j <= text.length; j++) {
            if (j === text.length || text[j] === ' ') {
                ends.push(j)
            }
        }
        for (const end of ends.reverse()) {
            const raw = text.slice(i, end)
            // `\ ` and other backslash escapes of POSIX shells (not on Windows: \ separates folders)
            const value = platform === 'win32' ? raw : raw.replace(/\\(.)/g, '$1')
            if (platform !== 'win32' && /(^|[^\\])\\$/.test(raw)) {
                continue
            }
            const p = check(value)
            if (p) {
                out.push({ path: p, end })
            }
        }
        return out
    }

    // Split the whole text into paths; memo by position (a failed position stays failed)
    const failed = new Set<number>()
    const split = (i: number): string[] | undefined => {
        while (text[i] === ' ') {
            i++
        }
        if (i >= text.length) {
            return []
        }
        if (failed.has(i)) {
            return undefined
        }
        for (const c of candidates(i)) {
            if (c.end < text.length && text[c.end] !== ' ') {
                continue
            }
            const rest = split(c.end)
            if (rest && rest.length < MAX_PATHS) {
                return [c.path, ...rest]
            }
        }
        failed.add(i)
        return undefined
    }
    const paths = split(0)
    return paths?.length ? [...new Set(paths)] : undefined
}

/**
 * The user and folder in a window title like `user@host: ~/src` (bash's default on Debian /
 * Ubuntu) or `user@host:/etc`; undefined for other titles.
 */
export function titleFolder (title: string | undefined): { user: string, dir: string } | undefined {
    const m = /^([^\s@]+)@[^\s:]+: ?(~(?:\/.*)?|\/.*)$/.exec(title?.trim() ?? '')
    return m ? { user: m[1], dir: m[2].replace(/\/+$/, '') || '/' } : undefined
}

/** `~` and `~/x` with the home folder; other paths as they are */
export function expandHome (dir: string, home: string): string {
    if (dir === '~') {
        return home
    }
    return dir.startsWith('~/') ? path.posix.join(home, dir.slice(2)) : dir
}

export type DropUploadMode = 'upload' | 'ask' | 'off'

/**
 * The `dari.terminal.dropUpload` mode; anything else is `ask`, the default (SEC-27: pasting a local
 * path that exists looks like a drop, so nothing is uploaded without the user saying so).
 */
export function dropUploadMode (value: unknown): DropUploadMode {
    return value === 'upload' || value === 'off' ? value : 'ask'
}

/**
 * The names of the dropped items for a confirmation (SEC-27): the first `max` names, and how many
 * more there are.
 */
export function dropItemNames (
    paths: readonly string[],
    max = 5,
    platform: NodeJS.Platform = process.platform,
): { names: string[], more: number } {
    const pathApi = platform === 'win32' ? path.win32 : path.posix
    const names = paths.slice(0, max).map(p => pathApi.basename(p) || p)
    return { names, more: Math.max(0, paths.length - max) }
}

/** Remote path for a dropped local item inside `dir` */
export function remoteTarget (dir: string, local: string, platform: NodeJS.Platform = process.platform): string {
    const name = (platform === 'win32' ? path.win32 : path.posix).basename(local)
    return path.posix.join(dir, name)
}

/** The URIs in a `text/uri-list` (RFC 2483): one per line, `#` lines are comments */
export function uriList (text: string): string[] {
    return text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
}
