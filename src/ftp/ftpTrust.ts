/**
 * Trusted FTPS certificates (CONN-35, SEC-29): which fingerprint is pinned for a server and what a
 * certificate the system does not trust means against it. No `vscode` import (unit tested).
 *
 * A pin comes from the user setting `dari.ftp.trustedCertificates` (shared, synced; it wins) or from
 * the extension storage (trusted in a dialog). A certificate that differs from its pin is refused
 * like a changed SSH host key: replacing a saved pin is a separate command that fetches the
 * certificate again and asks once more; a pin from the setting is changed in the setting.
 */

/** `host:port`, the key of both pin maps */
export function certificateKey (host: string, port: number): string {
    return `${host}:${port}`
}

/** 32 hex bytes with or without separators → `AA:BB:…`; undefined for anything else */
export function normalizeFingerprint (fp: unknown): string | undefined {
    if (typeof fp !== 'string') {
        return undefined
    }
    const hex = fp.replace(/[\s:]/g, '').toUpperCase()
    return /^[0-9A-F]{64}$/.test(hex) ? hex.replace(/(..)(?!$)/g, '$1:') : undefined
}

export type CertificatePinSource = 'settings' | 'saved'

export interface CertificatePin {
    source: CertificatePinSource
    /** As written (a setting may be malformed; it then matches nothing) */
    fingerprint: string
}

/** The pin of a server: the setting first, then the extension storage */
export function certificatePin (key: string, settings: Record<string, unknown> | undefined, saved: Record<string, unknown> | undefined): CertificatePin | undefined {
    const fromSettings = settings?.[key]
    if (typeof fromSettings === 'string' && fromSettings.trim()) {
        return { source: 'settings', fingerprint: fromSettings.trim() }
    }
    const fromSaved = saved?.[key]
    if (typeof fromSaved === 'string' && fromSaved) {
        return { source: 'saved', fingerprint: fromSaved }
    }
    return undefined
}

export function sameFingerprint (a: string, b: string): boolean {
    const x = normalizeFingerprint(a)
    return x !== undefined && x === normalizeFingerprint(b)
}

/**
 * A certificate the system does not trust, against the server's pin:
 * - `pinned`: the pinned one, connect without a question
 * - `unknown`: nothing pinned, ask once ("Trust and connect")
 * - `changed`: another one than pinned (or no fingerprint at all), refuse (SEC-29)
 */
export type CertificateCheck = 'pinned' | 'unknown' | 'changed'

export function checkCertificate (fingerprint: string, pin: CertificatePin | undefined): CertificateCheck {
    if (!pin) {
        return 'unknown'
    }
    return sameFingerprint(fingerprint, pin.fingerprint) ? 'pinned' : 'changed'
}

/**
 * What "Replace Trusted FTPS Certificate" can do after fetching the certificate again:
 * - `replace`: a saved pin differs from what the server shows, re-pin after a confirmation
 * - `same`: the server shows the pinned certificate, nothing to replace
 * - `settings`: the pin is in the user setting, which only the user edits
 * - `system`: the system trusts the certificate now, so no pin is checked (a saved one can go)
 * - `none`: nothing pinned yet; connecting asks about it
 */
export type ReplacePlan = 'replace' | 'same' | 'settings' | 'system' | 'none'

export function replacePlan (current: { fingerprint: string, trusted: boolean }, pin: CertificatePin | undefined): ReplacePlan {
    if (current.trusted) {
        return 'system'
    }
    if (!pin) {
        return 'none'
    }
    if (sameFingerprint(current.fingerprint, pin.fingerprint)) {
        return 'same'
    }
    return pin.source === 'settings' ? 'settings' : 'replace'
}
