/**
 * Localization (DOC-02). Messages are written in English in the code and translated through
 * VS Code's l10n bundles (l10n/bundle.l10n.<lang>.json, keyed by the English text).
 *
 * This module has no `vscode` import so the core can run in plain Node (unit tests): until
 * `setTranslator` is called (on activation) messages are only formatted, i.e. stay English.
 *
 * Rules (checked by test/unit/l10n.test.ts):
 * - the first argument is a single-quoted string literal, so the bundle can be checked
 * - values go in as {0}, {1}, … — never build the message with + or a template literal
 * - never call t() at module load time; translations are only available after activation
 */

type Arg = string | number | boolean
type Translator = (message: string, ...args: Arg[]) => string

let translator: Translator | undefined

export function setTranslator (fn: Translator | undefined): void {
    translator = fn
}

/** Replaces {0}, {1}, … with the arguments (unknown indexes are left as they are). */
export function formatMessage (message: string, args: readonly Arg[]): string {
    return message.replace(/\{(\d+)\}/g, (whole, i: string) => (Number(i) < args.length ? String(args[Number(i)]) : whole))
}

export function t (message: string, ...args: Arg[]): string {
    return translator ? translator(message, ...args) : formatMessage(message, args)
}
