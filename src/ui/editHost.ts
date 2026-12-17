/**
 * Host editing without opening settings.json (UI-16, UI-19, UI-20, DATA-24): the tabbed host editor
 * (hostEditor.ts) and copying ~/.ssh/config hosts into my hosts so they can be edited.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { HostProfile } from '../config/profile'
import { forwardToSetting } from '../forward/spec'
import { CommandContext, pickHost, resolveHost } from './common'
import type { Register } from './commands'
import { openHostEditor } from './hostEditor'

async function pickEditable (ctx: CommandContext, arg: unknown): Promise<HostProfile | undefined> {
    const picked = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Edit host'), { allowQuick: false, filter: h => h.source === 'settings' })
    if (picked && picked.source !== 'settings') {
        throw new Error(t('~/.ssh/config hosts cannot be edited. Use "Copy to my hosts" first, then edit the copy'))
    }
    return picked
}

/** UI-20: the tabbed editor (Webview) */
async function editHost (ctx: CommandContext, arg: unknown): Promise<void> {
    const picked = await pickEditable(ctx, arg)
    if (picked) {
        openHostEditor(ctx, ctx.extensionUri, picked)
    }
}

/** DATA-24: copy a ~/.ssh/config host into my hosts so it can be edited. */
async function copyToMyHosts (ctx: CommandContext, arg: unknown): Promise<void> {
    const p = resolveHost(ctx, arg) ?? await pickHost(ctx, t('SSH: Copy to my hosts'), { allowQuick: false, filter: h => h.source === 'sshConfig' })
    if (!p) {
        return
    }
    const fields: Record<string, unknown> = { name: p.name, host: p.host }
    if (p.port !== 22) {
        fields.port = p.port
    }
    if (p.user) {
        fields.user = p.user
    }
    if (p.privateKeys.length) {
        fields.privateKeys = p.privateKeys
    }
    if (p.jumpHosts.length) {
        fields.jumpHost = p.jumpHosts.join(',')
    }
    if (p.proxyCommand) {
        fields.proxyCommand = p.proxyCommand
    }
    if (p.forwards.length) {
        fields.forwards = p.forwards.map(forwardToSetting)
    }
    if (p.algorithms) {
        fields.algorithms = p.algorithms
    }
    if (p.x11) {
        fields.x11 = true
    }
    if (p.agentForward) {
        fields.agentForward = true
    }
    const id = await ctx.store.addHost(fields)
    void vscode.window.showInformationMessage(t('SSH: Copied \'{0}\' to my hosts.', p.name))
    const added = ctx.store.get(id)
    if (added) {
        openHostEditor(ctx, ctx.extensionUri, added)
    }
}

export function registerEditHostCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('editHost', t('Edit host'), arg => editHost(ctx, arg)),
        reg('copyToMyHosts', t('Copy to my hosts'), arg => copyToMyHosts(ctx, arg)),
    ]
}
