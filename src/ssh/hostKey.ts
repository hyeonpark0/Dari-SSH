import * as crypto from 'crypto'

export interface HostKeyInfo {
    /** e.g. ssh-ed25519, ecdsa-sha2-nistp256, ssh-rsa */
    type: string
    /** Raw key blob, base64 — the format used in known_hosts */
    base64: string
    /** OpenSSH style `SHA256:...` (unpadded base64) */
    fingerprint: string
}

/** Reads the algorithm name from an SSH wire-format public key blob (uint32 length + name). */
export function describeHostKey (blob: Buffer): HostKeyInfo {
    let type = 'unknown'
    if (blob.length >= 4) {
        const len = blob.readUInt32BE(0)
        if (len > 0 && len < 64 && blob.length >= 4 + len) {
            type = blob.subarray(4, 4 + len).toString('ascii')
        }
    }
    const digest = crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
    return { type, base64: blob.toString('base64'), fingerprint: `SHA256:${digest}` }
}
