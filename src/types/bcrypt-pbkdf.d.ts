/** bcrypt_pbkdf as OpenSSH uses it for encrypted private keys (the same package ssh2 uses) */
declare module 'bcrypt-pbkdf' {
    /** Fills `key` (keylen bytes); returns 0 on success, -1 on bad arguments */
    export function pbkdf (pass: Uint8Array, passlen: number, salt: Uint8Array, saltlen: number, key: Uint8Array, keylen: number, rounds: number): number
}
