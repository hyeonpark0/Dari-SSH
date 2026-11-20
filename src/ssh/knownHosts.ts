/**
 * OpenSSH known_hosts support (CONN-11, CONN-14).
 *
 * Tabby keeps its own list of host key digests in config.yaml; we use ~/.ssh/known_hosts
 * instead so trust decisions are shared with the `ssh` command line client.
 */
import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import { isPlainHostName } from '../config/quickConnect'
import { t } from '../core/l10n'

export interface KnownHostEntry {
    marker?: 'cert-authority' | 'revoked'
    hosts: string
    keyType: string
    keyBase64: string
    line: number
}

export type HostKeyStatus = 'known' | 'unknown' | 'changed' | 'revoked'

/** `host` for port 22, `[host]:port` otherwise — the lookup name OpenSSH uses. */
export function knownHostName (host: string, port: number): string {
    return port === 22 ? host : `[${host}]:${port}`
}

export function parseKnownHosts (text: string): KnownHostEntry[] {
    const entries: KnownHostEntry[] = []
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim()
        if (!line || line.startsWith('#')) {
            continue
        }
        const parts = line.split(/\s+/)
        let marker: KnownHostEntry['marker']
        if (parts[0].startsWith('@')) {
            const m = parts.shift()!.slice(1)
            if (m !== 'cert-authority' && m !== 'revoked') {
                continue
            }
            marker = m
        }
        if (parts.length < 3) {
            continue
        }
        entries.push({ marker, hosts: parts[0], keyType: parts[1], keyBase64: parts[2], line: i + 1 })
    }
    return entries
}

function wildcardToRegExp (pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
    return new RegExp(`^${escaped}$`, 'i')
}

/** Matches a known_hosts host field (comma list, wildcards, `!negation`, or hashed `|1|salt|hash`). */
export function hostFieldMatches (field: string, name: string): boolean {
    if (field.startsWith('|1|')) {
        const [, , salt, hash] = field.split('|')
        if (!salt || !hash) {
            return false
        }
        const digest = crypto.createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64')
        return digest === hash
    }
    let matched = false
    for (const pattern of field.split(',')) {
        if (pattern.startsWith('!')) {
            if (wildcardToRegExp(pattern.slice(1)).test(name)) {
                return false
            }
        } else if (wildcardToRegExp(pattern).test(name)) {
            matched = true
        }
    }
    return matched
}

export function checkHostKey (entries: KnownHostEntry[], host: string, port: number, keyType: string, keyBase64: string): HostKeyStatus {
    const name = knownHostName(host, port)
    let sameTypeOtherKey = false
    let known = false
    for (const e of entries) {
        if (e.marker === 'cert-authority' || !hostFieldMatches(e.hosts, name)) {
            continue
        }
        if (e.marker === 'revoked') {
            if (e.keyBase64 === keyBase64) {
                return 'revoked'
            }
            continue
        }
        if (e.keyType !== keyType) {
            continue
        }
        if (e.keyBase64 === keyBase64) {
            known = true
        } else {
            sameTypeOtherKey = true
        }
    }
    if (known) {
        return 'known'
    }
    return sameTypeOtherKey ? 'changed' : 'unknown'
}

/** Key types stored for this host (trusted keys only; no revoked or CA lines) */
export function storedKeyTypes (entries: KnownHostEntry[], host: string, port: number): string[] {
    const name = knownHostName(host, port)
    const types: string[] = []
    for (const e of entries) {
        if (!e.marker && hostFieldMatches(e.hosts, name) && !types.includes(e.keyType)) {
            types.push(e.keyType)
        }
    }
    return types
}

export function formatKnownHostsLine (host: string, port: number, keyType: string, keyBase64: string): string {
    if (!isPlainHostName(host)) {
        // SEC-21: "real.example,*" would match every host
        throw new Error(t('Not a host name: {0}', JSON.stringify(host)))
    }
    return `${knownHostName(host, port)} ${keyType} ${keyBase64}`
}

/** Extra known_hosts lines kept outside the file when it cannot be written (globalState in VS Code). */
export interface KnownHostsFallback {
    get(): string[]
    set(lines: string[]): Promise<void>
}

export class KnownHostsStore {
    constructor (
        readonly filePath: string,
        private fallback?: KnownHostsFallback,
    ) { }

    /** Where `rewriteFile` keeps the previous content — the same name `ssh-keygen -R` uses. */
    get backupPath (): string {
        return `${this.filePath}.old`
    }

    /** The file's text ('' when it does not exist) and the lines kept in the extension storage. */
    async readSources (): Promise<{ fileText: string, extensionLines: string[] }> {
        let fileText = ''
        try {
            fileText = await fs.readFile(this.filePath, 'utf8')
        } catch (e) {
            // Missing file, or a path component is a file (Linux reports ENOTDIR, Windows ENOENT)
            const code = (e as NodeJS.ErrnoException).code
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                throw e
            }
        }
        return { fileText, extensionLines: this.fallback?.get() ?? [] }
    }

    /**
     * Replaces the file's content (host key manager). The previous content is copied to
     * `backupPath` first; the new text goes to a temporary file that is then renamed over the old one.
     */
    async rewriteFile (text: string): Promise<string> {
        await fs.copyFile(this.filePath, this.backupPath)
        const tmp = `${this.filePath}.dari-${process.pid}-${Date.now()}`
        try {
            await fs.writeFile(tmp, text, { mode: 0o600 })
            await fs.rename(tmp, this.filePath)
        } catch (e) {
            await fs.rm(tmp, { force: true })
            throw e
        }
        return this.backupPath
    }

    /** Replaces the lines kept in the extension storage. */
    async setExtensionLines (lines: string[]): Promise<void> {
        await this.fallback?.set(lines)
    }

    private async readEntries (): Promise<KnownHostEntry[]> {
        const { fileText, extensionLines } = await this.readSources()
        return parseKnownHosts(fileText + '\n' + extensionLines.join('\n'))
    }

    async check (host: string, port: number, keyType: string, keyBase64: string): Promise<HostKeyStatus> {
        return checkHostKey(await this.readEntries(), host, port, keyType, keyBase64)
    }

    async keyTypes (host: string, port: number): Promise<string[]> {
        return storedKeyTypes(await this.readEntries(), host, port)
    }

    /** Appends a trusted key. Returns where it was stored. */
    async add (host: string, port: number, keyType: string, keyBase64: string): Promise<'file' | 'fallback'> {
        const line = formatKnownHostsLine(host, port, keyType, keyBase64)
        try {
            await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
            let prefix = ''
            try {
                const existing = await fs.readFile(this.filePath, 'utf8')
                if (existing.length && !existing.endsWith('\n')) {
                    prefix = '\n'
                }
            } catch {
                // new file
            }
            await fs.appendFile(this.filePath, `${prefix}${line}\n`, { mode: 0o600 })
            return 'file'
        } catch (e) {
            if (!this.fallback) {
                throw e
            }
            await this.fallback.set([...this.fallback.get(), line])
            return 'fallback'
        }
    }
}
