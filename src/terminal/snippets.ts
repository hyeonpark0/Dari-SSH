/**
 * Saved commands (`dari.snippets`) to send to an SSH terminal. A command may contain placeholders
 * `{{label}}` or `{{label:default}}` that are asked for each time.
 * No `vscode` import (unit tested).
 */

export interface Snippet {
    name: string
    command: string
    description?: string
    /** Only for these hosts (name, id or group path prefix); all hosts when empty */
    hosts?: string[]
    /** Press Enter after typing (default true) */
    enter?: boolean
}

export interface Placeholder {
    label: string
    default?: string
}

const PLACEHOLDER = /\{\{([^{}:]+)(?::([^{}]*))?\}\}/g

export function parseSnippets (raw: unknown): Snippet[] {
    if (!Array.isArray(raw)) {
        return []
    }
    return raw.filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null)
        .filter(s => typeof s.name === 'string' && s.name.trim() && typeof s.command === 'string' && s.command !== '')
        .map(s => ({
            name: (s.name as string).trim(),
            command: s.command as string,
            description: typeof s.description === 'string' ? s.description : undefined,
            hosts: Array.isArray(s.hosts) ? s.hosts.filter((h): h is string => typeof h === 'string' && h.trim() !== '') : undefined,
            enter: s.enter !== false,
        }))
}

/** Unique placeholders in order of appearance */
export function placeholders (command: string): Placeholder[] {
    const seen = new Map<string, Placeholder>()
    for (const m of command.matchAll(PLACEHOLDER)) {
        const label = m[1].trim()
        if (!seen.has(label)) {
            seen.set(label, { label, default: m[2] })
        }
    }
    return [...seen.values()]
}

export function fillPlaceholders (command: string, values: Record<string, string>): string {
    return command.replace(PLACEHOLDER, (whole, label: string) => values[label.trim()] ?? whole)
}

/** Snippets meant for a host: no host list, or one entry matching its name, id or group (prefix) */
export function snippetsFor (snippets: Snippet[], host: { id: string, name: string, group?: string } | undefined): Snippet[] {
    if (!host) {
        return snippets
    }
    const group = (host.group ?? '').split('/').map(s => s.trim()).filter(Boolean).join('/')
    return snippets.filter(s => !s.hosts?.length || s.hosts.some(h => {
        const want = h.trim()
        return want === host.name || want === host.id || (group !== '' && (group === want || group.startsWith(want + '/')))
    }))
}
