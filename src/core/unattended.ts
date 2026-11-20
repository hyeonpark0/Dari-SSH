/**
 * SEC-26: command arguments that skip a confirmation, a picker or a preview are honoured only in
 * test mode (`ExtensionMode.Test`, the E2E suite). Any other extension can call
 * `executeCommand('dari.<id>', args)`, and VS Code does not tell a command who called it — a
 * keybinding the user wrote and another extension look the same. Outside test mode such
 * arguments fall back to the interactive flow: the confirmations, pickers and previews the
 * Command Palette shows. Arguments that only preselect (a host, a tree node, a terminal) or only
 * read (`list`, `report`) work in both modes.
 *
 * No vscode import: unit tests use these directly.
 */

/** `value` in test mode, else `otherwise` */
export function testOnly<T> (testMode: boolean, value: T, otherwise: T): T {
    return testMode ? value : otherwise
}

/** Whether to ask before a change: `confirm: false` (or `interactive: false`) skips that only in test mode */
export function mustConfirm (testMode: boolean, confirm: unknown): boolean {
    return !testMode || confirm !== false
}

/**
 * Whether a scripted `action` runs as asked: always for the read-only / harmless ones, the others
 * only in test mode (outside it the caller shows the interactive flow instead).
 */
export function runsUnattended (testMode: boolean, action: unknown, harmless: readonly string[]): boolean {
    return testMode || (typeof action === 'string' && harmless.includes(action))
}

/** The arguments as given in test mode; outside it only the `harmless` keys (preselections) */
export function harmlessArgs<T extends object> (testMode: boolean, args: T, harmless: readonly (keyof T)[]): Partial<T> {
    if (testMode) {
        return args
    }
    const kept: Partial<T> = {}
    for (const key of harmless) {
        if (Object.prototype.hasOwnProperty.call(args, key)) {
            kept[key] = args[key]
        }
    }
    return kept
}
