/**
 * Makes X.509 certificates for tests (EC P-256, signed with ECDSA-SHA256) with any dates, so no key
 * has to be kept in the repository and "expires in 10 days" stays true whenever the tests run.
 */
import * as crypto from 'crypto'

function der (tag: number, content: Buffer): Buffer {
    const n = content.length
    let len: number[]
    if (n < 0x80) {
        len = [n]
    } else {
        const bytes: number[] = []
        for (let v = n; v > 0; v >>= 8) {
            bytes.unshift(v & 0xff)
        }
        len = [0x80 | bytes.length, ...bytes]
    }
    return Buffer.concat([Buffer.from([tag, ...len]), content])
}

const seq = (...parts: Buffer[]): Buffer => der(0x30, Buffer.concat(parts))
const set = (...parts: Buffer[]): Buffer => der(0x31, Buffer.concat(parts))

function oid (s: string): Buffer {
    const [a, b, ...rest] = s.split('.').map(Number)
    const bytes = [40 * a + b]
    for (const v of rest) {
        const chunk = [v & 0x7f]
        for (let x = v >> 7; x > 0; x >>= 7) {
            chunk.unshift(0x80 | (x & 0x7f))
        }
        bytes.push(...chunk)
    }
    return der(0x06, Buffer.from(bytes))
}

function integer (n: number): Buffer {
    const bytes: number[] = []
    for (let v = n; v > 0; v = Math.floor(v / 256)) {
        bytes.unshift(v % 256)
    }
    if (!bytes.length || bytes[0] & 0x80) {
        bytes.unshift(0)
    }
    return der(0x02, Buffer.from(bytes))
}

function time (ms: number): Buffer {
    const iso = new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) // YYYYMMDDHHMMSS
    const year = Number(iso.slice(0, 4))
    return year < 2050 ? der(0x17, Buffer.from(`${iso.slice(2)}Z`)) : der(0x18, Buffer.from(`${iso}Z`))
}

const name = (cn: string, o?: string): Buffer => seq(
    ...o ? [set(seq(oid('2.5.4.10'), der(0x0c, Buffer.from(o))))] : [],
    set(seq(oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))),
)

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'))

export interface TestCert {
    /** PEM */
    cert: string
    /** PEM (PKCS#8) */
    key: string
}

export interface TestCertOptions {
    cn: string
    altNames?: string[]
    /** Epoch ms */
    notBefore?: number
    notAfter: number
    /** Signed by this certificate's key and with its subject as issuer; self-signed without */
    issuer?: { cn: string, o?: string, key: string }
    serial?: number
}

export function makeCert (o: TestCertOptions): TestCert {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const signer = o.issuer ? crypto.createPrivateKey(o.issuer.key) : privateKey
    const extensions = o.altNames?.length
        ? [der(0xa3, seq(seq(oid('2.5.29.17'), der(0x04, seq(...o.altNames.map(n => der(0x82, Buffer.from(n))))))))]
        : []
    const tbs = seq(
        der(0xa0, integer(2)),
        integer(o.serial ?? Math.floor(Math.random() * 1e9) + 1),
        ECDSA_SHA256,
        o.issuer ? name(o.issuer.cn, o.issuer.o) : name(o.cn),
        seq(time(o.notBefore ?? Date.now() - 86400000), time(o.notAfter)),
        name(o.cn),
        publicKey.export({ type: 'spki', format: 'der' }),
        ...extensions,
    )
    const signature = crypto.sign('sha256', tbs, signer)
    const cert = seq(tbs, ECDSA_SHA256, der(0x03, Buffer.concat([Buffer.from([0]), signature])))
    const b64 = cert.toString('base64').match(/.{1,64}/g)!.join('\n')
    return {
        cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
        key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }
}
