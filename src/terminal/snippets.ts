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

export function parseSnippet (raw: unknown): Snippet | undefined {
    if (typeof raw !== 'object' || raw === null) {
        return undefined
    }
    const s = raw as Record<string, unknown>
    if (typeof s.name !== 'string' || !s.name.trim() || typeof s.command !== 'string' || s.command === '') {
        return undefined
    }
    return {
        name: s.name.trim(),
        command: s.command,
        description: typeof s.description === 'string' ? s.description : undefined,
        hosts: Array.isArray(s.hosts) ? s.hosts.filter((h): h is string => typeof h === 'string' && h.trim() !== '') : undefined,
        enter: s.enter !== false,
    }
}

export function parseSnippets (raw: unknown): Snippet[] {
    return (Array.isArray(raw) ? raw : []).map(parseSnippet).filter((s): s is Snippet => !!s)
}

/** Settings entry for a snippet: defaults left out so settings.json stays short */
export function snippetToSetting (s: Snippet): Record<string, unknown> {
    return {
        name: s.name.trim(),
        command: s.command,
        ...(s.description?.trim() ? { description: s.description.trim() } : {}),
        ...(s.hosts?.length ? { hosts: s.hosts } : {}),
        ...(s.enter === false ? { enter: false } : {}),
    }
}

/** Moves entry `from` to position `to` (both indexes into the same list) */
export function moveItem<T> (list: T[], from: number, to: number): T[] {
    const out = [...list]
    const [item] = out.splice(from, 1)
    out.splice(Math.max(0, Math.min(to > from ? to - 1 : to, out.length)), 0, item)
    return out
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

/** True when the snippet is meant for a host: no host list, or one entry matching its name, id or group (prefix) */
export function snippetMatches (s: Snippet, host: { id: string, name: string, group?: string }): boolean {
    const group = (host.group ?? '').split('/').map(x => x.trim()).filter(Boolean).join('/')
    return !s.hosts?.length || s.hosts.some(h => {
        const want = h.trim()
        return want === host.name || want === host.id || (group !== '' && (group === want || group.startsWith(want + '/')))
    })
}

export function snippetsFor (snippets: Snippet[], host: { id: string, name: string, group?: string } | undefined): Snippet[] {
    return host ? snippets.filter(s => snippetMatches(s, host)) : snippets
}
