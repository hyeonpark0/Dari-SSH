/**
 * One-time copy of user settings from the pre-release prefix `sshTool.*` to `dari.*`.
 * Only user (global) values are considered — workspace values were never honoured for these keys.
 */
import * as vscode from 'vscode'
import { Logger } from '../core/log'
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
        logger.warn(`이전 설정(${LEGACY_SECTION}.*) 옮기기 실패: ${errorMessage(e)}`)
        return
    }
    logger.info(`이전 설정을 옮겼습니다: ${keys.map(k => `${LEGACY_SECTION}.${k} → ${section}.${k}`).join(', ')}`)
    void vscode.window.showInformationMessage(
        `SSH: 이전 설정 ${keys.length}개(${LEGACY_SECTION}.*)를 ${section}.* 로 옮겼습니다.`,
        '이전 설정 지우기',
    ).then(async pick => {
        if (!pick) {
            return
        }
        for (const key of keys) {
            await oldConfig.update(key, undefined, vscode.ConfigurationTarget.Global)
        }
    })
}
