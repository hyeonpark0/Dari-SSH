/**
 * What an SSH terminal does when its session ends (TERM-10, CONN-33).
 * Kept free of `vscode` so the policy is unit tested.
 */
import { SessionEndMode } from '../config/profile'

/** Waits before automatic reconnect attempts (then gives up and shows the prompt). */
export const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 20000]

export type EndAction =
    | { kind: 'close' }
    | { kind: 'prompt' }
    | { kind: 'reconnect', delayMs: number, attempt: number, max: number }

export interface EndContext {
    /** The user typed exit / logout / Ctrl+D */
    userEnded: boolean
    /** The user cancelled (Ctrl+C while connecting) */
    cancelled: boolean
    /** A shell was open before this end/failure (false = the very first connect failed) */
    wasOpen: boolean
    /** Automatic reconnect attempts already made since the shell was last open */
    attempts: number
}

export function sessionEndAction (mode: SessionEndMode, ctx: EndContext): EndAction {
    if (ctx.userEnded) {
        return mode === 'keep' ? { kind: 'prompt' } : { kind: 'close' }
    }
    if (ctx.cancelled || !ctx.wasOpen) {
        // Keep the tab so the user can read why the first connection failed
        return { kind: 'prompt' }
    }
    if (mode === 'close') {
        return { kind: 'close' }
    }
    if (mode === 'reconnect' && ctx.attempts < RECONNECT_DELAYS_MS.length) {
        return { kind: 'reconnect', delayMs: RECONNECT_DELAYS_MS[ctx.attempts], attempt: ctx.attempts + 1, max: RECONNECT_DELAYS_MS.length }
    }
    return { kind: 'prompt' }
}
