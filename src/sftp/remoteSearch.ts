/**
 * Server-side search (SFTP-33/34): runs `find` + `grep` on the server over an exec channel, so a
 * search doesn't download every file through SFTP. Only POSIX tools are used — they exist on
 * GNU/Linux, BSD/macOS and BusyBox, so nothing has to be installed.
 * No `vscode` import: command building and output parsing are unit tested.
 */
import { posix as posixPath } from 'path'
import { shellQuote } from '../core/util'

export interface SearchQuery {
    /** The text as the user typed it */
    pattern: string
    /** `/.../` was used: extended regular expression */
    regex: boolean
    /** Smart case: case-sensitive only when the pattern contains an upper-case letter */
    caseSensitive: boolean
}

/** `/expr/` → regular expression, anything else → literal text. */
export function parseSearchInput (input: string): SearchQuery | undefined {
    const raw = input.trim()
    if (!raw) {
        return undefined
    }
    const m = /^\/(.+)\/$/.exec(raw)
    const pattern = m ? m[1] : raw
    return { pattern, regex: !!m, caseSensitive: /[A-Z]/.test(pattern) }
}

export interface SearchOptions {
    /** Absolute remote directory to search in */
    root: string
    /** Directory names that are skipped anywhere below root, e.g. .git, node_modules */
    exclude: string[]
    /** Stop after this many results */
    maxResults: number
}

/** `find ROOT ( -name A -o -name B ) -prune -o` — skips excluded directories */
function findPrefix (opts: SearchOptions): string {
    const names = opts.exclude.filter(n => n.trim()).map(n => `-name ${shellQuote(n.trim())}`)
    const prune = names.length ? `\\( ${names.join(' -o ')} \\) -prune -o ` : ''
    return `find ${shellQuote(opts.root)} ${prune}`
}

/**
 * Wraps a POSIX sh script so it runs the same whatever the user's login shell is (bash, zsh, fish…).
 */
function sh (script: string): string {
    return `sh -c ${shellQuote(script)}`
}

/**
 * Text search. `-I` (skip binary files) is used only when the server's grep accepts it.
 * Files above 10 MB are skipped. Output: `path:line:text` lines, at most maxResults + 1
 * (the extra line tells the caller that results were cut).
 */
export function buildTextSearchCommand (query: SearchQuery, opts: SearchOptions): string {
    const flags = ['-n', '-H', '-s', query.regex ? '-E' : '-F']
    if (!query.caseSensitive) {
        flags.push('-i')
    }
    const script = [
        'I=-I',
        'grep -I -e x /dev/null >/dev/null 2>&1; [ $? -gt 1 ] && I=',
        `${findPrefix(opts)}-type f -size -10240k -exec grep $I ${flags.join(' ')} -e ${shellQuote(query.pattern)} {} + 2>/dev/null | head -n ${opts.maxResults + 1}`,
    ].join('\n')
    return sh(script)
}

/** A file name without wildcards matches anywhere in the name (`conf` → `*conf*`). */
export function fileNameGlob (pattern: string): string {
    return /[*?[]/.test(pattern) ? pattern : `*${pattern}*`
}

/** File name search: regular files whose name matches a glob, one path per line. */
export function buildFileSearchCommand (query: SearchQuery, opts: SearchOptions): string {
    const test = query.caseSensitive ? '-name' : '-iname'
    const script = `${findPrefix(opts)}-type f ${test} ${shellQuote(fileNameGlob(query.pattern))} -print 2>/dev/null | head -n ${opts.maxResults + 1}`
    return sh(script)
}

export interface TextMatch {
    path: string
    /** 1-based */
    line: number
    text: string
}

export interface SearchResults<T> {
    items: T[]
    /** more results existed than maxResults */
    truncated: boolean
}

function lines (output: string): string[] {
    return output.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.length > 0)
}

/**
 * Parses `path:line:text`. Only lines whose path lies under root are accepted, which also
 * drops messages such as GNU grep's "Binary file X matches".
 */
export function parseTextSearchOutput (output: string, root: string, maxResults: number): SearchResults<TextMatch> {
    const prefix = root.endsWith('/') ? root : root + '/'
    const items: TextMatch[] = []
    let count = 0
    for (const l of lines(output)) {
        const m = /^(.+?):(\d+):(.*)$/.exec(l)
        if (!m || !(m[1] === root || m[1].startsWith(prefix))) {
            continue
        }
        count++
        if (items.length < maxResults) {
            items.push({ path: posixPath.normalize(m[1]), line: Number(m[2]), text: m[3] })
        }
    }
    return { items, truncated: count > maxResults }
}

export function parseFileSearchOutput (output: string, root: string, maxResults: number): SearchResults<string> {
    const prefix = root.endsWith('/') ? root : root + '/'
    const all = lines(output).filter(l => l.startsWith(prefix)).map(l => posixPath.normalize(l))
    return { items: all.slice(0, maxResults), truncated: all.length > maxResults }
}

/** Path shown in result lists: relative to the search root. */
export function relativeTo (root: string, p: string): string {
    const rel = posixPath.relative(root, p)
    return rel || posixPath.basename(p)
}

/** Text shown for a matching line: trimmed and shortened around the first match. */
export function previewLine (text: string, query: SearchQuery, max = 160): string {
    const t = text.replace(/\t/g, '  ').trim()
    if (t.length <= max) {
        return t
    }
    let at = -1
    if (!query.regex) {
        at = query.caseSensitive ? t.indexOf(query.pattern) : t.toLowerCase().indexOf(query.pattern.toLowerCase())
    }
    const start = Math.max(0, Math.min(at - 40, t.length - max))
    return (start > 0 ? '…' : '') + t.slice(start, start + max) + (start + max < t.length ? '…' : '')
}
