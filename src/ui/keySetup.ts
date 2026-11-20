/**
 * "Set Up Key Login…": pick or create a key, add it to the server's authorized_keys over the
 * current (password) login, check that the key alone logs in, then switch the host to it.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { t } from '../core/l10n'
import { Logger } from '../core/log'
import { errorMessage } from '../core/util'
import { HostProfile } from '../config/profile'
import { hostPasswordKey } from '../config/secrets'
import { sh } from '../sftp/shellFs'
import { ALREADY_MARKER, generateKey, INSTALL_MARKER, installKeyScript, publicKeyLine, suggestKeyPath } from '../ssh/keySetup'
import { sshDirectory } from '../ssh/keyManager'
import { CommandContext, connectWithProgress, hostArg } from './common'
import type { Register } from './commands'

interface KeyPick extends vscode.QuickPickItem {
    privatePath?: string
    create?: boolean
}

/** ~ form for settings (portable between machines with different home paths) */
function tildify (p: string): string {
    const home = os.homedir()
    return p.toLowerCase().startsWith(home.toLowerCase()) ? '~' + p.slice(home.length).replace(/\\/g, '/') : p
}

function existingKeys (sshDir: string): KeyPick[] {
    let names: string[]
    try {
        names = fs.readdirSync(sshDir).filter(n => n.endsWith('.pub'))
    } catch {
        return []
    }
    const picks: KeyPick[] = []
    for (const name of names) {
        const privatePath = path.join(sshDir, name.slice(0, -4))
        let line: string | undefined
        try {
            line = publicKeyLine(fs.readFileSync(path.join(sshDir, name), 'utf8'))
        } catch {
            continue
        }
        if (line && fs.existsSync(privatePath)) {
            const [type, , comment] = line.split(' ')
            picks.push({ label: `$(key) ${name.slice(0, -4)}`, description: [type, comment].filter(Boolean).join(' · '), privatePath })
        }
    }
    return picks
}

async function createKey (profile: HostProfile, sshDir: string, logger: Logger): Promise<string | undefined> {
    const keyPath = suggestKeyPath(sshDir, profile.id, p => fs.existsSync(p))
    const passphrase = await vscode.window.showInputBox({
        title: t('New key {0}', tildify(keyPath)),
        prompt: t('Passphrase for the new key (optional; empty = no passphrase)'),
        password: true,
        ignoreFocusOut: true,
    })
    if (passphrase === undefined) {
        return undefined
    }
    if (passphrase) {
        const again = await vscode.window.showInputBox({
            title: t('New key {0}', tildify(keyPath)),
            prompt: t('Type the passphrase again'),
            password: true,
            ignoreFocusOut: true,
            validateInput: v => (v === passphrase ? undefined : t('The passphrases do not match')),
        })
        if (again === undefined) {
            return undefined
        }
    }
    const key = generateKey(`${os.userInfo().username}@${os.hostname()}`, passphrase || undefined)
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(keyPath, key.privateKey, { mode: 0o600, flag: 'wx' })
    fs.writeFileSync(keyPath + '.pub', key.publicKey + '\n', { mode: 0o644, flag: 'wx' })
    logger.info(`created key ${keyPath}`)
    return keyPath
}

/** `managerKey`: the key the key manager was started on (SEC-13); otherwise the user picks or creates one */
export async function setupKeyAuth (ctx: CommandContext, arg: unknown, managerKey?: string): Promise<void> {
    const profile = await hostArg(ctx, arg, t('SSH: Set up key login'), false)
    if (!profile) {
        return
    }
    const sshDir = sshDirectory(os.homedir())
    // SEC-26: as a command argument (installs any key without the picker) only in test mode
    const given = managerKey ?? (ctx.testMode && arg && typeof arg === 'object' ? (arg as { keyPath?: unknown }).keyPath : undefined)
    const pick = typeof given === 'string'
        ? { label: given, privatePath: given }
        : await vscode.window.showQuickPick<KeyPick>([
            { label: `$(add) ${t('Create a new key (ed25519)')}`, create: true, alwaysShow: true },
            ...existingKeys(sshDir),
        ], { title: t('SSH: Set up key login for {0}', profile.name), placeHolder: t('Key to use on this server') })
    if (!pick) {
        return
    }
    const keyPath = pick.create ? await createKey(profile, sshDir, ctx.logger) : pick.privatePath
    if (!keyPath) {
        return
    }
    const keyLine = publicKeyLine(fs.readFileSync(keyPath + '.pub', 'utf8'))
    if (!keyLine) {
        throw new Error(t('{0} is not a public key', keyPath + '.pub'))
    }

    // 1) add it to authorized_keys with the login that works today
    const conn = ctx.manager.acquire(profile, { shared: true })
    let installed: string
    try {
        await connectWithProgress(conn)
        const r = await conn.exec(sh(installKeyScript(keyLine)), { maxBytes: 4096 })
        const out = r.stdout.toString()
        if (!out.includes(INSTALL_MARKER) && !out.includes(ALREADY_MARKER)) {
            throw new Error(t('Could not add the key to ~/.ssh/authorized_keys on the server: {0}', r.stderr.trim() || out.trim() || String(r.code)))
        }
        installed = out.includes(ALREADY_MARKER) ? t('The key was already in ~/.ssh/authorized_keys.') : t('The key was added to ~/.ssh/authorized_keys.')
    } finally {
        conn.unref()
    }

    // 2) prove that the key alone logs in, before changing anything
    const probe = ctx.manager.acquire({ ...profile, auth: 'publicKey', privateKeys: [keyPath] }, { shared: false })
    try {
        await connectWithProgress(probe)
    } catch (e) {
        throw new Error(t('{0} Logging in with the key failed, so the host was not changed: {1}. Check PubkeyAuthentication in sshd_config and that the home folder is not writable by others (StrictModes).', installed, errorMessage(e)), { cause: e })
    } finally {
        probe.unref()
        probe.disconnect()
    }

    // 3) use it from now on
    if (profile.source !== 'settings') {
        const copy = t('Copy IdentityFile line')
        const answer = await vscode.window.showInformationMessage(
            t('SSH {0}: {1} Key login works. Add "IdentityFile {2}" to this host in ~/.ssh/config to use it.', profile.name, installed, tildify(keyPath)),
            copy,
        )
        if (answer === copy) {
            await vscode.env.clipboard.writeText(`IdentityFile ${tildify(keyPath)}`)
        }
        return
    }
    const keys = [tildify(keyPath), ...profile.privateKeys.filter(k => k !== tildify(keyPath))]
    await ctx.store.updateHost(profile.id, { privateKeys: keys, auth: profile.auth === 'publicKey' ? 'publicKey' : undefined })
    const user = profile.user
    // A password saved for an authentication profile is shared with other hosts: not offered here
    const hasPassword = user && !profile.authProfilePassword ? await ctx.secrets.get(hostPasswordKey(profile, user)) : undefined
    const forget = t('Delete saved password')
    const answer = await vscode.window.showInformationMessage(
        t('SSH {0}: {1} Key login works and the host now uses {2}.', profile.name, installed, tildify(keyPath)),
        ...(hasPassword ? [forget] : []),
    )
    if (answer === forget && user) {
        await ctx.secrets.delete(hostPasswordKey(profile, user))
    }
}

export function registerKeySetupCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [reg('setupKeyAuth', t('Set up key login'), arg => setupKeyAuth(ctx, arg))]
}
