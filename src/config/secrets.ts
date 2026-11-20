import { sha512Hex } from '../core/util'

/**
 * Where passwords and key passphrases live. The VS Code implementation is
 * `context.secrets` (OS keychain); tests use an in-memory map.
 * Nothing secret is ever written to settings.json (SEC-02).
 */
export interface SecretStore {
    get(key: string): Promise<string | undefined>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
}

const PREFIX = 'dari'

/** Same scope as Tabby's keytar key `ssh@host:port` + account `user`. */
export function passwordKey (user: string, host: string, port: number): string {
    return `${PREFIX}:password:${user}@${host}:${port}`
}

/** DATA-28: the password saved for an authentication profile, shared by every host that uses it. */
export function authProfilePasswordKey (authProfileId: string): string {
    return `${PREFIX}:password:authProfile:${authProfileId}`
}

/**
 * Where the password of a host's login is saved: under its authentication profile when the host
 * takes its user from the profile, otherwise per `user@host:port`.
 */
export function hostPasswordKey (
    p: { host: string, port: number, authProfile?: string, authProfilePassword?: boolean },
    user: string,
): string {
    return p.authProfile && p.authProfilePassword ? authProfilePasswordKey(p.authProfile) : passwordKey(user, p.host, p.port)
}

export interface HostPasswordTarget {
    key: string
    /** Resolved user name; empty when the password belongs to an authentication profile without one */
    user: string
    /** Set when the password is shared through this authentication profile (DATA-28) */
    authProfileName?: string
}

/**
 * SEC-14: where the host editor reads and saves a host's password, or undefined when no key can be
 * built yet (no user name and no shared authentication profile password: the user is asked when connecting).
 * `resolveUser` expands environment variables in the user field.
 */
export function hostPasswordTarget (
    p: { host: string, port: number, user?: string, authProfile?: string, authProfilePassword?: boolean, authProfileName?: string },
    resolveUser: (user: string | undefined) => string | undefined,
): HostPasswordTarget | undefined {
    const user = resolveUser(p.user) ?? ''
    if (p.authProfile && p.authProfilePassword) {
        return { key: authProfilePasswordKey(p.authProfile), user, authProfileName: p.authProfileName ?? p.authProfile }
    }
    return user ? { key: passwordKey(user, p.host, p.port), user } : undefined
}

/**
 * SEC-14: what saving the host editor does with the password field. `edited` is the field's value
 * when the user changed it, otherwise undefined (nothing happens). An emptied field deletes a saved password.
 */
export function passwordChange (edited: string | undefined, saved: boolean): 'keep' | 'set' | 'delete' {
    if (edited === undefined) {
        return 'keep'
    }
    if (edited === '') {
        return saved ? 'delete' : 'keep'
    }
    return 'set'
}

/**
 * SEC-38: what happens to the password saved under `oldKey` when a host's login target changes
 * to `newKey` (host editor: user, address or port changed) or the host is removed (`newKey`
 * undefined). A password no other host uses is not left behind in the keychain:
 * - `move`: the new target has none yet, so the password follows the host
 * - `drop`: the new target already has one (or there is none), so the old one is deleted
 * - `keep`: nothing to do (unchanged, nothing saved, another host uses it, or it belongs to an
 *   authentication profile, which owns its password)
 */
export function staleSecretAction (o: { oldKey?: string, newKey?: string, oldSaved: boolean, newSaved: boolean, usedElsewhere: boolean }): 'keep' | 'move' | 'drop' {
    if (!o.oldKey || o.oldKey === o.newKey || !o.oldSaved || o.usedElsewhere || o.oldKey.startsWith(authProfilePasswordKey(''))) {
        return 'keep'
    }
    return o.newKey && !o.newSaved && !o.newKey.startsWith(authProfilePasswordKey('')) ? 'move' : 'drop'
}

/**
 * Keyed by the hash of the key file contents (like Tabby), so a passphrase is reused
 * when the same key is referenced from a different path or host.
 */
export function passphraseKey (keyContents: string | Buffer): string {
    return `${PREFIX}:passphrase:${sha512Hex(keyContents)}`
}

export class MemorySecretStore implements SecretStore {
    readonly values = new Map<string, string>()

    async get (key: string): Promise<string | undefined> {
        return this.values.get(key)
    }

    async set (key: string, value: string): Promise<void> {
        this.values.set(key, value)
    }

    async delete (key: string): Promise<void> {
        this.values.delete(key)
    }
}
