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
