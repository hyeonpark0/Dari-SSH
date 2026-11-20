/**
 * Terminal conveniences that need VS Code state or UI (plugged into the pty with setTerminalHooks):
 * - TERM-25: offer the saved login password when sudo asks for it (never typed without a click)
 * - TERM-26: SSH terminals die with the window; remember them and offer to reopen after a reload
 * - TERM-15: remember the last directory per host for hosts with rememberCwd
 * - output goes to the session log and the activity / quiet notifications
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { hostPasswordKey } from '../config/secrets'
import { openSshTerminal, setTerminalHooks, SshPseudoterminal, sshPtyFor } from '../terminal/sshPty'
import { promptMatchesUser } from '../terminal/sudoPrompt'
import { CommandContext } from './common'
import { offerPortForward } from './portForwardOffer'
import { autoLogging, logOutput, startLog, stopLog } from './terminalLogging'
import { notifyOutput } from './terminalNotify'
import { handleDrop } from './terminalDrop'
import { suggestHooks } from './terminalSuggest'
import { highlightRules } from './terminalHighlight'
import { resetTriggers, triggerOutput } from './terminalTriggers'
import { zmodemHook } from './zmodem'

const OPEN_TERMINALS_KEY = 'dari.openTerminals'
const LAST_CWD_KEY = 'dari.lastCwd'
/** Removal of a closed terminal is delayed so a window reload (which kills the extension host first) keeps the list */
const FORGET_DELAY_MS = 2000
/** sudo asking again this soon after we typed the saved password means it was the wrong one */
const RETRY_WINDOW_MS = 15000

interface OpenTerminal {
    hostId: string
    cwd?: string
}

function setting<T> (key: string, fallback: T): T {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<T>(key, fallback)
}

export function setupTerminalSessions (ctx: CommandContext, workspaceState: vscode.Memento, globalState: vscode.Memento): vscode.Disposable {
    const disposables: vscode.Disposable[] = []
    const open = new Map<SshPseudoterminal, OpenTerminal>()
    const offering = new Set<SshPseudoterminal>()
    const declined = new WeakSet<SshPseudoterminal>()
    const typedAt = new WeakMap<SshPseudoterminal, number>()

    // What was open before this window (re)loaded; read before anything overwrites it
    const previous = workspaceState.get<OpenTerminal[]>(OPEN_TERMINALS_KEY, [])

    const save = (): Thenable<void> => workspaceState.update(OPEN_TERMINALS_KEY, [...open.values()])

    const rememberCwd = (pty: SshPseudoterminal, cwd: string): void => {
        if (pty.profile.rememberCwd && pty.profile.source !== 'quick') {
            const all = globalState.get<Record<string, string>>(LAST_CWD_KEY, {})
            void globalState.update(LAST_CWD_KEY, { ...all, [pty.profile.id]: cwd })
        }
    }

    const offerSudoPassword = async (pty: SshPseudoterminal, user: string, activity: number): Promise<void> => {
        const password = await ctx.secrets.get(hostPasswordKey(pty.profile, user))
        if (!password) {
            return
        }
        offering.add(pty)
        const enter = t('Enter password')
        const notHere = t('Not in this terminal')
        let pick: string | undefined
        // SEC-35: the prompt is only text in the output: a nested ssh, a container or a log being
        // shown can print it too, so the offer says so (and when the password is shared by a profile)
        const sharedBy = pty.profile.authProfilePassword && pty.profile.authProfileName ? pty.profile.authProfileName : undefined
        const message = sharedBy
            ? t('SSH {0}: a sudo prompt for {1} appeared. Enter the saved password of the authentication profile {2} (used by other hosts too)? Only if this is sudo on {0}, not a nested ssh, a container or a log being shown.', pty.profile.name, user, sharedBy)
            : t('SSH {0}: a sudo prompt for {1} appeared. Enter the saved password? Only if this is sudo on {0}, not a nested ssh, a container or a log being shown.', pty.profile.name, user)
        try {
            pick = await vscode.window.showInformationMessage(message, enter, notHere)
        } finally {
            offering.delete(pty)
        }
        if (pick === enter) {
            if (pty.typeSecretIfIdle(activity, password)) {
                typedAt.set(pty, Date.now())
            } else {
                void vscode.window.showWarningMessage(t('SSH: the terminal changed after sudo asked, so the password was not entered.'))
            }
        } else if (pick === notHere) {
            declined.add(pty)
        }
    }

    setTerminalHooks({
        sudoPrompt: (pty, prompt, activity) => {
            const user = pty.loginUser
            if (setting<string>('terminal.sudoPassword', 'ask') === 'never' || declined.has(pty) || offering.has(pty) || !user || !promptMatchesUser(prompt, user)) {
                return
            }
            if (Date.now() - (typedAt.get(pty) ?? 0) < RETRY_WINDOW_MS) {
                // Don't offer the same wrong password in a loop
                declined.add(pty)
                void vscode.window.showWarningMessage(t('SSH {0}: sudo did not accept the saved password (the sudo password may differ from the SSH password).', pty.profile.name))
                return
            }
            void offerSudoPassword(pty, user, activity).catch(e => ctx.logger.warn(`sudo password offer failed: ${errorMessage(e)}`))
        },
        shellOpened: pty => {
            resetTriggers(pty)
            if (autoLogging()) {
                startLog(pty, ctx.logger)
            }
            if (pty.profile.source !== 'quick') {
                open.set(pty, { hostId: pty.profile.id, cwd: pty.cwd })
                void save()
            }
        },
        cwdChanged: (pty, cwd) => {
            const entry = open.get(pty)
            if (entry) {
                entry.cwd = cwd
                void save()
            }
            rememberCwd(pty, cwd)
        },
        rememberedCwd: profile => globalState.get<Record<string, string>>(LAST_CWD_KEY, {})[profile.id],
        portDetected: (pty, port) => void offerPortForward(pty, port),
        output: (pty, text) => {
            logOutput(pty, text)
            notifyOutput(pty, text)
            triggerOutput(pty, text)
        },
        zmodem: zmodemHook,
        highlights: () => highlightRules(),
        drop: (pty, data) => handleDrop(ctx, pty, data),
        suggest: suggestHooks(ctx),
    })
    disposables.push({ dispose: () => setTerminalHooks({}) })

    disposables.push(vscode.window.onDidCloseTerminal(terminal => {
        const pty = sshPtyFor(terminal)
        if (pty) {
            stopLog(pty)
        }
        if (pty && open.has(pty)) {
            const timer = setTimeout(() => {
                open.delete(pty)
                void save()
            }, FORGET_DELAY_MS)
            disposables.push({ dispose: () => clearTimeout(timer) })
        }
    }))

    void save()
    void offerRestore(ctx, previous)
    return vscode.Disposable.from(...disposables)
}

async function offerRestore (ctx: CommandContext, previous: OpenTerminal[]): Promise<void> {
    const mode = setting<string>('terminal.restore', 'ask')
    const restorable = previous
        .map(e => ({ ...e, profile: ctx.store.get(e.hostId) }))
        .filter((e): e is OpenTerminal & { profile: NonNullable<typeof e.profile> } => !!e.profile)
    if (!restorable.length || mode === 'never') {
        return
    }
    if (mode === 'ask') {
        const reopen = t('Reopen')
        const names = [...new Set(restorable.map(e => e.profile.name))].join(', ')
        const pick = await vscode.window.showInformationMessage(
            t('SSH: {0} terminal(s) were open before the window reloaded ({1}). Reopen them?', restorable.length, names),
            reopen,
        )
        if (pick !== reopen) {
            return
        }
    }
    for (const e of restorable) {
        openSshTerminal(e.profile, ctx.manager, ctx.logger, e.cwd)
    }
}
