/**
 * When a server program prints a local web address in an SSH terminal, offer to forward that port
 * to this PC (and open it). Setting `dari.terminal.detectPorts`: ask (default) / off.
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { CONFIG_SECTION } from '../config/profileStore'
import { findFreePort } from '../forward/forwarder'
import { DetectedPort } from '../terminal/portDetect'
import { SshPseudoterminal } from '../terminal/sshPty'

const declined = new WeakSet<SshPseudoterminal>()

function localUrl (port: DetectedPort, localPort: number): string {
    return `${port.https ? 'https' : 'http'}://127.0.0.1:${localPort}${port.path}`
}

export async function offerPortForward (pty: SshPseudoterminal, port: DetectedPort): Promise<void> {
    if (vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('terminal.detectPorts', 'ask') === 'off' || declined.has(pty)) {
        return
    }
    const conn = pty.connection
    if (!conn || conn.state !== 'connected') {
        return
    }
    const existing = conn.forwards.list().find(f => f.spec.type === 'local' && f.spec.targetPort === port.port && f.state === 'active')
    const open = t('Forward and open')
    const forward = t('Forward only')
    const openExisting = t('Open in browser')
    const notHere = t('Not in this terminal')
    const pick = existing
        ? await vscode.window.showInformationMessage(
            t('SSH {0}: port {1} on the server is already forwarded to {2}.', pty.profile.name, port.port, `127.0.0.1:${existing.actualPort ?? existing.spec.bindPort}`),
            openExisting)
        : await vscode.window.showInformationMessage(
            t('SSH {0}: a program on the server listens on port {1}. Forward it to this PC?', pty.profile.name, port.port),
            open, forward, notHere)
    if (pick === notHere) {
        declined.add(pty)
        return
    }
    if (pick === openExisting && existing) {
        await vscode.env.openExternal(vscode.Uri.parse(localUrl(port, existing.actualPort ?? existing.spec.bindPort)))
        return
    }
    if (pick !== open && pick !== forward) {
        pty.ports.forget(port.port)
        return
    }
    try {
        // Same port number on this PC when it is free, else the next free one
        const local = await findFreePort('127.0.0.1', port.port) ?? 0
        const started = await conn.forwards.start({ type: 'local', bindHost: '127.0.0.1', bindPort: local, targetHost: 'localhost', targetPort: port.port, description: t('detected in the terminal') })
        const actual = started.actualPort ?? local
        if (pick === open) {
            await vscode.env.openExternal(vscode.Uri.parse(localUrl(port, actual)))
        } else {
            void vscode.window.showInformationMessage(t('SSH {0}: server port {1} is now 127.0.0.1:{2} on this PC.', pty.profile.name, port.port, actual))
        }
    } catch (e) {
        void vscode.window.showErrorMessage(t('SSH {0}: could not forward port {1}: {2}', pty.profile.name, port.port, errorMessage(e)))
    }
}
