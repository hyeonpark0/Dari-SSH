/**
 * SEC-18: names in a remote folder listing end up as local file names when a folder is downloaded
 * (VS Code's copy joins each child name to the target folder) or synced. A name a POSIX server can
 * never have (with "/" or NUL), or one Windows reads as a path ("..\..\x" is a valid Linux file
 * name), would write outside the chosen folder. Such entries are left out of listings.
 * No `vscode` import (unit tested).
 */
import * as path from 'path'

/** False for a listing entry that must not be shown (and so never copied to this PC) */
export function isListableName (name: string, platform: NodeJS.Platform = process.platform): boolean {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
        return false
    }
    return !(platform === 'win32' && name.includes('\\'))
}

/**
 * The local path of `rel` ("/"-separated, relative to the linked folder) below `root`;
 * undefined when it would land outside `root`.
 */
export function localPathInside (root: string, rel: string, platform: NodeJS.Platform = process.platform): string | undefined {
    const api = platform === 'win32' ? path.win32 : path.posix
    const parts = rel.split('/')
    if (!parts.every(part => isListableName(part, platform))) {
        return undefined
    }
    const full = api.join(root, ...parts)
    const back = api.relative(root, full)
    return back && !back.startsWith('..') && !api.isAbsolute(back) ? full : undefined
}
