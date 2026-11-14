/**
 * SFTP-14: decides whether the logged-in user can write a remote file, so VS Code can open it
 * read-only instead of failing on save. SFTP reports owner/group/mode; the user's own ids come
 * from `id -u; id -G` (exec channel). Without them, only files with no write bit at all count as
 * read-only. The server still has the final say — this only changes how the editor opens the file.
 */

export interface RemoteIdentity {
    uid: number
    gids: number[]
}

/** Parses the output of `id -u; id -G` ("1000\n1000 4 27\n"). */
export function parseIdOutput (output: string): RemoteIdentity | undefined {
    const [uidLine, gidLine] = output.trim().split(/\r?\n/)
    const uid = Number(uidLine?.trim())
    if (!uidLine || !Number.isInteger(uid) || uid < 0) {
        return undefined
    }
    const gids = (gidLine ?? '').trim().split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n >= 0)
    return { uid, gids }
}

export const ID_COMMAND = 'id -u; id -G'

export interface OwnedMode {
    /** permission bits (mode & 0o7777) */
    permissions: number
    uid?: number
    gid?: number
}

export function isWritable (stat: OwnedMode, who: RemoteIdentity | undefined): boolean {
    const p = stat.permissions
    if (!who || stat.uid === undefined || stat.gid === undefined) {
        return (p & 0o222) !== 0
    }
    if (who.uid === 0) {
        return true
    }
    if (stat.uid === who.uid) {
        return (p & 0o200) !== 0
    }
    if (who.gids.includes(stat.gid)) {
        return (p & 0o020) !== 0
    }
    return (p & 0o002) !== 0
}
