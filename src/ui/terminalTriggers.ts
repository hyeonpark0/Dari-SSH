/**
 * TERM-28: output triggers in SSH terminals — settings `dari.terminal.triggers.enabled` and
 * `dari.terminal.triggers` (src/terminal/triggers.ts finds the matches). A rule shows a notification
 * or types its text into the terminal the output came from; each terminal can also be switched off on
 * its own. What fired is logged to the output channel. Rules that cannot be used are skipped, logged,
 * and reported once per change of the setting.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { CONFIG_SECTION } from '../config/profileStore'
import { Logger } from '../core/log'
import { compileTriggers, CompiledTrigger, SEND_LIMIT, SEND_WINDOW_MS, triggerAppliesTo, TriggerGuard, TriggerMatcher } from '../terminal/triggers'
import { plainTerminalName, SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import { CommandContext } from './common'
import type { Register } from './commands'

const ENABLED = 'terminal.triggers.enabled'
const RULES = 'terminal.triggers'
/** Fired triggers kept per terminal (the toggle command returns them) */
const HISTORY = 50

let rules: CompiledTrigger[] = []
let problems: string[] = []
let enabled = true
let logger: Logger | undefined

/** A trigger that acted */
export interface FiredTrigger {
    rule: number
    action: 'notify' | 'send'
    /** The text that matched */
    text: string
}

/** What the toggle commands return (tests, other extensions) */
export interface TriggerState {
    /** Setting dari.terminal.triggers.enabled */
    enabled: boolean
    rules: number
    problems: string[]
    /** The terminal (terminal command only) */
    terminal?: string
    /** Triggers on in that terminal (also needs `enabled`) */
    terminalEnabled?: boolean
    /** What fired in that terminal, oldest first */
    fired?: FiredTrigger[]
}

interface Entry {
    matcher: TriggerMatcher
    guard: TriggerGuard
    off: boolean
    fired: FiredTrigger[]
}

const entries = new WeakMap<SshPseudoterminal, Entry>()

function config (): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION)
}

function entryOf (pty: SshPseudoterminal): Entry {
    let entry = entries.get(pty)
    if (!entry) {
        entry = { matcher: new TriggerMatcher(), guard: new TriggerGuard(), off: false, fired: [] }
        entries.set(pty, entry)
    }
    return entry
}

function terminalOf (pty: SshPseudoterminal): vscode.Terminal | undefined {
    return vscode.window.terminals.find(term => sshPtyFor(term) === pty)
}

function nameOf (pty: SshPseudoterminal): string {
    const terminal = terminalOf(pty)
    return terminal ? plainTerminalName(terminal.name) : pty.profile.name
}

function short (text: string): string {
    return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

function openRules (): void {
    void vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: `dari.${RULES}`, edit: true } })
}

function load (ctx: CommandContext, report: boolean): void {
    enabled = config().get<boolean>(ENABLED, true)
    const compiled = compileTriggers(config().get<unknown>(RULES, []))
    rules = compiled.rules
    problems = compiled.problems
    if (compiled.problems.length) {
        ctx.logger.warn(`dari.${RULES}: ${compiled.problems.join('; ')}`)
        if (report) {
            const open = t('Open Settings')
            void vscode.window.showWarningMessage(t('SSH: some output trigger rules are skipped — {0}', compiled.problems.join('; ')), open).then(pick => {
                if (pick === open) {
                    void vscode.commands.executeCommand('workbench.action.openSettings', `dari.${RULES}`)
                }
            })
        }
    }
}

function act (pty: SshPseudoterminal, entry: Entry, rule: CompiledTrigger, matched: string): void {
    const name = nameOf(pty)
    const verdict = entry.guard.check(rule, Date.now())
    if (verdict === 'cooldown') {
        return
    }
    if (verdict === 'limit') {
        entry.off = true
        logger?.warn(`trigger ${name}: rule ${rule.index} wants to send more than ${SEND_LIMIT} times in ${SEND_WINDOW_MS / 1000} s — triggers off in this terminal`)
        const edit = t('Edit Rules')
        void vscode.window.showWarningMessage(
            t('SSH {0}: output triggers typed text {1} times in {2} seconds, which looks like a loop (rule {3}). Triggers are now off in this terminal.', name, SEND_LIMIT, SEND_WINDOW_MS / 1000, rule.index),
            edit,
        ).then(pick => {
            if (pick === edit) {
                openRules()
            }
        })
        return
    }
    entry.fired.push({ rule: rule.index, action: rule.action, text: matched })
    entry.fired.splice(0, Math.max(0, entry.fired.length - HISTORY))
    if (rule.action === 'send') {
        // The text itself is not logged: it comes from the settings and may be something private
        logger?.info(`trigger ${name}: rule ${rule.index} matched ${JSON.stringify(short(matched))} → typed ${rule.text!.length} character(s)`)
        if (pty.isOpen && !pty.transferring) {
            pty.handleInput(rule.text!, false)
        }
        return
    }
    logger?.info(`trigger ${name}: rule ${rule.index} matched ${JSON.stringify(short(matched))} → notification`)
    const show = t('Show')
    void vscode.window.showInformationMessage(t('SSH {0}: {1}', name, rule.text ?? t('output trigger: {0}', short(matched))), show).then(pick => {
        if (pick === show) {
            terminalOf(pty)?.show(false)
        }
    })
}

/** Output hook: finds trigger matches in this terminal's output and acts on them */
export function triggerOutput (pty: SshPseudoterminal, text: string): void {
    // Fed even without rules, so the alternate screen state is right when rules are added
    const entry = entryOf(pty)
    const active = enabled && !entry.off ? rules.filter(r => triggerAppliesTo(r, pty.profile)) : []
    for (const found of entry.matcher.feed(text, active)) {
        if (entry.off) {
            // the loop guard just turned this terminal off
            return
        }
        act(pty, entry, found.rule, found.text)
    }
}

/** A new shell in the terminal (reconnect): forget the line the old one was writing */
export function resetTriggers (pty: SshPseudoterminal): void {
    entries.get(pty)?.matcher.reset()
}

interface ToggleArgs {
    /** Tab name (without markers); default: the active terminal */
    terminal?: string
    /** true / false: turn on / off; default: toggle */
    enabled?: boolean
    /** Only return the state (tests) */
    status?: boolean
}

function parseArgs (arg: unknown): ToggleArgs {
    const raw = (arg && typeof arg === 'object' && !(arg instanceof vscode.Uri) ? arg : {}) as Record<string, unknown>
    return {
        terminal: typeof raw.terminal === 'string' ? raw.terminal : undefined,
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
        status: raw.status === true,
    }
}

function targetPty (args: ToggleArgs): SshPseudoterminal {
    if (args.terminal !== undefined) {
        const terminal = vscode.window.terminals.find(term => sshPtyFor(term) && plainTerminalName(term.name) === args.terminal)
        if (!terminal) {
            throw new Error(t('No SSH terminal named {0}', args.terminal))
        }
        return sshPtyFor(terminal)!
    }
    const pty = sshPtyFor(vscode.window.activeTerminal)
    if (!pty) {
        throw new Error(t('Not an SSH terminal'))
    }
    return pty
}

function state (pty?: SshPseudoterminal): TriggerState {
    const result: TriggerState = { enabled, rules: rules.length, problems }
    if (pty) {
        const entry = entries.get(pty)
        result.terminal = nameOf(pty)
        result.terminalEnabled = !entry?.off
        result.fired = [...entry?.fired ?? []]
    }
    return result
}

/** Loads the rules (and again when the settings change) and registers the commands */
export function registerTriggerCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    logger = ctx.logger
    load(ctx, false)
    return [
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(`${CONFIG_SECTION}.${ENABLED}`) || e.affectsConfiguration(`${CONFIG_SECTION}.${RULES}`)) {
                load(ctx, true)
            }
        }),
        // This terminal only; `{ terminal, enabled }` sets it instead of toggling, without a message; `{ status: true }` only returns the state
        reg('terminalToggleTriggers', t('Output triggers'), (arg: unknown): TriggerState => {
            const args = parseArgs(arg)
            const pty = targetPty(args)
            if (args.status) {
                return state(pty)
            }
            const entry = entryOf(pty)
            const on = args.enabled ?? entry.off
            if (on && entry.off) {
                entry.guard.reset()
            }
            entry.off = !on
            if (args.enabled === undefined) {
                const name = nameOf(pty)
                void vscode.window.showInformationMessage(!on
                    ? t('SSH {0}: output triggers are off in this terminal.', name)
                    : enabled
                        ? t('SSH {0}: output triggers are on in this terminal ({1} rule(s), setting dari.terminal.triggers).', name, rules.filter(r => triggerAppliesTo(r, pty.profile)).length)
                        : t('SSH {0}: output triggers are on in this terminal, but off for all terminals (setting dari.terminal.triggers.enabled).', name))
            }
            return state(pty)
        }),
        // Every terminal (the setting); `{ enabled }` sets it instead of toggling, without a message
        reg('toggleTriggers', t('Output triggers'), async (arg: unknown): Promise<TriggerState> => {
            const wanted = parseArgs(arg).enabled
            const on = wanted ?? !config().get<boolean>(ENABLED, true)
            if (on !== config().get<boolean>(ENABLED, true)) {
                await config().update(ENABLED, on, vscode.ConfigurationTarget.Global)
            }
            load(ctx, false)
            if (wanted === undefined) {
                void vscode.window.showInformationMessage(on
                    ? t('SSH: output triggers are on ({0} rule(s), setting dari.terminal.triggers).', rules.length)
                    : t('SSH: output triggers are off in all terminals.'))
            }
            return state()
        }),
        reg('editTriggerRules', t('Edit output trigger rules'), () => openRules()),
    ]
}
