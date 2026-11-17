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
