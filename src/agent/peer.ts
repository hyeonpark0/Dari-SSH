/**
 * Tells whether the agent server on a port is ours: another VS Code window of Dari SSH with the
 * same access token (the token is kept in the OS keychain, shared by every window). The token is
 * never sent: the server answers a random challenge with an HMAC of it, keyed by the token, and
 * only a server that has the token can answer right. Another program on the port learns nothing.
 *
 * No `vscode` import (unit tested).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import { request } from 'http'

/** Answers the challenge; needs no token, tells nothing about it */
export const HELLO_PATH = '/dari-agent/hello'

const NONCE = /^[A-Za-z0-9_-]{16,128}$/

export function validNonce (nonce: string): boolean {
    return NONCE.test(nonce)
}

/** The answer to `nonce` of a server that holds `token` */
export function helloProof (token: string, nonce: string): string {
    return createHmac('sha256', token).update(`dari-agent-hello:${nonce}`).digest('hex')
}

/** True when the server on 127.0.0.1:`port` holds `token` (a Dari SSH agent server of another window) */
export function isOurServer (port: number, token: string, timeoutMs = 1500): Promise<boolean> {
    const nonce = randomBytes(24).toString('base64url')
    const expected = Buffer.from(helloProof(token, nonce), 'hex')
    return new Promise(resolve => {
        const req = request({
            host: '127.0.0.1',
            port,
            path: `${HELLO_PATH}?nonce=${nonce}`,
            method: 'GET',
            headers: { Host: `127.0.0.1:${port}` },
            timeout: timeoutMs,
        }, res => {
            const chunks: Buffer[] = []
            let size = 0
            res.on('data', (chunk: Buffer) => {
                size += chunk.length
                if (size <= 4096) {
                    chunks.push(chunk)
                }
            })
            res.on('end', () => {
                try {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { proof?: unknown }
                    const proof = typeof body.proof === 'string' && /^[0-9a-f]{64}$/.test(body.proof) ? Buffer.from(body.proof, 'hex') : undefined
                    resolve(res.statusCode === 200 && !!proof && timingSafeEqual(proof, expected))
                } catch {
                    resolve(false)
                }
            })
            res.on('error', () => resolve(false))
        })
        req.on('timeout', () => req.destroy())
        req.on('error', () => resolve(false))
        req.end()
    })
}
