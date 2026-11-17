/**
 * DATA-28: authentication profiles — named, reusable login details (user, authentication method,
 * private keys, agent forwarding, saved password) that many hosts point to with `authProfile: <id>`,
 * like Xshell's user authentication profiles. Changing the profile changes every host that uses it.
 *
 * - Stored in `dari.authProfiles` (user settings only, like `dari.hosts`).
 * - Merge order when a host is loaded: built-in defaults ← `dari.hostDefaults` ← auth profile ← host.
 *   The host's own fields always win.
 * - The saved password lives in SecretStorage under the profile's own key (secrets.ts), never in
 *   settings. It is used when the host takes its user name from the profile.
 * No `vscode` import (unit tested).
 */
import { t } from '../core/l10n'
import { applyHostDefaults, AUTH_MODES, AuthMode, NormalizeResult, normalizeProfile, ProfileSource } from './profile'

/** Host fields an authentication profile provides */
export const AUTH_PROFILE_KEYS = ['user', 'auth', 'privateKeys', 'agentForward'] as const

export interface AuthProfile {
    id: string
    name: string
    /** Empty = ask every time. `$NAME` = read from the environment variable NAME. */
    user?: string
    auth?: AuthMode
    privateKeys?: string[]
    agentForward?: boolean
}

export interface AuthProfileList {
    profiles: AuthProfile[]
    /** Problems with entries; entries with a missing or repeated id or a bad auth value are left out */
    errors: string[]
}

function isRecord (v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str (v: unknown): string | undefined {
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/** Validates the raw `dari.authProfiles` value. */
export function normalizeAuthProfiles (raw: unknown): AuthProfileList {
    const profiles: AuthProfile[] = []
    const errors: string[] = []
    if (raw === undefined || raw === null) {
        return { profiles, errors }
    }
    if (!Array.isArray(raw)) {
        return { profiles, errors: [t('dari.authProfiles is not a list')] }
    }
    const names = new Set<string>()
    raw.forEach((r, i) => {
        const n = i + 1
        if (!isRecord(r)) {
            errors.push(`#${n}: ${t('Entry is not an object')}`)
            return
        }
        const id = str(r.id)
        if (!id) {
            errors.push(`#${n}: ${t('id is missing')}`)
            return
        }
        if (profiles.some(p => p.id === id)) {
            errors.push(t('#{0}: duplicate id ({1})', n, id))
            return
        }
        if (r.auth !== undefined && r.auth !== null && !AUTH_MODES.includes(r.auth as AuthMode)) {
            errors.push(`#${n}: ${t('Invalid auth value: {0}', String(r.auth))}`)
            return
        }
        const name = str(r.name) ?? id
        if (names.has(name.toLowerCase())) {
            // Kept (hosts point to the id), but the user can't tell the two apart in lists
            errors.push(t('#{0}: another authentication profile is also named "{1}"', n, name))
        }
        names.add(name.toLowerCase())
        const keys = Array.isArray(r.privateKeys)
            ? r.privateKeys.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim())
            : []
        profiles.push({
            id,
            name,
            user: str(r.user),
            auth: r.auth === undefined || r.auth === null ? undefined : r.auth as AuthMode,
            privateKeys: keys.length ? keys : undefined,
            agentForward: typeof r.agentForward === 'boolean' ? r.agentForward : undefined,
        })
    })
    return { profiles, errors }
}

/** Id of the authentication profile a raw host entry points to */
export function authProfileRef (raw: unknown): string | undefined {
    return isRecord(raw) ? str(raw.authProfile) : undefined
}

export interface AppliedAuthProfile {
    raw: unknown
    profile?: AuthProfile
    /** The id the host points to when no profile has it */
    missing?: string
}

/** Fills login fields the host entry doesn't set from its authentication profile; the host's own values win. */
export function applyAuthProfile (raw: unknown, profiles: readonly AuthProfile[]): AppliedAuthProfile {
    const id = authProfileRef(raw)
    if (!id) {
        return { raw }
    }
    const profile = profiles.find(p => p.id === id)
    if (!profile) {
        return { raw, missing: id }
    }
    const merged: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
    for (const key of AUTH_PROFILE_KEYS) {
        const v = profile[key]
        if (merged[key] === undefined && v !== undefined) {
            merged[key] = Array.isArray(v) ? [...v] : v
        }
    }
    return { raw: merged, profile }
}

export interface HostLoadResult extends NormalizeResult {
    /** The host points to an authentication profile that doesn't exist */
    missingAuthProfile?: string
}

/**
 * Turns a raw `dari.hosts` entry into a profile: defaults ← `dari.hostDefaults` ← auth profile ← host.
 * The result says which auth profile was used, so the connection can find the profile's saved password.
 */
export function loadHostEntry (raw: unknown, hostDefaults: unknown, authProfiles: readonly AuthProfile[], source: ProfileSource = 'settings'): HostLoadResult {
    const applied = applyAuthProfile(raw, authProfiles)
    const result: HostLoadResult = normalizeProfile(applyHostDefaults(applied.raw, hostDefaults), source)
    if (result.profile && applied.profile) {
        const ownUser = isRecord(raw) ? str(raw.user) : undefined
        result.profile.authProfileName = applied.profile.name
        // The profile's password belongs to the profile's user: a host with its own user keeps its own password
        result.profile.authProfilePassword = ownUser === undefined || ownUser === applied.profile.user
    }
    if (applied.missing) {
        result.missingAuthProfile = applied.missing
    }
    return result
}

/** Hosts (raw `dari.hosts` entries) that point to the profile */
export function hostsUsingAuthProfile (rawHosts: readonly unknown[], id: string): { id: string, name: string }[] {
    return rawHosts.filter(h => authProfileRef(h) === id).map(h => {
        const r = h as Record<string, unknown>
        return { id: String(r.id ?? ''), name: str(r.name) ?? str(r.host) ?? String(r.id ?? '') }
    })
}

/**
 * Removes the profile from the hosts that point to it. With `copy`, the profile's login fields are
 * written into each host first (where the host doesn't set them), so the hosts keep working.
 */
export function detachAuthProfile (rawHosts: readonly unknown[], profile: AuthProfile, copy: boolean): unknown[] {
    return rawHosts.map(h => {
        if (authProfileRef(h) !== profile.id) {
            return h
        }
        const { authProfile: _authProfile, ...rest } = h as Record<string, unknown>
        if (copy) {
            for (const key of AUTH_PROFILE_KEYS) {
                const v = profile[key]
                if (rest[key] === undefined && v !== undefined) {
                    rest[key] = Array.isArray(v) ? [...v] : v
                }
            }
        }
        return rest
    })
}

/** Checks a profile name: not empty and not used by another profile (case-insensitive). */
export function checkAuthProfileName (name: string, profiles: readonly AuthProfile[], exceptId?: string): string | undefined {
    const n = name.trim()
    if (!n) {
        return t('Enter a name')
    }
    if (profiles.some(p => p.id !== exceptId && p.name.toLowerCase() === n.toLowerCase())) {
        return t('An authentication profile named "{0}" already exists', n)
    }
    return undefined
}

/** Applies a patch to a raw profile entry: `undefined`, `''` and `[]` remove the key. */
export function patchAuthProfileEntry (entry: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const next: Record<string, unknown> = { ...entry }
    for (const [k, v] of Object.entries(patch)) {
        if (k === 'id') {
            continue
        }
        if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) {
            delete next[k]
        } else {
            next[k] = v
        }
    }
    return next
}
