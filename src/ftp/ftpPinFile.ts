/**
 * SEC-29: the FTPS certificate fingerprints trusted in a dialog (`host:port` → fingerprint), kept in
 * a JSON file in the extension's global storage folder. No `vscode` import (unit tested).
 *
 * Not in `globalState`: VS Code keeps an extension's whole globalState as one value and sends a
 * window's own write back to it about 100 ms later. When the same extension writes again in between,
 * that late copy briefly replaces the newer one, so a certificate replaced right after another write
 * was read as the old one, and any write in that moment saved the old one again. The file is read
 * fresh on every check, so every window sees the same pins and nothing comes back.
 */
import * as fs from 'fs'
import * as path from 'path'

export const PIN_FILE_NAME = 'ftp-trusted-certificates.json'

const RENAME_RETRIES = 5

/**
 * The pins in the file; undefined when there is none yet. Throws when it can't be read or is not
 * a JSON object: pins are never dropped silently (a dropped pin would ask about a changed
 * certificate as if it were new).
 */
export async function readPinFile (file: string): Promise<Record<string, string> | undefined> {
    let text: string
    try {
        text = await fs.promises.readFile(file, 'utf8')
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined
        }
        throw e
    }
    const data: unknown = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('not a JSON object')
    }
    const pins: Record<string, string> = {}
    for (const [key, value] of Object.entries(data)) {
        if (typeof value === 'string' && value) {
            pins[key] = value
        }
    }
    return pins
}

/** Replaces the file: written next to it, then renamed, so no reader sees half of it */
export async function writePinFile (file: string, pins: Record<string, string>): Promise<void> {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await fs.promises.writeFile(tmp, `${JSON.stringify(pins, null, 4)}\n`, 'utf8')
    for (let attempt = 1; ; attempt++) {
        try {
            await fs.promises.rename(tmp, file)
            return
        } catch (e) {
            // Windows: another window may be reading the file at this moment
            const code = (e as NodeJS.ErrnoException).code
            if (attempt < RENAME_RETRIES && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
                await new Promise(r => setTimeout(r, 20 * attempt))
                continue
            }
            await fs.promises.rm(tmp, { force: true })
            throw e
        }
    }
}
