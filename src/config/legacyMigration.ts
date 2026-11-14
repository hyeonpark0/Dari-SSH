/**
 * One-time copy of user settings from the pre-release prefix `sshTool.*` to `dari.*`.
 * Only user (global) values are considered — workspace values were never honoured for these keys.
 */
import * as vscode from 'vscode'
import { Logger } from '../core/log'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { keysToMigrate, LEGACY_SECTION } from './legacySettings'

export async function migrateLegacySettings (section: string, logger: Logger): Promise<void> {
    const oldConfig = vscode.workspace.getConfiguration(LEGACY_SECTION)
    const newConfig = vscode.workspace.getConfiguration(section)
    const keys = keysToMigrate(
        k => oldConfig.inspect(k)?.globalValue,
        k => newConfig.inspect(k)?.globalValue,
    )
    if (!keys.length) {
        return
    }
    try {
        for (const key of keys) {
            await newConfig.update(key, oldConfig.inspect(key)?.globalValue, vscode.ConfigurationTarget.Global)
        }
    } catch (e) {
        logger.warn(`could not migrate old settings (${LEGACY_SECTION}.*): ${errorMessage(e)}`)
        return
    }
    logger.info(`migrated old settings: ${keys.map(k => `${LEGACY_SECTION}.${k} → ${section}.${k}`).join(', ')}`)
    void vscode.window.showInformationMessage(
        t('SSH: Moved {0} old settings ({1}.*) to {2}.*.', keys.length, LEGACY_SECTION, section),
        t('Remove Old Settings'),
    ).then(async pick => {
        if (!pick) {
            return
        }
        for (const key of keys) {
            await oldConfig.update(key, undefined, vscode.ConfigurationTarget.Global)
        }
    })
}
