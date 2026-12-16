/**
 * DARI-04: `vscode://kopensource.dari-ssh/connect?server=<url>&asset=<id or name>&account=<id or name>`
 * (GMTerminal's portal "Open in VS Code" button, M3-21).
 *
 * Any web page can open such a link, so:
 * - it never carries a secret: a link with a token or password parameter is refused, and Dari
 *   mints the one-time connection token itself with the API token in the keychain
 * - a server that is not registered is shown with its address and only registered when the user
 *   says so (and types the API token)
 * - nothing connects before the user confirms the target, every time
 */
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { errorMessage } from '../core/util'
import { GmtApiError, GmtAsset } from '../gmt/api'
import { findAccount, findAsset, parseConnectQuery } from '../gmt/model'
import { GmtConnectMode, GmtController } from './gmtView'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What handling a link did (returned for the E2E suite) */
export type GmtUriOutcome = 'opened' | 'cancelled' | 'refused' | 'failed'

/** Handles one `connect` link. */
export async function handleGmtUri (g: GmtController, uri: vscode.Uri): Promise<GmtUriOutcome> {
    if (uri.path.replace(/\/+$/, '') !== '/connect') {
        void vscode.window.showErrorMessage(t('Dari SSH cannot open this link: {0}', uri.path))
        return 'refused'
    }
    const req = parseConnectQuery(uri.query)
    if ('error' in req) {
        void vscode.window.showErrorMessage(t('Dari SSH: {0}', req.error))
        return 'refused'
    }
    let server = g.servers.byUrl(req.server)
    if (!server) {
        const register = t('Register this server…')
        const pick = await g.ask(
            t('A link asks to connect through the GMTerminal server {0}, which is not registered.', req.server),
            t('Register it only if you know this address and opened the link yourself. You will be asked for your API token for it; the link cannot provide one.'),
            register,
        )
        if (pick !== register) {
            return 'cancelled'
        }
        server = await g.addServer({ url: req.server })
        if (!server) {
            return 'cancelled'
        }
    }
    let asset: GmtAsset
    try {
        if (UUID.test(req.asset)) {
            asset = await (await g.client(server)).asset(req.asset)
        } else {
            const found = findAsset(await g.assetsOf(server), req.asset)
            if ('error' in found) {
                void vscode.window.showErrorMessage(t('GMTerminal {0}: {1}', server.label, found.error))
                return 'failed'
            }
            asset = found
        }
    } catch (e) {
        const msg = e instanceof GmtApiError && e.kind === 'notFound' ? t('No asset {0} that you may open.', req.asset) : errorMessage(e)
        void vscode.window.showErrorMessage(t('GMTerminal {0}: {1}', server.label, msg))
        return 'failed'
    }
    let account = findAccount(asset, req.account)
    if (!account && req.account) {
        void vscode.window.showErrorMessage(t('GMTerminal {0}: {1} has no account {2} that you may use.', server.label, asset.name, req.account))
        return 'failed'
    }
    account ??= await g.pickAccount(asset)
    if (!account) {
        return 'cancelled'
    }
    // Always ask: the link may come from any page
    const terminal = t('Open terminal')
    const folder = t('Open remote folder')
    const buttons = [terminal]
    if (asset.actions.length === 0 || asset.actions.some(a => a === 'upload' || a === 'download')) {
        buttons.push(folder)
    }
    const pick = await g.ask(
        t('Connect to {0}@{1} through GMTerminal {2}?', account.name, asset.name, server.label),
        t('A link opened this request ({0}). Continue only if you opened it yourself.', server.url),
        ...buttons,
    )
    const mode: GmtConnectMode | undefined = pick === terminal ? 'terminal' : pick === folder ? 'files' : undefined
    if (!mode) {
        return 'cancelled'
    }
    try {
        await g.open(server, asset, account, mode)
        return 'opened'
    } catch (e) {
        void vscode.window.showErrorMessage(t('GMTerminal {0}: {1}', server.label, errorMessage(e)))
        return 'failed'
    }
}

export function registerGmtUriHandler (g: GmtController): vscode.Disposable {
    return vscode.window.registerUriHandler({
        handleUri: uri => {
            void handleGmtUri(g, uri)
        },
    })
}
