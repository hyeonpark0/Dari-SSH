/**
 * Compare across hosts (configuration drift): the scripts that list a folder tree and hash files
 * on a server, their parsers, the diff of two listings and the grouping of many hosts by content
 * hash. No `vscode` import — unit tested; src/ui/hostDiff.ts renders the results.
 *
 * Everything runs with commands the server already has: `find` (GNU `-printf`, otherwise BusyBox
 * `find -exec stat -c`), `readlink`, `wc`, and the first of sha256sum / sha1sum / md5sum / cksum that
 * both sides have. Files are never downloaded: only sizes, times and hashes travel.
 */
import { shellQuote } from '../core/util'

/** Best first; cksum (POSIX) is the last resort */
export const HASH_TOOLS = ['sha256sum', 'sha1sum', 'md5sum', 'cksum'] as const
export type HashTool = typeof HASH_TOOLS[number]

export const DEFAULT_MAX_DEPTH = 10
export const DEFAULT_MAX_FILES = 20000
export const DEFAULT_EXCLUDE = ['.git', 'node_modules']

export interface TreeEntry {
    type: 'file' | 'link'
    /** Bytes (0 for links) */
    size: number
    /** Seconds since the epoch, whole seconds */
    mtime: number
    /** Symbolic links: where they point */
    target?: string
}

export interface TreeListing {
    /** 'ok', or why there is no listing */
    status: 'ok' | 'missing' | 'notFolder' | 'noAccess'
    /** Hash tools the server has, best first */
    tools: HashTool[]
    /** Relative path ("/" separated, no leading "./") → entry */
    entries: Map<string, TreeEntry>
    /** More than `maxFiles` entries: the rest was not listed */
    truncated: boolean
    /** Folders exist at the depth limit: deeper files were not listed */
    deep: boolean
    /** Errors find / stat reported (unreadable folders), first few */
    errors: string[]
    errorCount: number
    /** 'gnu' (find -printf) or 'stat' (find -exec stat -c, BusyBox) */
    method?: 'gnu' | 'stat'
}

export interface ListOptions {
    maxDepth?: number
    maxFiles?: number
    /** find -name patterns pruned (folders and files), e.g. ".git", "*.log" */
    exclude?: string[]
}

const toolsLoop = (tools: readonly string[]): string =>
    `A=''; for t in ${tools.join(' ')}; do command -v "$t" >/dev/null 2>&1 && A="$A $t"; done; echo "@@tools$A"`

/** Sent on stdin of `sh -s`: the regular files and links below `root` with size and time */
export function listScript (root: string, opts: ListOptions = {}): string {
    const depth = Math.max(1, Math.floor(opts.maxDepth ?? DEFAULT_MAX_DEPTH))
    const max = Math.max(1, Math.floor(opts.maxFiles ?? DEFAULT_MAX_FILES))
    // Names with a newline would break the line format: left out like the excluded names
    const names = [...(opts.exclude ?? DEFAULT_EXCLUDE).filter(Boolean).map(shellQuote), '"*$NL*"']
    const prune = `\\( ${names.map(n => `-name ${n}`).join(' -o ')} \\) -prune -o`
    // Links take two lines; one more line than the limit tells the parser the list was cut
    const lines = 2 * max + 2
    return [
        '# @@dari-hostdiff-list',
        `R=${shellQuote(root)}`,
        'NL=\'',
        '\'',
        'echo \'@@dari-hostdiff-list 1\'',
        'if [ ! -d "$R" ]; then if [ -e "$R" ]; then echo \'@@notdir\'; else echo \'@@nodir\'; fi; echo \'@@end\'; exit 0; fi',
        'cd "$R" 2>/dev/null || { echo \'@@noaccess\'; echo \'@@end\'; exit 0; }',
        toolsLoop(HASH_TOOLS),
        `if [ -n "$(find . -mindepth ${depth} -maxdepth ${depth} ${prune} -type d -print 2>/dev/null | head -n 1)" ]; then echo '@@deep'; fi`,
        'if find . -maxdepth 0 -printf \'\' >/dev/null 2>&1; then',
        '  echo \'@@list gnu\'',
        `  find . -mindepth 1 -maxdepth ${depth} ${prune} \\( -type f -printf 'f %s %T@ %P\\n' -o -type l -printf 'l 0 %T@ %P\\n> %l\\n' \\) 2>&1 | head -n ${lines}`,
        'else',
        '  echo \'@@list stat\'',
        '  {',
        `    find . -mindepth 1 -maxdepth ${depth} ${prune} -type f -exec stat -c 'f %s %Y %n' {} + 2>&1`,
        `    find . -mindepth 1 -maxdepth ${depth} ${prune} -type l -print 2>/dev/null | while IFS= read -r p; do printf 'l 0 0 %s\\n> %s\\n' "$p" "$(readlink "$p")"; done`,
        `  } | head -n ${lines}`,
        'fi',
        'echo \'@@end\'',
        '',
    ].join('\n')
}

function stripDot (p: string): string {
    return p.startsWith('./') ? p.slice(2) : p
}

/** Parses the output of `listScript`; throws when it is not there (no `sh`, cut off) */
export function parseListing (out: string, maxFiles = DEFAULT_MAX_FILES): TreeListing {
    const lines = out.split('\n')
    const start = lines.findIndex(l => l.startsWith('@@dari-hostdiff-list '))
    const end = lines.lastIndexOf('@@end')
    if (start < 0 || end < start) {
        throw new Error('no listing in the output')
    }
    const r: TreeListing = { status: 'ok', tools: [], entries: new Map(), truncated: false, deep: false, errors: [], errorCount: 0 }
    let inList = false
    let pendingLink: TreeEntry | undefined
    let count = 0
    for (const raw of lines.slice(start + 1, end)) {
        const line = raw.replace(/\r$/, '')
        if (!inList) {
            if (line === '@@nodir') {
                r.status = 'missing'
            } else if (line === '@@notdir') {
                r.status = 'notFolder'
            } else if (line === '@@noaccess') {
                r.status = 'noAccess'
            } else if (line.startsWith('@@tools')) {
                r.tools = parseTools(line.slice(7))
            } else if (line === '@@deep') {
                r.deep = true
            } else if (line.startsWith('@@list')) {
                inList = true
                r.method = line.includes('gnu') ? 'gnu' : 'stat'
            }
            continue
        }
        if (line.startsWith('> ')) {
            // The target of the link before (records past the limit have none to go to)
            if (pendingLink) {
                pendingLink.target = line.slice(2)
            }
            pendingLink = undefined
            continue
        }
        pendingLink = undefined
        const m = /^([fl]) (\d+) (\d+)(?:\.\d+)? (.+)$/.exec(line)
        if (!m) {
            if (line.trim()) {
                r.errorCount++
                if (r.errors.length < 5) {
                    r.errors.push(line.trim())
                }
            }
            continue
        }
        count++
        if (count > maxFiles) {
            r.truncated = true
            continue
        }
        const entry: TreeEntry = { type: m[1] === 'f' ? 'file' : 'link', size: Number(m[2]), mtime: Number(m[3]) }
        r.entries.set(stripDot(m[4]), entry)
        if (entry.type === 'link') {
            pendingLink = entry
        }
    }
    return r
}

function parseTools (s: string): HashTool[] {
    const have = new Set(s.trim().split(/\s+/))
    return HASH_TOOLS.filter(x => have.has(x))
}

/** The best hash tool every list has (undefined: none in common) */
export function pickTool (...lists: HashTool[][]): HashTool | undefined {
    return HASH_TOOLS.find(x => lists.every(l => l.includes(x)))
}

/**
 * Sent on stdin of `sh -s`: hashes `paths` (relative to `root`) with every tool of `tools` the
 * server has. Files are read through stdin of the tool, so names never appear in its output.
 */
export function hashScript (root: string, paths: string[], tools: readonly HashTool[] = HASH_TOOLS): string {
    // A delimiter no listed path can be (paths have no newline; this one has a random tail)
    let eof = `@@DARI_PATHS_${Math.random().toString(36).slice(2, 10)}`
    while (paths.includes(eof)) {
        eof += 'x'
    }
    return [
        '# @@dari-hostdiff-hash',
        `R=${shellQuote(root)}`,
        'echo \'@@dari-hostdiff-hash 1\'',
        'cd "$R" 2>/dev/null || { echo \'@@nodir\'; echo \'@@end\'; exit 0; }',
        toolsLoop(tools),
        'while IFS= read -r p; do',
        '  f="./$p"',
        '  echo "@@f $p"',
        '  if [ ! -e "$f" ]; then echo \'@@missing\'; continue; fi',
        '  if [ -d "$f" ]; then echo \'@@dir\'; continue; fi',
        '  if [ ! -r "$f" ]; then echo \'@@unreadable\'; continue; fi',
        '  echo "@@size $(wc -c < "$f" 2>/dev/null | tr -d \' \')"',
        '  for t in $A; do',
        '    if h=$("$t" < "$f" 2>/dev/null); then echo "@@h $t $h"; else echo "@@herr $t"; fi',
        '  done',
        `done <<'${eof}'`,
        ...paths,
        eof,
        'echo \'@@end\'',
        '',
    ].join('\n')
}

export interface FileHash {
    state: 'ok' | 'missing' | 'folder' | 'unreadable'
    size?: number
    /** Tool → hash ("crc size" for cksum) */
    values: Partial<Record<HashTool, string>>
}

export interface HashOutput {
    /** The root folder is missing */
    noRoot: boolean
    tools: HashTool[]
    files: Map<string, FileHash>
}

function hashValue (tool: HashTool, out: string): string | undefined {
    const v = out.trim()
    if (tool === 'cksum') {
        const m = /^(\d+)\s+(\d+)/.exec(v)
        return m ? `${m[1]} ${m[2]}` : undefined
    }
    const m = /^\\?([0-9a-fA-F]{16,})\b/.exec(v)
    return m?.[1].toLowerCase()
}

/** Parses the output of `hashScript`; throws when it is not there */
export function parseHashes (out: string): HashOutput {
    const lines = out.split('\n')
    const start = lines.findIndex(l => l.startsWith('@@dari-hostdiff-hash '))
    const end = lines.lastIndexOf('@@end')
    if (start < 0 || end < start) {
        throw new Error('no hashes in the output')
    }
    const r: HashOutput = { noRoot: false, tools: [], files: new Map() }
    let cur: FileHash | undefined
    for (const raw of lines.slice(start + 1, end)) {
        const line = raw.replace(/\r$/, '')
        if (line === '@@nodir') {
            r.noRoot = true
        } else if (line.startsWith('@@tools')) {
            r.tools = parseTools(line.slice(7))
        } else if (line.startsWith('@@f ')) {
            cur = { state: 'ok', values: {} }
            r.files.set(line.slice(4), cur)
        } else if (!cur) {
            continue
        } else if (line === '@@missing') {
            cur.state = 'missing'
        } else if (line === '@@dir') {
            cur.state = 'folder'
        } else if (line === '@@unreadable') {
            cur.state = 'unreadable'
        } else if (line.startsWith('@@size ')) {
            const n = Number(line.slice(7))
            cur.size = Number.isFinite(n) && line.slice(7).trim() ? n : undefined
        } else if (line.startsWith('@@h ')) {
            const m = /^@@h (\S+) (.*)$/.exec(line)
            const tool = m?.[1] as HashTool | undefined
            const v = tool && HASH_TOOLS.includes(tool) ? hashValue(tool, m![2]) : undefined
            if (tool && v) {
                cur.values[tool] = v
            }
        } else if (line.startsWith('@@herr ')) {
            // The tool could not read it although `-r` said yes: unreadable unless another tool did
            if (!Object.keys(cur.values).length) {
                cur.state = 'unreadable'
            }
        }
    }
    for (const f of r.files.values()) {
        if (f.state === 'unreadable' && Object.keys(f.values).length) {
            f.state = 'ok'
        }
    }
    return r
}

// ---- two folders -------------------------------------------------------------------------

export type ChangeReason = 'size' | 'content' | 'type' | 'link'

export interface DiffEntry {
    path: string
    a?: TreeEntry
    b?: TreeEntry
    /** Changed files: what differs */
    reason?: ChangeReason
    /** Undecided files: why */
    why?: 'unreadable' | 'noTool' | 'missing'
}

export interface FolderDiff {
    changed: DiffEntry[]
    onlyA: DiffEntry[]
    onlyB: DiffEntry[]
    /** Same size but no verdict: unreadable on a side, or no hash tool in common */
    unknown: DiffEntry[]
    identical: number
    /** …of which decided by size + time alone (no hash) */
    identicalBySizeTime: number
    /** Files hashed on each server */
    hashed: number
    tool?: HashTool
}

export interface DiffPlan {
    diff: FolderDiff
    /** Same size on both sides: hash these (relative paths) */
    toHash: string[]
}

const byPath = (x: DiffEntry, y: DiffEntry): number => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)

/**
 * First pass over two listings: files only on one side, different types / sizes / link targets.
 * Same size and same time: identical without hashing (like rsync) unless `verifyAll`; other
 * same-size files go to `toHash`.
 */
export function planFolderDiff (a: TreeListing, b: TreeListing, opts: { verifyAll?: boolean } = {}): DiffPlan {
    const diff: FolderDiff = { changed: [], onlyA: [], onlyB: [], unknown: [], identical: 0, identicalBySizeTime: 0, hashed: 0, tool: pickTool(a.tools, b.tools) }
    const toHash: string[] = []
    for (const [path, ea] of a.entries) {
        const eb = b.entries.get(path)
        if (!eb) {
            diff.onlyA.push({ path, a: ea })
        } else if (ea.type !== eb.type) {
            diff.changed.push({ path, a: ea, b: eb, reason: 'type' })
        } else if (ea.type === 'link') {
            if (ea.target === eb.target) {
                diff.identical++
            } else {
                diff.changed.push({ path, a: ea, b: eb, reason: 'link' })
            }
        } else if (ea.size !== eb.size) {
            diff.changed.push({ path, a: ea, b: eb, reason: 'size' })
        } else if (ea.mtime === eb.mtime && !opts.verifyAll) {
            diff.identical++
            diff.identicalBySizeTime++
        } else if (!diff.tool) {
            diff.unknown.push({ path, a: ea, b: eb, why: 'noTool' })
        } else {
            toHash.push(path)
        }
    }
    for (const [path, eb] of b.entries) {
        if (!a.entries.has(path)) {
            diff.onlyB.push({ path, b: eb })
        }
    }
    diff.onlyA.sort(byPath)
    diff.onlyB.sort(byPath)
    diff.changed.sort(byPath)
    diff.unknown.sort(byPath)
    return { diff, toHash: toHash.sort() }
}

/** Second pass: the hashes of `plan.toHash` from both servers decide the rest */
export function finishFolderDiff (plan: DiffPlan, a: TreeListing, b: TreeListing, ha: HashOutput, hb: HashOutput): FolderDiff {
    const diff: FolderDiff = { ...plan.diff, changed: [...plan.diff.changed], unknown: [...plan.diff.unknown] }
    const tool = diff.tool
    for (const path of plan.toHash) {
        const ea = a.entries.get(path)
        const eb = b.entries.get(path)
        const fa = ha.files.get(path)
        const fb = hb.files.get(path)
        const va = tool && fa?.values[tool]
        const vb = tool && fb?.values[tool]
        if (va && vb) {
            diff.hashed++
            if (va === vb) {
                diff.identical++
            } else {
                diff.changed.push({ path, a: ea, b: eb, reason: 'content' })
            }
        } else {
            const missing = fa?.state === 'missing' || fb?.state === 'missing'
            diff.unknown.push({ path, a: ea, b: eb, why: missing ? 'missing' : 'unreadable' })
        }
    }
    diff.changed.sort(byPath)
    diff.unknown.sort(byPath)
    return diff
}

// ---- many hosts, one file ------------------------------------------------------------------

export interface HostFileHash {
    /** Host name (display) */
    host: string
    /** `error` when the host could not be reached or the script failed */
    hash?: FileHash
    error?: string
}

export interface HashGroup {
    /** "tool:value" */
    hash: string
    size?: number
    hosts: string[]
}

export interface GroupReport {
    tool?: HashTool
    /** Largest group first */
    groups: HashGroup[]
    missing: string[]
    /** Folder at that path, unreadable, no tool in common, connection errors */
    problems: { host: string, message: string }[]
}

/**
 * Groups hosts by the content hash of one file. The tool is the best one every host with the
 * file has; hosts without it end up in `problems`.
 */
export function groupByHash (results: HostFileHash[], messages: { folder: string, unreadable: string, noTool: string } = { folder: 'is a folder', unreadable: 'cannot be read', noTool: 'no hash tool in common' }): GroupReport {
    const ok = results.filter(r => r.hash?.state === 'ok')
    const report: GroupReport = { groups: [], missing: [], problems: [] }
    report.tool = HASH_TOOLS.find(x => ok.length > 0 && ok.every(r => r.hash!.values[x])) ??
        // Nothing everyone has: the tool most hosts have, the rest are problems
        [...HASH_TOOLS].sort((x, y) => ok.filter(r => r.hash!.values[y]).length - ok.filter(r => r.hash!.values[x]).length)
            .find(x => ok.some(r => r.hash!.values[x]))
    const groups = new Map<string, HashGroup>()
    for (const r of results) {
        if (r.error || !r.hash) {
            report.problems.push({ host: r.host, message: r.error ?? '?' })
        } else if (r.hash.state === 'missing') {
            report.missing.push(r.host)
        } else if (r.hash.state === 'folder') {
            report.problems.push({ host: r.host, message: messages.folder })
        } else if (r.hash.state === 'unreadable') {
            report.problems.push({ host: r.host, message: messages.unreadable })
        } else {
            const v = report.tool && r.hash.values[report.tool]
            if (!v) {
                report.problems.push({ host: r.host, message: messages.noTool })
                continue
            }
            const key = `${report.tool}:${v}`
            const g = groups.get(key) ?? { hash: key, size: r.hash.size, hosts: [] }
            g.hosts.push(r.host)
            groups.set(key, g)
        }
    }
    report.groups = [...groups.values()].sort((x, y) => y.hosts.length - x.hosts.length)
    return report
}

/** Short form of a "tool:value" hash for display */
export function shortHash (hash: string): string {
    const i = hash.indexOf(':')
    const tool = hash.slice(0, i)
    const v = hash.slice(i + 1)
    return tool === 'cksum' ? `cksum ${v.split(' ')[0]}` : `${tool.replace(/sum$/, '')} ${v.slice(0, 12)}`
}
