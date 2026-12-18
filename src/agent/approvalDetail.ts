/**
 * AI-02: the body of the approval dialog for an agent's write or command (src/ui/agentPolicy.ts
 * shows it). Everything the agent sent is cleaned with displayText; a long detail is cut.
 * No `vscode` import (unit tested).
 */
import { AgentRequest } from './contract'
import { displayText } from './policy'
import { t } from '../core/l10n'

/** Longer details are cut in the dialog; "Show Full Detail" opens all of it in an editor */
export const DIALOG_DETAIL_LIMIT = 6000

export interface ApprovalDetail {
    /** The dialog's detail text */
    text: string
    /** The whole cleaned detail of the request ('' when it has none) */
    full: string
    /** `full` is longer than the dialog shows */
    cut: boolean
}

/** The approval dialog's detail: a warning when dangerous, the summary, the tool, the (cut) detail */
export function approvalDetail (request: AgentRequest, dangerous: string | undefined): ApprovalDetail {
    const summary = displayText(request.summary, true, 300)
    const full = request.detail ? displayText(request.detail, false) : ''
    const cut = full.length > DIALOG_DETAIL_LIMIT

    const lines: string[] = []
    if (dangerous) {
        lines.push(t('Warning: this looks dangerous ({0}). Read it carefully before you allow it.', dangerous), '')
    }
    lines.push(summary, t('Tool: {0}', displayText(request.tool, true, 60)))
    if (request.access === 'read') {
        lines.push('', t('What it reads goes to the agent and to the AI service it uses.'))
    }
    if (full) {
        lines.push('', cut ? full.slice(0, DIALOG_DETAIL_LIMIT) : full)
        if (cut) {
            lines.push(t('… {0} more characters. "Show Full Detail" opens all of it.', full.length - DIALOG_DETAIL_LIMIT))
        }
    }
    return { text: lines.join('\n'), full, cut }
}
