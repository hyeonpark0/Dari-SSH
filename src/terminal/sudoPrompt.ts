/**
 * TERM-25: notices sudo's password prompt in the terminal output so the extension can offer the
 * saved SSH password. Nothing is ever typed automatically — the user confirms each time, and the
 * offer is withdrawn as soon as anything else happens in the terminal.
 * No `vscode` import (unit tested).
 */
import { stripAnsi } from '../core/log'

export interface SudoPrompt {
    /** User sudo asks the password of, when the prompt names one ("[sudo] password for alice:") */
    user?: string
}

/**
 * sudo's default prompt is "[sudo] password for %p: " (Debian, Ubuntu, RHEL, Fedora, Arch, Alpine).
 * Translated prompts keep the "[sudo]" tag but reword the rest, so only the tag and the trailing
 * colon are required.
 */
const PROMPT = /\[sudo\][^\r\n]*[:：]\s*$/
const FOR_USER = /\[sudo\] password for ([^\s:]+)\s*:/

export class SudoPromptDetector {
    private tail = ''

    /** Feed terminal output; returns the prompt when the output now ends with sudo's prompt. */
    feed (output: string): SudoPrompt | undefined {
        this.tail = (this.tail + stripAnsi(output)).slice(-512)
        const lastLine = this.tail.split(/\r?\n/).pop() ?? ''
        if (!PROMPT.test(lastLine)) {
            return undefined
        }
        const m = FOR_USER.exec(lastLine)
        return { user: m?.[1] }
    }

    reset (): void {
        this.tail = ''
    }
}

/** Offer the saved password only when sudo asks for the user we logged in as. */
export function promptMatchesUser (prompt: SudoPrompt, loginUser: string | undefined): boolean {
    return !!loginUser && (prompt.user === undefined || prompt.user === loginUser)
}
