/**
 * TERM-27: keyword highlighting in SSH terminals — settings `dari.terminal.highlight.enabled` and
 * `dari.terminal.highlight.rules` (src/terminal/highlight.ts does the work). Rules that cannot be
 * used are skipped, logged, and reported once per change of the setting.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { CONFIG_SECTION } from '../config/profileStore'
import { CompiledRule, compileHighlights, DEFAULT_HIGHLIGHT_RULES } from '../terminal/highlight'
import { CommandContext } from './common'
import type { Register } from './commands'

const ENABLED = 'terminal.highlight.enabled'
const RULES = 'terminal.highlight.rules'

let rules: CompiledRule[] | undefined
let problems: string[] = []

/** What the toggle command returns (tests, other extensions) */
export interface HighlightState {
    enabled: boolean
    rules: number
    problems: string[]
}

function config (): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION)
}

function load (ctx: CommandContext, report: boolean): void {
    if (!config().get<boolean>(ENABLED, true)) {
        rules = undefined
        problems = []
        return
    }
    const compiled = compileHighlights(config().get<unknown>(RULES, DEFAULT_HIGHLIGHT_RULES))
    rules = compiled.rules
    problems = compiled.problems
    if (compiled.problems.length) {
        ctx.logger.warn(`dari.${RULES}: ${compiled.problems.join('; ')}`)
        if (report) {
            const open = t('Open Settings')
            void vscode.window.showWarningMessage(t('SSH: some keyword highlighting rules are skipped — {0}', compiled.problems.join('; ')), open).then(pick => {
                if (pick === open) {
                    void vscode.commands.executeCommand('workbench.action.openSettings', `dari.${RULES}`)
                }
            })
        }
    }
}

/** The rules for SSH terminal output now; undefined while highlighting is off */
export function highlightRules (): CompiledRule[] | undefined {
    return rules
}

/** Loads the rules (and again when the settings change) and registers the commands */
export function registerHighlightCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    load(ctx, false)
    return [
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(`${CONFIG_SECTION}.${ENABLED}`) || e.affectsConfiguration(`${CONFIG_SECTION}.${RULES}`)) {
                load(ctx, true)
            }
        }),
        // `{ enabled }` sets it instead of toggling (tests, other extensions), without a message
        reg('terminalToggleHighlight', t('Keyword highlighting'), async (arg: unknown): Promise<HighlightState> => {
            const wanted = (arg as { enabled?: unknown } | undefined)?.enabled
            const on = typeof wanted === 'boolean' ? wanted : !config().get<boolean>(ENABLED, true)
            if (on !== config().get<boolean>(ENABLED, true)) {
                await config().update(ENABLED, on, vscode.ConfigurationTarget.Global)
            }
            load(ctx, false)
            if (typeof wanted !== 'boolean') {
                void vscode.window.showInformationMessage(on
                    ? t('SSH: keyword highlighting is on. New output in SSH terminals gets colors (setting dari.terminal.highlight.rules).')
                    : t('SSH: keyword highlighting is off.'))
            }
            return { enabled: on, rules: rules?.length ?? 0, problems }
        }),
        reg('editHighlightRules', t('Edit keyword highlighting rules'), () =>
            vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: `dari.${RULES}`, edit: true } })),
    ]
}
