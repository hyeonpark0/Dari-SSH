import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as crypto from 'crypto'
import { utils as sshUtils } from 'ssh2'

/** Builds an unencrypted PuTTY v2 key file for an RSA key (the format puttygen writes). */
function ppkV2 (key: crypto.KeyObject): string {
    const jwk = key.export({ format: 'jwk' }) as Record<string, string>
    const b = (s: string) => Buffer.from(s, 'base64url')
    const mpint = (buf: Buffer) => {
        const v = buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf
        const len = Buffer.alloc(4)
        len.writeUInt32BE(v.length)
        return Buffer.concat([len, v])
    }
    const str = (v: Buffer | string) => {
        const buf = Buffer.from(v)
        const len = Buffer.alloc(4)
        len.writeUInt32BE(buf.length)
        return Buffer.concat([len, buf])
    }
    const pub = Buffer.concat([str('ssh-rsa'), mpint(b(jwk.e)), mpint(b(jwk.n))])
    const priv = Buffer.concat([mpint(b(jwk.d)), mpint(b(jwk.p)), mpint(b(jwk.q)), mpint(b(jwk.qi))])
    const comment = 'dari-test'
    const macKey = crypto.createHash('sha1').update('putty-private-key-file-mac-key').digest()
    const mac = crypto.createHmac('sha1', macKey).update(Buffer.concat([str('ssh-rsa'), str('none'), str(comment), str(pub), str(priv)])).digest('hex')
    const lines = (buf: Buffer) => buf.toString('base64').match(/.{1,64}/g)!
    const pubLines = lines(pub)
    const privLines = lines(priv)
    return [
        'PuTTY-User-Key-File-2: ssh-rsa', 'Encryption: none', `Comment: ${comment}`,
        `Public-Lines: ${pubLines.length}`, ...pubLines, `Private-Lines: ${privLines.length}`, ...privLines, `Private-MAC: ${mac}`, '',
    ].join('\r\n')
}

describe('PuTTY keys (CONN-23)', () => {
    it('ssh2 reads PPK v2 keys and signs with them', () => {
        const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
        const parsed = sshUtils.parseKey(ppkV2(privateKey))
        assert.ok(!(parsed instanceof Error), String(parsed))
        const key = Array.isArray(parsed) ? parsed[0] : parsed
        assert.equal(key.type, 'ssh-rsa')
        const data = Buffer.from('challenge')
        const sig = key.sign(data, 'sha256')
        assert.ok(crypto.verify('sha256', data, publicKey, sig as Buffer), 'signature made with the PPK key verifies')
    })
})
