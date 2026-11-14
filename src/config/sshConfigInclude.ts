/**
 * Expands `Include` directives of an OpenSSH client config (DATA-23), like Tabby's importer
 * (tabby-electron/src/sshImporters.ts parseSSHConfigFile): recursive, cycle-safe.
 *
 * - Relative paths are relative to ~/.ssh (ssh_config(5) for user configs); `~` is the home directory.
 * - Wildcards `*` / `?` are supported in the file name part (e.g. `config.d/*`), expanded in sorted order.
 * - An Include inside a `Host` block keeps applying to that block: if the included text starts other
 *   blocks, the enclosing `Host` line is repeated afterwards so the rest of the block stays attached.
 */
import * as path from 'path'

export interface IncludeFs {
    readFile(file: string): string | undefined
    listDir(dir: string): string[]
}

const MAX_DEPTH = 16

function wildcard (pattern: string): RegExp {
    return new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
}

function splitArgs (s: string): string[] {
    const out: string[] = []
    const re = /"([^"]*)"|(\S+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(s))) {
        out.push(m[1] ?? m[2])
    }
    return out
}

export function resolveIncludePattern (pattern: string, home: string, sshDir: string): string {
    if (pattern === '~' || pattern.startsWith('~/') || pattern.startsWith('~\\')) {
        return path.join(home, pattern.slice(1))
    }
    return path.isAbsolute(pattern) ? pattern : path.join(sshDir, pattern)
}

function expandGlob (file: string, fsx: IncludeFs): string[] {
    const base = path.basename(file)
    if (!/[*?]/.test(base)) {
        return [file]
    }
    const dir = path.dirname(file)
    const re = wildcard(base)
    return fsx.listDir(dir).filter(n => re.test(n)).sort().map(n => path.join(dir, n))
}

/** Returns the config text with Includes inlined, and every file that was read (for change watching). */
export function expandSshConfigIncludes (
    text: string,
    file: string,
    fsx: IncludeFs,
    home: string,
): { text: string, files: string[] } {
    const sshDir = path.join(home, '.ssh')
    const files = new Set<string>([path.resolve(file)])

    const expand = (src: string, depth: number, stack: string[]): string => {
        const out: string[] = []
        let currentBlock: string | undefined
        for (const line of src.split(/\r?\n/)) {
            const m = /^\s*include(?:\s*=\s*|\s+)(.+)$/i.exec(line)
            if (!m) {
                if (/^\s*(host|match)\b/i.test(line)) {
                    currentBlock = line.trim()
                }
                out.push(line)
                continue
            }
            if (depth >= MAX_DEPTH) {
                out.push(`# (Include skipped: nested too deep) ${line.trim()}`)
                continue
            }
            let startedBlocks = false
            for (const pattern of splitArgs(m[1])) {
                for (const target of expandGlob(resolveIncludePattern(pattern, home, sshDir), fsx)) {
                    const abs = path.resolve(target)
                    if (stack.includes(abs)) {
                        continue // cycle
                    }
                    const content = fsx.readFile(abs)
                    if (content === undefined) {
                        continue // missing files are ignored, like OpenSSH
                    }
                    files.add(abs)
                    const inner = expand(content, depth + 1, [...stack, abs])
                    if (/^\s*(host|match)\b/im.test(inner)) {
                        startedBlocks = true
                    }
                    out.push(inner)
                }
            }
            if (startedBlocks && currentBlock) {
                out.push(currentBlock)
            }
        }
        return out.join('\n')
    }

    return { text: expand(text, 0, [path.resolve(file)]), files: [...files] }
}
