/** Settings that existed under the pre-release prefix `sshTool.*` (renamed to `dari.*` in 0.4.0). */

export const LEGACY_SECTION = 'sshTool'

/** Setting keys (relative to the section) that existed under the old prefix. */
export const MIGRATED_KEYS = [
    'hosts',
    'verifyHostKeys',
    'importSshConfig',
    'sshConfigPath',
    'agentPath',
    'sftp.watchInterval',
    'sftp.largeFileWarningMB',
] as const

/** Keys whose legacy value should be copied: set under the old prefix, still unset under the new one. */
export function keysToMigrate (
    legacy: (key: string) => unknown,
    current: (key: string) => unknown,
): string[] {
    return MIGRATED_KEYS.filter(k => legacy(k) !== undefined && current(k) === undefined)
}
