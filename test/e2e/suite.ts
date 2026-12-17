/**
 * Runs inside the VS Code extension host. Plain async checks (no test framework):
 * activation, commands, sftp:// through the real FileSystemProvider + editor save, SSH terminal.
 */
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import * as tls from 'tls'
import * as vscode from 'vscode'
import { makeCert } from '../integration/testCert'
import * as crypto from 'crypto'
import { ParsedKey, utils } from 'ssh2'
import { keyPair, startTestServer, TestServer } from '../integration/testServer'
import { SUDO_PASSWORD } from '../integration/sudoFake'
import { makeSmallFiles, snapshot } from '../integration/sftpFolderCopy'
import { startFtpServer } from '../integration/ftpServer'
import type { FtpDialog } from '../../src/ftp/ftpConnections'
import { sshConfigHostId } from '../../src/config/sshConfigImport'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAgentServer } from '../../src/agent/mcpServer'
import type { AgentPolicy, AgentRequest } from '../../src/agent/contract'
import type { AgentPolicyTestHooks } from '../../src/ui/agentPolicy'
import { ACCOUNT_ID, ASSET_ID, GMT_USER, startFakeGmt } from '../integration/gmtFake'

interface DariApi {
    openTerminal(hostId: string): vscode.Terminal | undefined
    hostTreeItem(hostId: string): vscode.TreeItem | undefined
    // The hooks below are only there in extension tests (SEC-14, SEC-15)
    hostTreeGroups?(): { path: string, item: vscode.TreeItem }[]
    trackedFolders?(root: vscode.Uri): string[]
    terminalOutput?(terminal: vscode.Terminal, listener: (data: string) => void): vscode.Disposable | undefined
    /** Only in extension tests (it can read a saved password) */
    hostEditorMessage?(hostId: string, message: { type: string, [key: string]: unknown }, options?: { confirm?: boolean }): Promise<unknown[]>
    /** UI-41: a message to the connection details view as its page would send it (only in extension tests) */
    hostDetailsMessage?(message: unknown): Promise<{ hostId: string | undefined, viewId: string | undefined, replies: unknown[] }>
    /** SEC-29: answers the FTPS certificate dialogs (index of the button) instead of showing them */
    ftpCertificateDialogs?(hook: ((dialog: FtpDialog) => number | undefined) | undefined): void
    ftpSavedCertificates?(value?: Record<string, string>): Promise<Record<string, string>>
    /** AI-02: the agent policy, and answers for its dialogs (only in extension tests) */
    agentPolicy?(): { policy: AgentPolicy, hooks?: AgentPolicyTestHooks }
    /** TERM-32: a `text/uri-list` dropped on a host of the host list (only in extension tests) */
    hostDrop?(hostId: string, uriList: string): Promise<void>
    /** SFTP-37: reads are quiet for `ms`, as right after the window opened (only in extension tests) */
    fsQuietFor?(ms: number): void
    /** DARI-01: the GMTerminal tree, depth first (only in extension tests) */
    gmtTree?(): Promise<{ depth: number, label: string, description?: string, contextValue?: string }[]>
    /** DARI-04: answers the GMTerminal dialogs (only in extension tests) */
    gmtDialogs?(hook: ((dialog: { message: string, detail?: string, buttons: string[] }) => string | undefined) | undefined): void
    /** DARI-04: handles a vscode://kopensource.dari-ssh link (only in extension tests) */
    gmtHandleUri?(uri: string): Promise<string>
}

const HOST_ID = 'e2e-host'
const JUMP_TARGET_ID = 'e2e-behind-bastion'

async function waitFor (what: string, check: () => boolean, timeoutMs = 10000): Promise<void> {
    const start = Date.now()
    let last: unknown
    // A check that throws (a file not there yet) counts as "not yet"; its error explains a timeout
    const ok = (): boolean => {
        try {
            return check()
        } catch (e) {
            last = e
            return false
        }
    }
    while (!ok()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error(`timed out waiting for ${what}${last ? ` (last error: ${last instanceof Error ? last.message : String(last)})` : ''}`)
        }
        await new Promise(r => setTimeout(r, 50))
    }
}

async function step (name: string, fn: () => Promise<void>): Promise<void> {
    try {
        await fn()
        console.log(`  ✔ ${name}`)
    } catch (e) {
        console.log(`  ✖ ${name}\n${e instanceof Error ? e.stack ?? e.message : String(e)}`)
        throw e
    }
}

export async function run (): Promise<void> {
    let server: TestServer | undefined
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-e2e-'))
    try {
        server = await startTestServer()
        const srv = server
        const keyFile = path.join(tmp, 'id_e2e')
        fs.writeFileSync(keyFile, srv.clientKey.private)
        const local = (p: string) => path.join(srv.root, ...p.split('/').filter(Boolean))

        const config = vscode.workspace.getConfiguration('dari')
        await config.update('verifyHostKeys', false, vscode.ConfigurationTarget.Global)
        await config.update('sftp.watchInterval', 1, vscode.ConfigurationTarget.Global)
        await config.update('importSshConfig', false, vscode.ConfigurationTarget.Global)
        // The host list's own status samples would be counted by the status bar step: on only in its own step
        await config.update('hostList.showStatus', false, vscode.ConfigurationTarget.Global)
        await config.update('hosts', [{
            id: HOST_ID, name: 'E2E', host: '127.0.0.1', port: srv.port, user: 'key', privateKeys: [keyFile], remotePath: '/home',
        }, {
            id: JUMP_TARGET_ID, name: 'Behind bastion', host: '127.0.0.1', port: srv.port, user: 'key', privateKeys: [keyFile], jumpHost: 'E2E',
        }], vscode.ConfigurationTarget.Global)

        console.log('Dari SSH E2E')
        if (process.env.DARI_E2E_CONFLICT) {
            // Another extension (e.g. the old "SSH Tool" build) owns sftp:// before we activate
            await step('activates even when another extension owns sftp://', async () => {
                const dummy = vscode.workspace.registerFileSystemProvider('sftp', {
                    onDidChangeFile: new vscode.EventEmitter<vscode.FileChangeEvent[]>().event,
                    watch: () => new vscode.Disposable(() => undefined),
                    stat: () => { throw vscode.FileSystemError.Unavailable() },
                    readDirectory: () => [],
                    createDirectory: () => undefined,
                    readFile: () => new Uint8Array(),
                    writeFile: () => undefined,
                    delete: () => undefined,
                    rename: () => undefined,
                })
                const api = await vscode.extensions.getExtension<DariApi>('kopensource.dari-ssh')!.activate()
                assert.equal(typeof api.openTerminal, 'function')
                const commands = await vscode.commands.getCommands(true)
                assert.ok(commands.includes('dari.connect') && commands.includes('dari.moveToGroup'))
                srv.events.length = 0
                const terminal = api.openTerminal(HOST_ID)
                await waitFor('terminal still works', () => srv.events.some(e => e.startsWith('shell:start:')))
                terminal?.dispose()
                dummy.dispose()
            })
            console.log('E2E passed (sftp:// conflict)')
            return
        }
        let api: DariApi | undefined
        await step('extension activates and returns its API', async () => {
            const ext = vscode.extensions.getExtension<DariApi>('kopensource.dari-ssh')
            assert.ok(ext, 'extension found')
            const started = Date.now()
            api = await ext.activate()
            console.log(`    (activation took ${Date.now() - started} ms)`)
            assert.equal(typeof api.openTerminal, 'function')
        })

        await step('settings of the old sshTool.* prefix are moved to dari.*', async () => {
            await waitFor('migrated value', () => vscode.workspace.getConfiguration('dari').inspect('sftp.largeFileWarningMB')?.globalValue === 77)
        })

        await step(`messages use the display language (${vscode.env.language})`, async () => {
            // vscode.l10n here resolves against this extension's bundles (the suite runs as its tests)
            const message = vscode.l10n.t('Connection cancelled')
            if (process.env.DARI_E2E_LOCALE === 'ko') {
                assert.equal(vscode.env.language, 'ko')
                assert.equal(message, '연결이 취소되었습니다')
            } else {
                assert.equal(message, 'Connection cancelled')
            }
        })

        await step('all commands are registered', async () => {
            const commands = await vscode.commands.getCommands(true)
            for (const id of ['connect', 'newTerminal', 'addHost', 'editHostJson', 'deleteHost', 'openRemoteFolder', 'openRemoteFile',
                'disconnect', 'disconnectAll', 'setPassword', 'forgetPassword', 'showLog', 'refresh', 'openSettings',
                'editHost', 'copyToMyHosts', 'addForward', 'startForwards', 'stopForward', 'openForwardInBrowser', 'download', 'upload',
                'uploadFolder', 'chmod', 'copyRemotePath', 'openTerminalHere', 'terminalReconnect', 'terminalCopyCwd', 'terminalOpenCwd',
                'searchText', 'searchFiles', 'showConnections', 'terminalSaveHost', 'importTabby', 'importInventory', 'moveToGroup', 'renameGroup', 'newGroup', 'deleteGroup', 'setupKeyAuth', 'runSnippet', 'addSnippet', 'copyDiagnostics', 'editSnippet', 'deleteSnippet', 'duplicateSnippet', 'runOnHosts', 'terminalToggleLog', 'openLogFolder', 'terminalStartLog', 'terminalStopLog', 'terminalLogStatus', 'terminalBroadcast', 'terminalBroadcastStop', 'terminalNotifyActivity', 'terminalNotifyQuiet', 'terminalNotifyStatus', 'linkFolder', 'uploadToServer', 'downloadFromServer', 'compareWithServer', 'manageLinks', 'exportSshConfig', 'zmodemSend', 'zmodemReceive', 'zmodemCancel', 'terminalToggleHighlight', 'editHighlightRules', 'replaceFtpCertificate']) {
                assert.ok(commands.includes(`dari.${id}`), `dari.${id}`)
            }
        })

        const uri = (p: string) => vscode.Uri.from({ scheme: 'sftp', authority: HOST_ID, path: p })

        await step('sftp:// connects on first access and lists a directory', async () => {
            fs.writeFileSync(local('/home/readme.txt'), 'hello')
            fs.mkdirSync(local('/home/sub'))
            const entries = await vscode.workspace.fs.readDirectory(uri('/home'))
            const map = Object.fromEntries(entries)
            assert.equal(map['readme.txt'], vscode.FileType.File)
            assert.equal(map.sub, vscode.FileType.Directory)
        })

        await step('stat / readFile / writeFile / rename / delete', async () => {
            const st = await vscode.workspace.fs.stat(uri('/home/readme.txt'))
            assert.equal(st.size, 5)
            assert.equal(Buffer.from(await vscode.workspace.fs.readFile(uri('/home/readme.txt'))).toString(), 'hello')
            await vscode.workspace.fs.writeFile(uri('/home/new.txt'), Buffer.from('새 파일'))
            assert.equal(fs.readFileSync(local('/home/new.txt'), 'utf8'), '새 파일')
            await vscode.workspace.fs.rename(uri('/home/new.txt'), uri('/home/renamed.txt'), { overwrite: false })
            assert.ok(fs.existsSync(local('/home/renamed.txt')))
            await vscode.workspace.fs.delete(uri('/home/sub'), { recursive: true })
            assert.equal(fs.existsSync(local('/home/sub')), false)
            await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri('/home/missing'))), (e: unknown) => e instanceof vscode.FileSystemError && e.code === 'FileNotFound')
        })

        await step('a folder listing always shows the server (explorer Refresh), its child stats come from it (SFTP-17)', async () => {
            fs.mkdirSync(local('/home/cached'))
            fs.writeFileSync(local('/home/cached/one.txt'), '1')
            const names = async () => (await vscode.workspace.fs.readDirectory(uri('/home/cached'))).map(([n]) => n).sort()
            assert.deepEqual(await names(), ['one.txt'])
            fs.writeFileSync(local('/home/cached/behind-our-back.txt'), 'x')
            assert.deepEqual(await names(), ['behind-our-back.txt', 'one.txt'], 'changed on the server: listed again at once')
            await vscode.workspace.fs.writeFile(uri('/home/cached/two.txt'), Buffer.from('2'))
            assert.deepEqual(await names(), ['behind-our-back.txt', 'one.txt', 'two.txt'], 'our own write')
            assert.equal((await vscode.workspace.fs.stat(uri('/home/cached/one.txt'))).size, 1)
        })

        await step('an opened remote folder notices changes in the subfolders VS Code listed, not only at the top (SFTP-18)', async () => {
            const root = uri('/home/tree')
            fs.mkdirSync(local('/home/tree/src/deep'), { recursive: true })
            fs.mkdirSync(local('/home/tree/.git/objects/ab'), { recursive: true })
            fs.writeFileSync(local('/home/tree/src/a.ts'), 'a')
            const seen: string[] = []
            const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**'))
            const note = (kind: string) => (u: vscode.Uri) => seen.push(`${kind}:${u.path}`)
            watcher.onDidCreate(note('created'))
            watcher.onDidChange(note('changed'))
            watcher.onDidDelete(note('deleted'))
            try {
                // what the explorer does when folders are expanded
                for (const d of ['/home/tree', '/home/tree/src', '/home/tree/src/deep', '/home/tree/.git', '/home/tree/.git/objects', '/home/tree/.git/objects/ab']) {
                    await vscode.workspace.fs.readDirectory(uri(d))
                }
                await waitFor('the recursive watch', () => api!.trackedFolders!(root).length > 0, 5000)
                const tracked = api!.trackedFolders!(root)
                assert.deepEqual([...tracked].sort(), ['/home/tree/.git', '/home/tree/src', '/home/tree/src/deep'], 'files.watcherExclude (.git/objects/**) keeps .git/objects out')
                await new Promise(r => setTimeout(r, 1500)) // a poll with the listings as baseline
                fs.writeFileSync(local('/home/tree/src/deep/new.txt'), 'n')
                fs.writeFileSync(local('/home/tree/src/a.ts'), 'a changed')
                await waitFor('changes two levels down', () =>
                    seen.includes('created:/home/tree/src/deep/new.txt') && seen.includes('changed:/home/tree/src/a.ts'), 15000)
                // the explorer reads a folder again after an event: the listing is new
                const deep = (await vscode.workspace.fs.readDirectory(uri('/home/tree/src/deep'))).map(([n]) => n)
                assert.deepEqual(deep, ['new.txt'])
                fs.rmSync(local('/home/tree/src/deep'), { recursive: true })
                await waitFor('a deleted subfolder', () => seen.includes('deleted:/home/tree/src/deep'), 15000)
                await waitFor('stops polling it', () => !api!.trackedFolders!(root).includes('/home/tree/src/deep'), 15000)
            } finally {
                watcher.dispose()
            }
        })

        await step('files the user cannot write are reported read-only (SFTP-14)', async () => {
            fs.writeFileSync(local('/home/locked.txt'), 'locked')
            fs.chmodSync(local('/home/locked.txt'), 0o444)
            try {
                const locked = await vscode.workspace.fs.stat(uri('/home/locked.txt'))
                assert.equal(locked.permissions, vscode.FilePermission.Readonly)
                const normal = await vscode.workspace.fs.stat(uri('/home/readme.txt'))
                assert.equal(normal.permissions, undefined)
            } finally {
                fs.chmodSync(local('/home/locked.txt'), 0o644)
            }
        })

        await step('sudo for files: a read-only file becomes editable and saves through sudo, then read-only again (SFTP-36)', async () => {
            // a folder the test user may not change (the test server refuses writes there, like root's /etc)
            fs.mkdirSync(local('/srv/root-owned'), { recursive: true })
            fs.writeFileSync(local('/srv/root-owned/site.conf'), 'listen 80;\n')
            fs.chmodSync(local('/srv/root-owned/site.conf'), 0o444)
            const file = uri('/srv/root-owned/site.conf')
            const doc = await vscode.workspace.openTextDocument(file)
            await vscode.window.showTextDocument(doc)
            // typing is what a read-only editor refuses (a WorkspaceEdit is applied anyway)
            const canType = async (): Promise<boolean> => {
                await vscode.window.showTextDocument(doc)
                const before = doc.getText()
                await vscode.commands.executeCommand('type', { text: '#' })
                const changed = doc.getText() !== before
                if (changed) {
                    await vscode.commands.executeCommand('undo')
                }
                return changed
            }
            const until = async (what: string, check: () => Promise<boolean>): Promise<void> => {
                for (let i = 0; i < 50; i++) {
                    if (await check()) {
                        return
                    }
                    await new Promise(r => setTimeout(r, 200))
                }
                throw new Error(`timed out: ${what}`)
            }
            try {
                assert.equal((await vscode.workspace.fs.stat(file)).permissions, vscode.FilePermission.Readonly)
                assert.equal(await canType(), false, 'read-only before sudo')

                // sudo wants a password (sudo -n refuses); a wrong one is refused, nothing turns on
                const wrong = await vscode.commands.executeCommand<{ ok: boolean, problem?: string }>('dari.useSudo', { profileId: HOST_ID, password: 'nope' })
                assert.deepEqual(wrong, { ok: false, problem: 'wrong-password' })
                assert.ok(srv.events.includes('sudo:refused') && srv.events.includes('sudo:wrong-password'), srv.events.filter(e => e.startsWith('sudo:')).join(' | '))
                const on = await vscode.commands.executeCommand<{ ok: boolean, mode?: string }>('dari.useSudo', { profileId: HOST_ID, password: SUDO_PASSWORD })
                assert.deepEqual(on, { ok: true, mode: 'password' })
                assert.equal((await vscode.workspace.fs.stat(file)).permissions, undefined, 'not read-only while sudo is on')
                await until('the open editor becomes editable', canType)
                await vscode.commands.executeCommand('type', { text: '# ' })
                assert.equal(doc.getText(), '# listen 80;\n')

                // saving: SFTP as the test user is refused, then the same write goes through sudo
                srv.events.length = 0
                assert.ok(await doc.save(), 'saved')
                assert.equal(fs.readFileSync(local('/srv/root-owned/site.conf'), 'utf8'), '# listen 80;\n')
                assert.equal(fs.statSync(local('/srv/root-owned/site.conf')).mode & 0o222, 0, 'still read-only for the test user (mode kept)')
                assert.ok(srv.events.includes('sudo:write:/srv/root-owned/site.conf'), srv.events.join(' | '))
                assert.ok(!srv.events.some(e => e.includes(SUDO_PASSWORD)), 'the password is never on a command line')
                // SEC-28: root never saves through a symbolic link; the error names the link's target
                let linked = false
                try {
                    fs.symlinkSync('site.conf', local('/srv/root-owned/link.conf'))
                    linked = true
                } catch {
                    // no symlinks on this PC (Windows without developer mode)
                }
                if (linked) {
                    srv.events.length = 0
                    await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(uri('/srv/root-owned/link.conf'), Buffer.from('evil'))),
                        (e: vscode.FileSystemError) => e.code === 'NoPermissions' && e.message.includes('open /srv/root-owned/site.conf instead'))
                    assert.ok(srv.events.includes('sudo:symlink:/srv/root-owned/link.conf'), srv.events.join(' | '))
                    assert.equal(fs.readFileSync(local('/srv/root-owned/site.conf'), 'utf8'), '# listen 80;\n')
                }
                // files the user can read and write still go through SFTP
                srv.events.length = 0
                await vscode.workspace.fs.writeFile(uri('/home/plain-under-sudo.txt'), Buffer.from('plain'))
                assert.ok(!srv.events.some(e => e.startsWith('sudo:')), srv.events.join(' | '))

                await vscode.commands.executeCommand('dari.stopSudo', { profileId: HOST_ID })
                assert.equal((await vscode.workspace.fs.stat(file)).permissions, vscode.FilePermission.Readonly, 'read-only again after stop')
                await until('the open editor is read-only again', async () => !(await canType()))
                assert.equal(doc.isDirty, false)
                await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(file, Buffer.from('x'))), (e: vscode.FileSystemError) => e.code === 'NoPermissions')
            } finally {
                await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
                fs.chmodSync(local('/srv/root-owned/site.conf'), 0o644)
                fs.rmSync(local('/srv/root-owned/link.conf'), { force: true })
            }
        })

        await step('a remote image opens in VS Code\'s image preview (SFTP-21)', async () => {
            // 1×1 PNG
            fs.writeFileSync(local('/home/pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64'))
            await vscode.commands.executeCommand('vscode.open', uri('/home/pixel.png'))
            const tab = () => vscode.window.tabGroups.activeTabGroup.activeTab
            await waitFor('image preview tab', () => tab()?.input instanceof vscode.TabInputCustom)
            assert.equal((tab()!.input as vscode.TabInputCustom).viewType, 'imagePreview.previewEditor')
            await vscode.window.tabGroups.close(tab()!)
        })

        await step('a remote file opens in the editor and saving writes it back', async () => {
            const doc = await vscode.workspace.openTextDocument(uri('/home/readme.txt'))
            const editor = await vscode.window.showTextDocument(doc)
            await editor.edit(b => b.insert(new vscode.Position(0, 5), ' from VS Code'))
            assert.ok(await doc.save(), 'saved')
            assert.equal(fs.readFileSync(local('/home/readme.txt'), 'utf8'), 'hello from VS Code')
            const leftovers = fs.readdirSync(local('/home')).filter(f => f.includes('dari-'))
            assert.deepEqual(leftovers, [])
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
        })

        await step('SSH terminal opens a shell (term, size), cds to remotePath and sends input', async () => {
            srv.events.length = 0
            const terminal = api!.openTerminal(HOST_ID)
            assert.ok(terminal)
            await waitFor('shell start', () => srv.events.some(e => e.startsWith('shell:start:xterm-256color:')))
            await waitFor('initial cd', () => srv.events.some(e => e.includes(` cd -- '/home'`)))
            terminal.sendText('echo 안녕')
            await waitFor('typed input', () => srv.events.join('').includes('echo 안녕'))
            terminal.dispose()
        })

        await step('a file changed on the server is reloaded in the open editor (watch polling)', async () => {
            fs.writeFileSync(local('/home/watched.txt'), 'v1')
            const doc = await vscode.workspace.openTextDocument(uri('/home/watched.txt'))
            await vscode.window.showTextDocument(doc)
            assert.equal(doc.getText(), 'v1')
            await new Promise(r => setTimeout(r, 1500)) // let the first poll record the baseline
            fs.writeFileSync(local('/home/watched.txt'), 'version 2 from the server')
            await waitFor('editor reload', () => doc.getText() === 'version 2 from the server', 15000)
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
        })

        await step('saving over a file changed on the server is refused (no silent overwrite, SFTP-19)', async () => {
            fs.writeFileSync(local('/home/conflict.txt'), 'original')
            const doc = await vscode.workspace.openTextDocument(uri('/home/conflict.txt'))
            const editor = await vscode.window.showTextDocument(doc)
            await editor.edit(b => b.insert(new vscode.Position(0, 0), 'my edit: '))
            await new Promise(r => setTimeout(r, 1200)) // mtime has 1 s resolution on SFTP
            fs.writeFileSync(local('/home/conflict.txt'), 'changed on the server meanwhile')
            await new Promise(r => setTimeout(r, 1500)) // let the watcher notice
            const saved = await doc.save()
            assert.equal(saved, false, 'save must not succeed')
            assert.equal(fs.readFileSync(local('/home/conflict.txt'), 'utf8'), 'changed on the server meanwhile', 'server copy kept')
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor')
        })

        await step('copyRemotePath and openTerminalHere work on sftp:// resources', async () => {
            await vscode.commands.executeCommand('dari.copyRemotePath', uri('/home/readme.txt'))
            assert.equal(await vscode.env.clipboard.readText(), '/home/readme.txt')
            fs.mkdirSync(local('/home/proj'), { recursive: true })
            srv.events.length = 0
            await vscode.commands.executeCommand('dari.openTerminalHere', uri('/home/proj'))
            await waitFor('cd into the folder', () => srv.events.some(e => e.includes(` cd -- '/home/proj'`)))
            const active = vscode.window.activeTerminal
            assert.ok(active)

            srv.events.length = 0
            await vscode.commands.executeCommand('dari.terminalReconnect')
            await waitFor('new shell after reconnect', () => srv.events.some(e => e.startsWith('shell:start:')))
            active.dispose()
        })

        await step('a host with jumpHost (by name) connects through the bastion', async () => {
            srv.events.length = 0
            const terminal = api!.openTerminal(JUMP_TARGET_ID)
            assert.ok(terminal)
            await waitFor('tunnel through bastion', () => srv.events.includes(`tcpip:127.0.0.1:${srv.port}`))
            await waitFor('shell behind bastion', () => srv.events.some(e => e.startsWith('shell:start:')))
            terminal.dispose()
        })

        await step('right after the window opens, reopened remote files never ask for a password: a key still opens them, a password host gets a Connect notice (SFTP-37)', async () => {
            const config = vscode.workspace.getConfiguration('dari')
            const saved = config.inspect('hosts')?.globalValue
            const hosts = config.get<object[]>('hosts') ?? []
            await config.update('hosts', [...hosts, { id: 'e2e-quiet', name: 'Quiet host', host: '127.0.0.1', port: srv.port, user: 'pw', auth: 'password' }], vscode.ConfigurationTarget.Global)
            await waitFor('the quiet host is listed', () => !!api!.hostTreeItem('e2e-quiet'))
            api!.fsQuietFor!(30000)
            try {
                // A password that is not saved: no prompt waited for, no password sent
                srv.events.length = 0
                const started = Date.now()
                await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.parse('sftp://e2e-quiet/home'))), /not connected yet/)
                assert.ok(Date.now() - started < 8000, 'nothing waited for an answer')
                assert.ok(!srv.events.some(e => e.startsWith('auth:pw:password')), srv.events.join(' '))

                // A host that logs in with a key opens as before, without a question
                await vscode.commands.executeCommand('dari.disconnect', { profileId: HOST_ID })
                const st = await vscode.workspace.fs.stat(vscode.Uri.parse(`sftp://${HOST_ID}/home`))
                assert.equal(st.type, vscode.FileType.Directory)
            } finally {
                api!.fsQuietFor!(0)
                await config.update('hosts', saved, vscode.ConfigurationTarget.Global)
            }
        })

        await step('a snippet runs in the active SSH terminal, and the Snippets view exists', async () => {
            await vscode.workspace.getConfiguration('dari').update('snippets', [{ name: 'hello', command: 'echo snippet-ok' }], vscode.ConfigurationTarget.Global)
            await vscode.commands.executeCommand('dari.snippetView.focus')
            srv.events.length = 0
            const terminal = api!.openTerminal(HOST_ID)!
            await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
            // The server knows the terminal's real size (also when VS Code sized it while the shell opened),
            // or long lines wrap at the wrong width and pasted commands are drawn over each other
            const serverSize = (): string | undefined => {
                const start = srv.events.map(e => e.startsWith('shell:start:')).lastIndexOf(true)
                const resized = srv.events.slice(start).filter(e => e.startsWith('window:')).pop()
                return resized ? resized.slice('window:'.length) : srv.events[start]?.split(':').pop()
            }
            // Terminal.dimensions is newer than the @types/vscode this extension targets (1.90)
            const dims = () => (terminal as { dimensions?: { columns: number, rows: number } }).dimensions
            await waitFor('the terminal size', () => !!dims())
            await waitFor('the server has the terminal size', () => serverSize() === `${dims()!.columns}x${dims()!.rows}`)
            await vscode.commands.executeCommand('dari.runSnippet', { name: 'hello' })
            await waitFor('snippet typed', () => srv.events.join('').includes('echo snippet-ok'))
            terminal.dispose()
            await vscode.workspace.getConfiguration('dari').update('snippets', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('paced send: a text file goes line by line with \\r, prompt wait and its timeout, Stop and closing the terminal end it (TERM-29)', async () => {
            type Sent = { status: string, sent: number, total: number }
            const commands = await vscode.commands.getCommands(true)
            for (const id of ['terminalSendFile', 'terminalPasteSlowly', 'terminalSendStop']) {
                assert.ok(commands.includes(`dari.${id}`), `dari.${id}`)
            }
            const config = vscode.workspace.getConfiguration('dari')
            const set = (key: string, value: unknown) => config.update(`terminal.send.${key}`, value, vscode.ConfigurationTarget.Global)
            await set('lineDelayMs', 100)
            const open = async (): Promise<vscode.Terminal> => {
                const term = api!.openTerminal(HOST_ID)!
                let screen = ''
                const sub = api!.terminalOutput!(term, d => { screen += d })!
                await waitFor('shell open', () => screen.includes('TERM='))
                sub.dispose()
                await new Promise(r => setTimeout(r, 200))
                return term
            }
            // What the shell received since `from` (one event per write that reached the server)
            const typed = (from: number): string[] => srv.events.slice(from).filter(e => e.startsWith('shell:data:')).map(e => e.slice('shell:data:'.length))

            srv.events.length = 0
            const ssh = await open()
            const file = path.join(tmp, 'paced.txt')
            fs.writeFileSync(file, '\uFEFFecho paced-1\nsecond line\r\n\nlast\n')
            let mark = srv.events.length
            const started = Date.now()
            const sent = await vscode.commands.executeCommand<Sent>('dari.terminalSendFile', { path: file, terminal: ssh })
            assert.deepEqual(sent, { status: 'done', sent: 4, total: 4 })
            assert.ok(Date.now() - started >= 300, 'three pauses of 100 ms')
            await waitFor('lines on the server', () => typed(mark).join('') === 'echo paced-1\rsecond line\r\rlast\r')
            assert.deepEqual(typed(mark), ['echo paced-1\r', 'second line\r', '\r', 'last\r'], 'one line per write, in order')

            // Wait for the prompt (the fake shell answers every line with "echo:<line>")
            await set('lineDelayMs', 0)
            await set('waitForPrompt', 'echo:[^\\n]*\\r$')
            mark = srv.events.length
            const prompted = await vscode.commands.executeCommand<Sent>('dari.terminalPasteSlowly', { text: 'one\ntwo\nthree\n', terminal: ssh })
            assert.deepEqual(prompted, { status: 'done', sent: 3, total: 3 })
            assert.deepEqual(typed(mark), ['one\r', 'two\r', 'three\r'])
            // A prompt that never comes stops after the first line
            await set('waitForPrompt', 'never-shown# $')
            await set('promptTimeoutMs', 300)
            mark = srv.events.length
            const timedOut = await vscode.commands.executeCommand<Sent>('dari.terminalPasteSlowly', { text: 'a\nb\n', terminal: ssh })
            assert.deepEqual(timedOut, { status: 'timeout', sent: 1, total: 2 })
            await new Promise(r => setTimeout(r, 200))
            assert.deepEqual(typed(mark), ['a\r'])
            await set('waitForPrompt', undefined)
            await set('promptTimeoutMs', undefined)

            // Stop: cancel part way, nothing more arrives afterwards
            await set('lineDelayMs', 100)
            const many = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n') + '\n'
            mark = srv.events.length
            const stopping = vscode.commands.executeCommand<Sent>('dari.terminalPasteSlowly', { text: many, terminal: ssh })
            await waitFor('three lines', () => typed(mark).length >= 3)
            assert.equal(await vscode.commands.executeCommand<number>('dari.terminalSendStop'), 1)
            const stopped = await stopping
            assert.equal(stopped.status, 'cancelled')
            assert.ok(stopped.sent >= 3 && stopped.sent < 20, JSON.stringify(stopped))
            await new Promise(r => setTimeout(r, 300))
            assert.equal(typed(mark).length, stopped.sent, 'nothing sent after Stop')
            assert.equal(await vscode.commands.executeCommand<number>('dari.terminalSendStop'), 0, 'nothing left to stop')

            // Closing the terminal stops it too
            mark = srv.events.length
            const closing = vscode.commands.executeCommand<Sent>('dari.terminalPasteSlowly', { text: many, terminal: ssh })
            await waitFor('two lines', () => typed(mark).length >= 2)
            ssh.dispose()
            const closed = await closing
            assert.equal(closed.status, 'closed')
            assert.ok(closed.sent < 20, JSON.stringify(closed))

            await set('lineDelayMs', undefined)
            await vscode.commands.executeCommand('notifications.clearAll')
        })

        await step('broadcast input: typing in one SSH terminal reaches both, snippets stay local unless asked, stop and close end it', async () => {
            await vscode.workspace.getConfiguration('dari').update('snippets', [{ name: 'bc', command: 'echo bcast-snippet' }], vscode.ConfigurationTarget.Global)
            srv.events.length = 0
            const count = (text: string) => srv.events.filter(e => e.startsWith('shell:data:') && e.includes(text)).length
            const settle = () => new Promise(r => setTimeout(r, 500))
            const one = api!.openTerminal(HOST_ID)!
            const two = api!.openTerminal(HOST_ID)!
            await waitFor('two shells', () => srv.events.filter(e => e.startsWith('shell:start:')).length === 2)
            await waitFor('initial cds', () => count(` cd -- '/home'`) === 2)
            const started = await vscode.commands.executeCommand<string[]>('dari.terminalBroadcast', { terminals: 'all', action: 'start', confirm: false })
            assert.deepEqual(started, ['E2E', 'E2E'])
            await waitFor('marked tab names', () => one.name.startsWith('⇉ ') && two.name.startsWith('⇉ '))

            one.sendText('echo bcast-1')
            await waitFor('typed into both shells', () => count('echo bcast-1') === 2)
            two.sendText('\x03', false)
            await waitFor('Ctrl+C into both shells', () => srv.events.filter(e => e === 'shell:data:\x03').length === 2)

            // The extension's own input (a snippet) goes only where it was run, unless the user chooses all
            two.show()
            await vscode.commands.executeCommand('dari.runSnippet', { name: 'bc', broadcast: false })
            await waitFor('snippet typed', () => count('echo bcast-snippet') === 1)
            await settle()
            assert.equal(count('echo bcast-snippet'), 1, 'snippet not mirrored')
            await vscode.commands.executeCommand('dari.runSnippet', { name: 'bc', broadcast: true })
            await waitFor('snippet in all broadcasting terminals', () => count('echo bcast-snippet') === 3)
            await settle()
            assert.equal(count('echo bcast-snippet'), 3, 'typed once per terminal, not mirrored again')

            assert.deepEqual(await vscode.commands.executeCommand<string[]>('dari.terminalBroadcastStop'), ['E2E', 'E2E'])
            await waitFor('tab names restored', () => one.name === 'E2E' && two.name === 'E2E')
            one.sendText('echo bcast-2')
            await waitFor('typed after stop', () => count('echo bcast-2') === 1)
            await settle()
            assert.equal(count('echo bcast-2'), 1, 'only the terminal typed in')

            // The shortcut's command: all connected SSH terminals at once (no picker, no confirmation), again stops
            assert.deepEqual(await vscode.commands.executeCommand<string[]>('dari.terminalBroadcastToggle'), ['E2E', 'E2E'])
            await waitFor('marked again', () => one.name.startsWith('⇉ ') && two.name.startsWith('⇉ '))
            two.sendText('echo bcast-toggle')
            await waitFor('toggle: typed into both', () => count('echo bcast-toggle') === 2)
            assert.deepEqual(await vscode.commands.executeCommand<string[]>('dari.terminalBroadcastToggle'), ['E2E', 'E2E'], 'second press stops')
            await waitFor('unmarked', () => one.name === 'E2E' && two.name === 'E2E')
            one.sendText('echo bcast-off')
            await waitFor('typed after toggle off', () => count('echo bcast-off') === 1)
            await settle()
            assert.equal(count('echo bcast-off'), 1, 'stopped by the second press')
            // The key reaches VS Code while a terminal has focus (not the shell) ...
            const skip = vscode.workspace.getConfiguration('terminal.integrated').inspect<string[]>('commandsToSkipShell')
            assert.ok(skip?.defaultValue?.includes('dari.terminalBroadcastToggle'), JSON.stringify(skip))
            // ... and no built-in shortcut uses the same key
            const defaults = (await vscode.workspace.openTextDocument(vscode.Uri.parse('vscode://defaultsettings/keybindings.json'))).getText()
            const sameKey = [...defaults.matchAll(/\{[^{}]*"key":\s*"([^"]+)"[^{}]*"command":\s*"([^"]+)"[^{}]*\}/g)]
                .filter(m => m[1] === (process.platform === 'darwin' ? 'shift+alt+cmd+b' : 'ctrl+shift+alt+b'))
                .map(m => m[2])
            assert.deepEqual(sameKey, ['dari.terminalBroadcastToggle'], `other commands on the same key: ${sameKey.join(', ')}`)

            // Closing a terminal leaves one: broadcasting stops by itself
            await vscode.commands.executeCommand('dari.terminalBroadcast', { terminals: ['E2E'], confirm: false })
            two.dispose()
            await settle()
            assert.deepEqual(await vscode.commands.executeCommand<string[]>('dari.terminalBroadcast', { action: 'stop' }), [], 'already stopped')
            one.sendText('echo bcast-3')
            await waitFor('typed after close', () => count('echo bcast-3') === 1)
            one.dispose()
            await vscode.workspace.getConfiguration('dari').update('snippets', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('terminal notifications: 🔔 marks the tab, output while not watched notifies once (activity, then quiet), off again', async () => {
            type NotifyState = { terminal: string, activity: boolean, quiet: boolean, notified: string[] }
            const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
            const status = () => vscode.commands.executeCommand<NotifyState>('dari.terminalNotifyStatus', { terminal: 'E2E' })
            const waitForState = async (what: string, check: (s: NotifyState) => boolean): Promise<NotifyState> => {
                const started = Date.now()
                for (;;) {
                    const s = await status()
                    if (check(s)) {
                        return s
                    }
                    if (Date.now() - started > 10000) {
                        throw new Error(`timed out waiting for ${what}: ${JSON.stringify(s)}`)
                    }
                    await sleep(50)
                }
            }
            await vscode.workspace.getConfiguration('dari').update('terminal.notifyQuietSeconds', 1, vscode.ConfigurationTarget.Global)
            srv.events.length = 0
            const ssh = api!.openTerminal(HOST_ID)!
            await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
            await waitFor('initial cd', () => srv.events.some(e => e.includes(` cd -- '/home'`)))
            await sleep(300) // the greeting and the echo of the cd are not part of this
            ssh.show()
            await waitFor('SSH terminal active', () => vscode.window.activeTerminal === ssh)

            // From the tab menu / palette: the active terminal, toggled
            const on = await vscode.commands.executeCommand<NotifyState>('dari.terminalNotifyActivity')
            assert.deepEqual(on, { terminal: 'E2E', activity: true, quiet: false, notified: [] })
            const both = await vscode.commands.executeCommand<NotifyState>('dari.terminalNotifyQuiet', { terminal: 'E2E', enabled: true })
            assert.deepEqual([both.activity, both.quiet], [true, true])
            await waitFor('bell before the tab name', () => ssh.name === '🔔 E2E')
            assert.deepEqual(await vscode.commands.executeCommand('dari.terminalNotifyStatus'), [both], 'all terminals with notifications on')

            // Another terminal in front: the SSH terminal is not watched any more
            const writes = new vscode.EventEmitter<string>()
            const other = vscode.window.createTerminal({ name: 'other', pty: { onDidWrite: writes.event, open: () => undefined, close: () => undefined } })
            other.show()
            await waitFor('other terminal active', () => vscode.window.activeTerminal === other)
            await sleep(1300) // output right after leaving (focus-out redraws) is ignored for a second
            assert.deepEqual((await status()).notified, [], 'nothing yet')
            ssh.sendText('echo notify-1')
            await waitForState('activity notification', s => s.notified.includes('activity'))
            const quiet = await waitForState('quiet notification', s => s.notified.includes('quiet'))
            assert.deepEqual(quiet.notified, ['activity', 'quiet'])
            // One-shot: more output while still not looked at notifies nothing new
            ssh.sendText('echo notify-2')
            await waitFor('second echo', () => srv.events.join('').includes('echo notify-2'))
            await sleep(1500)
            assert.deepEqual((await status()).notified, ['activity', 'quiet'], 'once per arm')

            // Off again: toggling activity keeps the bell while quiet is on, turning quiet off removes it
            const activityOff = await vscode.commands.executeCommand<NotifyState>('dari.terminalNotifyActivity', { terminal: 'E2E' })
            assert.deepEqual([activityOff.activity, activityOff.quiet], [false, true])
            assert.equal(ssh.name, '🔔 E2E')
            const off = await vscode.commands.executeCommand<NotifyState>('dari.terminalNotifyQuietOff', { terminal: 'E2E' })
            assert.deepEqual(off, { terminal: 'E2E', activity: false, quiet: false, notified: [] })
            await waitFor('bell removed', () => ssh.name === 'E2E')
            assert.deepEqual(await vscode.commands.executeCommand('dari.terminalNotifyStatus'), [])
            other.dispose()
            ssh.dispose()
            await vscode.commands.executeCommand('notifications.clearAll')
            await vscode.workspace.getConfiguration('dari').update('terminal.notifyQuietSeconds', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('terminal output is saved to a log file without color codes', async () => {
            const logDir = path.join(tmp, 'logs')
            await vscode.workspace.getConfiguration('dari').update('terminal.logDirectory', logDir, vscode.ConfigurationTarget.Global)
            srv.events.length = 0
            const terminal = api!.openTerminal(HOST_ID)!
            await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
            await vscode.commands.executeCommand('dari.terminalStartLog')
            terminal.sendText('echo log-ok')
            await waitFor('echo', () => srv.events.join('').includes('echo log-ok'))
            await new Promise(r => setTimeout(r, 300))
            await vscode.commands.executeCommand('dari.terminalStopLog')
            await new Promise(r => setTimeout(r, 300))
            const [file] = fs.readdirSync(logDir)
            assert.match(file, /^E2E_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.log$/)
            const text = fs.readFileSync(path.join(logDir, file), 'utf8')
            assert.match(text, /echo:echo log-ok/)
            assert.ok(!text.includes('\x1b'), 'no escape codes')
            terminal.dispose()
            await vscode.workspace.getConfiguration('dari').update('terminal.logDirectory', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('keyword highlighting: words in the output get colors, the log stays plain, bad rules are reported, off again (TERM-27)', async () => {
            type HighlightState = { enabled: boolean, rules: number, problems: string[] }
            const config = vscode.workspace.getConfiguration('dari')
            const logDir = path.join(tmp, 'highlight-logs')
            await config.update('terminal.logDirectory', logDir, vscode.ConfigurationTarget.Global)
            const state = await vscode.commands.executeCommand<HighlightState>('dari.terminalToggleHighlight', { enabled: true })
            assert.deepEqual(state, { enabled: true, rules: 2, problems: [] }, 'on by default with the two default rules')

            srv.events.length = 0
            const ssh = api!.openTerminal(HOST_ID)!
            // Exactly what goes to VS Code's terminal (xterm renders the SGR codes)
            let screen = ''
            const sub = api!.terminalOutput!(ssh, d => { screen += d })!
            await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
            await vscode.commands.executeCommand('dari.terminalStartLog')
            const shown = async (marker: string): Promise<string> => {
                await waitFor(marker, () => screen.includes(marker))
                await new Promise(r => setTimeout(r, 100))
                const line = screen.slice(screen.lastIndexOf('echo:'))
                screen = ''
                return line
            }

            ssh.sendText('echo build failed with 2 warnings, see error.log (errorless)', true)
            const on = await shown('errorless')
            assert.equal(on, 'echo:echo build \x1b[1;31mfailed\x1b[0m with 2 \x1b[33mwarnings\x1b[0m, see \x1b[1;31merror\x1b[0m.log (errorless)\r', JSON.stringify(on))

            // Text the program colors itself stays as it is
            ssh.sendText('echo \x1b[32merror\x1b[0m', true)
            const colored = await shown('[0m\r')
            assert.equal(colored, 'echo:echo \x1b[32merror\x1b[0m\r', JSON.stringify(colored))

            // A rule of our own: one bad rule is reported, the good one is used instead of the defaults
            await config.update('terminal.highlight.rules', [{ text: 'deploy-ok', color: '#00ff00', underline: true }, { text: 'x', color: 'pink' }], vscode.ConfigurationTarget.Global)
            const custom = await vscode.commands.executeCommand<HighlightState>('dari.terminalToggleHighlight', { enabled: true })
            assert.equal(custom.rules, 1)
            assert.match(custom.problems.join(), /rule 2: unknown color "pink"/)
            ssh.sendText('echo deploy-ok failed', true)
            const mine = await shown('failed')
            assert.equal(mine, 'echo:echo \x1b[4;38;2;0;255;0mdeploy-ok\x1b[0m failed\r', JSON.stringify(mine))
            await config.update('terminal.highlight.rules', undefined, vscode.ConfigurationTarget.Global)

            // Off: the output is shown as it is
            const off = await vscode.commands.executeCommand<HighlightState>('dari.terminalToggleHighlight', { enabled: false })
            assert.deepEqual(off, { enabled: false, rules: 0, problems: [] })
            ssh.sendText('echo fatal error', true)
            assert.equal(await shown('fatal error'), 'echo:echo fatal error\r')

            await vscode.commands.executeCommand('dari.terminalStopLog')
            await new Promise(r => setTimeout(r, 300))
            const [file] = fs.readdirSync(logDir)
            const log = fs.readFileSync(path.join(logDir, file), 'utf8')
            assert.match(log, /echo build failed with 2 warnings/)
            assert.ok(!log.replace('\x1b[32merror\x1b[0m', '').includes('\x1b'), 'no highlighting codes in the log')
            sub.dispose()
            ssh.dispose()
            await vscode.commands.executeCommand('notifications.clearAll')
            await config.update('terminal.highlight.enabled', undefined, vscode.ConfigurationTarget.Global)
            await config.update('terminal.logDirectory', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('output triggers: a send rule answers a prompt, a notify rule fires, other hosts and bad rules are left out, a loop is stopped (TERM-28)', async () => {
            type TriggerState = { enabled: boolean, rules: number, problems: string[], terminal?: string, terminalEnabled?: boolean, fired?: { rule: number, action: string, text: string }[] }
            const commands = await vscode.commands.getCommands(true)
            for (const id of ['terminalToggleTriggers', 'toggleTriggers', 'editTriggerRules']) {
                assert.ok(commands.includes(`dari.${id}`), `dari.${id}`)
            }
            const config = vscode.workspace.getConfiguration('dari')
            await config.update('terminal.triggers', [
                { pattern: 'Deploy to production? [y/N]', action: 'send', text: 'y' },
                { pattern: 'deploy finished', action: 'notify', text: 'Deploy done' },
                { pattern: '[y/N]', action: 'notify', hosts: ['other-*'] },
                { pattern: 'x', action: 'beep' },
            ], vscode.ConfigurationTarget.Global)
            const global = await vscode.commands.executeCommand<TriggerState>('dari.toggleTriggers', { enabled: true })
            assert.equal(global.rules, 3)
            assert.match(global.problems.join(), /rule 4: unknown action "beep"/)

            srv.events.length = 0
            const ssh = api!.openTerminal(HOST_ID)!
            await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
            await waitFor('the trigger terminal is active', () => vscode.window.activeTerminal === ssh)
            // The active terminal: { enabled } sets it, { status: true } only reads it
            const set = (enabled: boolean) => vscode.commands.executeCommand<TriggerState>('dari.terminalToggleTriggers', { enabled })
            const status = () => vscode.commands.executeCommand<TriggerState>('dari.terminalToggleTriggers', { status: true })
            const until = async (what: string, check: (s: TriggerState) => boolean): Promise<TriggerState> => {
                const start = Date.now()
                for (let s = await status(); ; s = await status()) {
                    if (check(s)) {
                        return s
                    }
                    if (Date.now() - start > 10000) {
                        throw new Error(`timed out waiting for ${what}: ${JSON.stringify(s)}`)
                    }
                    await new Promise(r => setTimeout(r, 50))
                }
            }

            // The prompt has no line break and is split by escape sequences; the trigger answers it once
            ssh.sendText('trigger-ask', true)
            await waitFor('the trigger answers the prompt', () => srv.events.includes('shell:answer:y'))
            const fired = await until('the notify rule', s => (s.fired?.length ?? 0) >= 2)
            assert.equal(fired.terminalEnabled, true)
            assert.deepEqual(fired.fired, [
                { rule: 1, action: 'send', text: 'Deploy to production? [y/N]' },
                { rule: 2, action: 'notify', text: 'deploy finished' },
            ])
            assert.equal(srv.events.filter(e => e === 'shell:data:y\r').length, 1, 'answered once')

            // Off in this terminal: the prompt stays unanswered
            assert.equal((await set(false)).terminalEnabled, false)
            srv.events.length = 0
            ssh.sendText('trigger-ask', true)
            await waitFor('prompt', () => srv.events.includes('shell:data:trigger-ask\r'))
            await new Promise(r => setTimeout(r, 1500))
            assert.ok(!srv.events.includes('shell:data:y\r'), 'not answered while off')
            ssh.sendText('n', true)
            await waitFor('answered by hand', () => srv.events.includes('shell:answer:n'))

            // A send rule whose own echo matches again: stopped at the cap, triggers off in the terminal
            await config.update('terminal.triggers', [{ pattern: 'loop-me', action: 'send', text: 'echo loop-me', cooldownSeconds: 0 }], vscode.ConfigurationTarget.Global)
            assert.equal((await set(true)).terminalEnabled, true)
            srv.events.length = 0
            const loops = () => srv.events.filter(e => e.startsWith('shell:data:')).map(e => e.slice(11)).join('').split('echo loop-me\r').length - 1
            ssh.sendText('echo loop-me', true)
            await until('the loop guard', s => s.terminalEnabled === false)
            await new Promise(r => setTimeout(r, 1000))
            assert.equal(loops(), 6, 'typed once by hand and 5 times by the trigger')

            ssh.dispose()
            await vscode.commands.executeCommand('notifications.clearAll')
            await config.update('terminal.triggers', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('ZModem: sz saves files here (recorded lrzsz stream), rz sends files, Ctrl+C cancels; transfer bytes stay out of the terminal', async () => {
            type ZFile = { name: string, bytes: number, status: string, path?: string }
            type ZResult = { kind: string, status: string, error?: string, files: ZFile[], bytes: number, terminal: string }
            const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
            const logDir = path.join(tmp, 'zmodem-logs')
            await vscode.workspace.getConfiguration('dari').update('terminal.logDirectory', logDir, vscode.ConfigurationTarget.Global)
            srv.events.length = 0
            const ssh = api!.openTerminal(HOST_ID)!
            // The server starts the shell a moment before the terminal counts it as open: wait for its output
            let opened = ''
            const openSub = api!.terminalOutput!(ssh, d => { opened += d })!
            await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
            await waitFor('shell output in the terminal', () => opened.includes('TERM='))
            openSub.dispose()
            ssh.show()
            await waitFor('SSH terminal active', () => vscode.window.activeTerminal === ssh)
            await vscode.commands.executeCommand('dari.terminalStartLog')

            // sz lines.txt ctl.bin: the server plays what lrzsz sent; ctl.bin is already here → "keep both"
            const down = path.join(tmp, 'zmodem-down')
            fs.mkdirSync(down)
            fs.writeFileSync(path.join(down, 'ctl.bin'), 'mine')
            const got = await vscode.commands.executeCommand<ZResult>('dari.zmodemReceive', { terminal: 'E2E', paths: ['lines.txt', 'ctl.bin'], folder: down, onExists: 'rename' })
            assert.equal(got.status, 'done', JSON.stringify(got))
            assert.deepEqual(got.files.map(f => [f.name, f.bytes, f.status, path.basename(f.path ?? '')]), [['lines.txt', 2692, 'done', 'lines.txt'], ['ctl.bin', 14, 'done', 'ctl (1).bin']])
            assert.equal(fs.readFileSync(path.join(down, 'lines.txt'), 'utf8'), Array.from({ length: 700 }, (_, i) => `${i + 1}\n`).join(''))
            assert.equal(fs.readFileSync(path.join(down, 'ctl.bin'), 'utf8'), 'mine', 'not overwritten')
            assert.ok(fs.readFileSync(path.join(down, 'ctl (1).bin')).subarray(0, 8).equals(Buffer.from('ctl:\x18\x11\x13\r', 'latin1')))
            assert.ok(srv.events.includes(`shell:data:sz -- 'lines.txt' 'ctl.bin'\r`), 'typed sz with quoted names')
            assert.ok(srv.events.includes('zmodem:sz:done'))

            // rz: three files; exists.txt is on the server already, so rz refuses it (never overwritten)
            const up = path.join(tmp, 'zmodem-up')
            fs.mkdirSync(up)
            const big = crypto.randomBytes(300000)
            fs.writeFileSync(path.join(up, 'big.bin'), big)
            fs.writeFileSync(path.join(up, '한글 이름.txt'), 'hello\r\n')
            fs.writeFileSync(path.join(up, 'exists.txt'), 'new')
            fs.writeFileSync(local('/home/exists.txt'), 'old')
            const sent = await vscode.commands.executeCommand<ZResult>('dari.zmodemSend', { terminal: 'E2E', files: ['big.bin', '한글 이름.txt', 'exists.txt'].map(n => path.join(up, n)) })
            assert.equal(sent.status, 'done', JSON.stringify(sent))
            assert.deepEqual(sent.files.map(f => [f.name, f.status]), [['big.bin', 'done'], ['한글 이름.txt', 'done'], ['exists.txt', 'skipped']])
            assert.ok(fs.readFileSync(local('/home/big.bin')).equals(big))
            assert.equal(fs.readFileSync(local('/home/한글 이름.txt'), 'utf8'), 'hello\r\n')
            assert.equal(fs.readFileSync(local('/home/exists.txt'), 'utf8'), 'old')
            await waitFor('rz done', () => srv.events.some(e => e.startsWith('zmodem:rz:done:')))

            // A slow sz: typing does not reach the server, Ctrl+C cancels, nothing is saved, the shell works again
            fs.writeFileSync(local('/home/slow.bin'), crypto.randomBytes(2 * 1024 * 1024))
            const slowDir = path.join(tmp, 'zmodem-slow')
            fs.mkdirSync(slowDir)
            const pending = vscode.commands.executeCommand<ZResult>('dari.zmodemReceive', { terminal: 'E2E', paths: ['slow.bin'], folder: slowDir })
            await waitFor('slow transfer running', () => srv.events.includes('zmodem:sz:start'))
            await sleep(500)
            ssh.sendText('typed-during', false)
            await sleep(200)
            ssh.sendText('\x03', false)
            const cancelled = await pending
            assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled))
            assert.ok(cancelled.bytes > 0 && cancelled.bytes < 2 * 1024 * 1024, `${cancelled.bytes}`)
            assert.deepEqual(fs.readdirSync(slowDir), [], 'nothing saved')
            assert.ok(srv.events.includes('zmodem:sz:failed'), 'the server saw the abort')
            assert.ok(!srv.events.includes('zmodem:typing-leaked'), 'typing during the transfer was not sent')
            assert.equal(await vscode.commands.executeCommand('dari.zmodemCancel', { terminal: 'E2E' }), false, 'nothing to cancel')
            ssh.sendText('echo after-zmodem')
            await waitFor('shell takes input again', () => srv.events.includes('shell:data:echo after-zmodem\r') || srv.events.some(e => e.startsWith('shell:data:') && e.includes('echo after-zmodem')))

            // The session log (terminal output hook) never saw the transfer
            await sleep(300)
            await vscode.commands.executeCommand('dari.terminalStopLog')
            await sleep(300)
            const [logFile] = fs.readdirSync(logDir)
            const logged = fs.readFileSync(path.join(logDir, logFile), 'latin1')
            assert.match(logged, /echo after-zmodem/)
            assert.ok(!logged.includes('\x18') && !logged.includes('B0100000023') && !logged.includes('\n699\n'), 'no ZModem bytes in the output')
            ssh.dispose()
            await vscode.commands.executeCommand('notifications.clearAll')
            await vscode.workspace.getConfiguration('dari').update('terminal.logDirectory', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('a linked local folder uploads on save, uploads folders without ignored files and compares', async () => {
            const project = path.join(tmp, 'project')
            fs.mkdirSync(path.join(project, 'src'), { recursive: true })
            fs.mkdirSync(path.join(project, 'node_modules', 'dep'), { recursive: true })
            fs.writeFileSync(path.join(project, 'src', 'app.txt'), 'v1')
            fs.writeFileSync(path.join(project, 'node_modules', 'dep', 'index.js'), 'skip me')
            await vscode.workspace.getConfiguration('dari').update('sync', [{ local: project, host: 'E2E', remote: '/home/deploy' }], vscode.ConfigurationTarget.Global)

            // upload the whole folder: node_modules stays local
            await vscode.commands.executeCommand('dari.uploadToServer', vscode.Uri.file(project))
            await waitFor('folder uploaded', () => fs.existsSync(local('/home/deploy/src/app.txt')))
            assert.equal(fs.existsSync(local('/home/deploy/node_modules')), false)

            // edit and save locally: uploaded on save
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(project, 'src', 'app.txt')))
            const editor = await vscode.window.showTextDocument(doc)
            await editor.edit(b => b.insert(new vscode.Position(0, 2), ' saved'))
            await doc.save()
            await waitFor('upload on save', () => fs.readFileSync(local('/home/deploy/src/app.txt'), 'utf8') === 'v1 saved')

            // compare with the server copy
            fs.writeFileSync(local('/home/deploy/src/app.txt'), 'changed on the server')
            await vscode.commands.executeCommand('dari.compareWithServer', doc.uri)
            await waitFor('diff editor', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff)
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
            await vscode.workspace.getConfiguration('dari').update('sync', undefined, vscode.ConfigurationTarget.Global)
        })

        await step('copy diagnostics: anonymous summary on the clipboard', async () => {
            await vscode.commands.executeCommand('dari.copyDiagnostics')
            const text = await vscode.env.clipboard.readText()
            assert.match(text, /## Dari SSH diagnostics/)
            assert.match(text, /2 host\(s\) by source: settings 2/)
            const summary = text.slice(0, text.indexOf('### Recent log'))
            assert.ok(!summary.includes('127.0.0.1') && !summary.includes('E2E'), 'no host data before the log section')
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor')
        })

        await step('the host editor opens as a tab (UI-20)', async () => {
            await vscode.commands.executeCommand('dari.editHost', { profileId: HOST_ID })
            const tabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label === 'Host: E2E')
            await waitFor('editor tab', () => tabs().length === 1)
            await vscode.commands.executeCommand('dari.editHost', { profileId: HOST_ID })
            assert.equal(tabs().length, 1, 'reuses the open editor')
            await vscode.window.tabGroups.close(tabs())
        })

        await step('host editor password: saved, shown only on request, deleted after asking (SEC-14)', async () => {
            const hostsBefore = vscode.workspace.getConfiguration('dari').get<unknown[]>('hosts')
            const secret = 'e2e-Pa55-word'
            const tabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label === 'Host: E2E')
            type Reply = { type: string, form?: Record<string, unknown>, password?: { available: boolean, saved: boolean }, value?: string, saved?: boolean }
            const message = async (msg: { type: string, [key: string]: unknown }, options?: { confirm?: boolean }) =>
                await api!.hostEditorMessage!(HOST_ID, msg, options) as Reply[]
            const reply = (replies: Reply[], type: string) => {
                const r = replies.find(x => x.type === type)
                assert.ok(r, `${type} in ${JSON.stringify(replies.map(x => x.type))}`)
                return r
            }
            try {
                await vscode.commands.executeCommand('dari.editHost', { profileId: HOST_ID })
                await waitFor('editor tab', () => tabs().length === 1)
                const init = reply(await message({ type: 'ready' }), 'init')
                assert.deepEqual([init.password?.available, init.password?.saved], [true, false])
                const form = init.form!

                // Jump hosts are picked from my other hosts (by id), never the host itself
                type Field = { key: string, kind: string, options?: { value: string, label: string, aliases?: string[] }[] }
                const jump = (init as unknown as { layout: { fields: Field[] }[] }).layout.flatMap(tab => tab.fields).find(f => f.key === 'jumpHost')
                assert.equal(jump?.kind, 'hops')
                const values = jump?.options?.map(o => o.value) ?? []
                assert.ok(values.includes(JUMP_TARGET_ID) && !values.includes(HOST_ID), values.join(', '))
                assert.equal(jump?.options?.find(o => o.value === JUMP_TARGET_ID)?.label, 'Behind bastion')
                // Rows left empty in the page are dropped when saving
                assert.ok(reply(await message({ type: 'save', form: { ...form, jumpHost: ' , ' } }), 'saved'))
                assert.equal(vscode.workspace.getConfiguration('dari').get<{ id: string, jumpHost?: unknown }[]>('hosts')?.find(h => h.id === HOST_ID)?.jumpHost, undefined)

                // untouched field: nothing saved
                assert.deepEqual(reply(await message({ type: 'save', form }), 'saved').password?.saved, false)
                // typed: saved to SecretStorage, not to the settings
                assert.equal(reply(await message({ type: 'save', form, password: secret }), 'saved').password?.saved, true)
                assert.ok(!JSON.stringify(vscode.workspace.getConfiguration('dari').get('hosts')).includes(secret), 'not in settings.json')

                // the page learns that one is saved, not the value, until it asks
                const again = await message({ type: 'ready' })
                assert.equal(reply(again, 'init').password?.saved, true)
                assert.ok(!JSON.stringify(again).includes(secret), 'not in the init message')
                assert.deepEqual(reply(await message({ type: 'revealPassword' }), 'password'), { type: 'password', saved: true, value: secret })

                // emptied field: asks first; "no" saves nothing
                assert.equal((await message({ type: 'save', form, password: '' }, { confirm: false })).length, 0, 'cancelled save sends nothing')
                assert.equal(reply(await message({ type: 'revealPassword' }), 'password').value, secret)
                assert.equal(reply(await message({ type: 'save', form, password: '' }, { confirm: true }), 'saved').password?.saved, false)
                assert.deepEqual(reply(await message({ type: 'revealPassword' }), 'password'), { type: 'password', saved: false, value: '' })
            } finally {
                await vscode.commands.executeCommand('dari.forgetPassword', { profileId: HOST_ID })
                await vscode.workspace.getConfiguration('dari').update('hosts', hostsBefore, vscode.ConfigurationTarget.Global)
                await vscode.window.tabGroups.close(tabs())
            }
        })

        await step('connection details: a host shows its address, user, keys and password state without connecting; the password only on the eye; stale and unknown messages do nothing (UI-41)', async () => {
            const hostsBefore = vscode.workspace.getConfiguration('dari').get<unknown[]>('hosts')
            const secret = 'e2e-Det4ils-pw'
            type Details = { hostId: string, name: string, rows: { id: string, value: string }[], userAtHost: string, password?: { available: boolean, saved: boolean, note: string }, keys?: { list: { path: string, note: string }[] } }
            type Reply = { type: string, details?: Details, hostId?: string, saved?: boolean, value?: string }
            const message = async (msg: unknown) => {
                const r = await api!.hostDetailsMessage!(msg)
                return { ...r, replies: r.replies as Reply[] }
            }
            const shown = async () => {
                const r = await message({ type: 'ready' })
                const host = r.replies.find(x => x.type === 'host')
                assert.ok(host?.details, JSON.stringify(r.replies))
                return { ...r, details: host.details, raw: JSON.stringify(r.replies) }
            }
            const editorTabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label === 'Host: E2E')
            const connectedBefore = api!.hostTreeItem(HOST_ID)?.contextValue
            try {
                await vscode.commands.executeCommand('dari.showHostDetails', { profileId: HOST_ID })
                const first = await shown()
                const [major, minor] = vscode.version.split('.').map(Number)
                assert.equal(first.viewId, major > 1 || minor >= 106 ? 'dari.hostDetails' : 'dari.hostDetailsSide', 'Secondary Side Bar from 1.106')
                assert.equal(first.hostId, HOST_ID)
                const value = (id: string) => first.details.rows.find(r => r.id === id)?.value
                assert.deepEqual([value('name'), value('address'), value('port'), value('protocol'), value('user')], ['E2E', '127.0.0.1', String(srv.port), 'SSH', 'key'])
                assert.equal(first.details.userAtHost, 'key@127.0.0.1')
                assert.deepEqual(first.details.keys?.list.map(k => [k.path, k.note]), [[keyFile, 'No passphrase']])
                assert.deepEqual(first.details.password, { available: true, saved: false, note: first.details.password?.note })
                assert.ok(!first.raw.includes('PRIVATE KEY'), 'no key contents')

                // a password saved in the host editor: the view learns that there is one, not the value
                await vscode.commands.executeCommand('dari.editHost', { profileId: HOST_ID })
                await waitFor('editor tab', () => editorTabs().length === 1)
                const init = (await api!.hostEditorMessage!(HOST_ID, { type: 'ready' }) as { type: string, form?: unknown }[]).find(x => x.type === 'init')
                await api!.hostEditorMessage!(HOST_ID, { type: 'save', form: init?.form, password: secret })
                const saved = await shown()
                assert.equal(saved.details.password?.saved, true)
                assert.ok(!saved.raw.includes(secret), 'not sent before the eye is clicked')
                const reveal = await message({ type: 'revealPassword', hostId: HOST_ID })
                assert.deepEqual(reveal.replies, [{ type: 'password', hostId: HOST_ID, saved: true, value: secret }])

                // copy buttons: the extension copies what it knows, not what the page says
                await message({ type: 'copy', hostId: HOST_ID, what: 'userAtHost', value: 'evil' })
                assert.equal(await vscode.env.clipboard.readText(), 'key@127.0.0.1')
                await message({ type: 'copy', hostId: HOST_ID, what: 'address' })
                assert.equal(await vscode.env.clipboard.readText(), '127.0.0.1')

                // unknown messages and a host that is not shown get no answer
                for (const bad of [{ type: 'revealPassword' }, { type: 'copy', hostId: HOST_ID, what: 'password' }, { type: 'save', hostId: HOST_ID }, { type: 'revealPassword', hostId: JUMP_TARGET_ID }]) {
                    assert.deepEqual((await message(bad)).replies, [], JSON.stringify(bad))
                }

                // another host replaces the shown one; the previous host's password is not answered any more
                await vscode.commands.executeCommand('dari.showHostDetails', { profileId: JUMP_TARGET_ID })
                const second = await shown()
                assert.equal(second.details.hostId, JUMP_TARGET_ID)
                assert.equal(second.details.name, 'Behind bastion')
                assert.deepEqual((await message({ type: 'revealPassword', hostId: HOST_ID })).replies, [])

                assert.equal(api!.hostTreeItem(HOST_ID)?.contextValue, connectedBefore, 'showing details does not connect')
                assert.equal(api!.hostTreeItem(JUMP_TARGET_ID)?.contextValue?.endsWith('.connected'), false, 'showing details does not connect')
            } finally {
                await vscode.commands.executeCommand('dari.forgetPassword', { profileId: HOST_ID })
                await vscode.workspace.getConfiguration('dari').update('hosts', hostsBefore, vscode.ConfigurationTarget.Global)
                await vscode.window.tabGroups.close(editorTabs())
            }
        })

        await step('server status: a panel that samples over exec, and stops when closed', async () => {
            const runs = () => server!.events.filter(e => e === 'status:full').length
            const before = runs()
            await vscode.commands.executeCommand('dari.serverStatus', { profileId: HOST_ID })
            const tabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label === 'Status: E2E')
            await waitFor('status tab', () => tabs().length === 1)
            // first sample, then a second one about a second later for the CPU use
            await waitFor('two samples', () => runs() >= before + 2, 15000)
            await vscode.commands.executeCommand('dari.serverStatus', { profileId: HOST_ID })
            assert.equal(tabs().length, 1, 'reuses the open panel')
            await vscode.window.tabGroups.close(tabs())
            const afterClose = runs()
            await new Promise(r => setTimeout(r, 4000))
            assert.equal(runs(), afterClose, 'no sampling after the panel is closed')
        })

        await step('status bar: the current server is sampled with the brief script, and the setting turns it off', async () => {
            const briefRuns = () => srv.events.filter(e => e === 'status:brief').length
            srv.events.length = 0
            const terminal = api!.openTerminal(HOST_ID)!
            terminal.show()
            await waitFor('status bar sample', () => briefRuns() >= 1, 15000)
            await vscode.workspace.getConfiguration('dari').update('statusBar.serverStatus', false, vscode.ConfigurationTarget.Global)
            await new Promise(r => setTimeout(r, 1500))   // a sample that was already running may finish
            const off = briefRuns()
            await new Promise(r => setTimeout(r, 6000))
            assert.equal(briefRuns(), off, 'no sampling while turned off')
            await vscode.workspace.getConfiguration('dari').update('statusBar.serverStatus', undefined, vscode.ConfigurationTarget.Global)
            await waitFor('sampling again', () => briefRuns() > off, 15000)
            // No SSH terminal any more (the connection may stay open): this PC is shown, the server is not read
            await vscode.commands.executeCommand('workbench.action.closeAllEditors')
            terminal.dispose()
            await waitFor('no SSH terminal', () => !vscode.window.terminals.includes(terminal))
            await new Promise(r => setTimeout(r, 1500))
            const local = briefRuns()
            await new Promise(r => setTimeout(r, 6000))
            assert.equal(briefRuns(), local, 'the server is not read while this PC is shown')
        })

        await step('host list: a connected host shows its server status, and the setting turns it off', async () => {
            const briefRuns = () => srv.events.filter(e => e === 'status:brief').length
            const item = () => api!.hostTreeItem(HOST_ID)!
            const description = () => String(item().description ?? '')
            await vscode.workspace.fs.stat(uri('/home'))   // connected (the connection may already be open)
            assert.ok(!description().includes('MEM'), description())
            await config.update('hostList.showStatus', true, vscode.ConfigurationTarget.Global)
            // the test server: 25% of the memory, 40% of /, 60% CPU between two samples
            await waitFor('MEM and DISK', () => description().includes('MEM 25% · DISK 40%'), 15000)
            await waitFor('CPU from the second sample', () => description().startsWith('● CPU 60% · MEM 25% · DISK 40%'), 15000)
            assert.ok(description().includes('127.0.0.1'), description())
            // appendText escapes markdown and writes spaces as &nbsp;
            const tip = (item().tooltip as vscode.MarkdownString).value.replace(/&nbsp;/g, ' ').replace(/\\(.)/g, '$1')
            assert.ok(tip.includes('/: 40%') && tip.includes('CPU: 60%') && tip.includes('(25%)'), tip)
            assert.ok(item().resourceUri, 'carries a uri for the warning color')
            assert.equal((item().iconPath as vscode.ThemeIcon).id, 'vm-running', 'no warning below 90%')
            // one sample per host per interval: nothing more for a while
            const settled = briefRuns()
            await new Promise(r => setTimeout(r, 4000))
            assert.equal(briefRuns(), settled, 'no extra samples within the interval')
            await config.update('hostList.showStatus', false, vscode.ConfigurationTarget.Global)
            await waitFor('reading gone', () => !description().includes('MEM'))
            assert.equal(item().resourceUri, undefined)
            await new Promise(r => setTimeout(r, 500))
            const off = briefRuns()
            await new Promise(r => setTimeout(r, 3000))
            assert.equal(briefRuns(), off, 'no sampling while turned off')
        })

        await step('follow a remote file: tail on an exec channel, Ctrl+C stops it on the server', async () => {
            srv.events.length = 0
            await vscode.commands.executeCommand('dari.followFile', vscode.Uri.from({ scheme: 'sftp', authority: HOST_ID, path: '/home/app.log' }))
            const terminal = () => vscode.window.terminals.find(term => term.name === 'tail app.log (E2E)')
            await waitFor('follow terminal', () => !!terminal())
            await waitFor('tail started', () => srv.events.includes('tail:start'))
            assert.ok(srv.events.some(e => e.startsWith('exec:sh -c') && e.includes("'/home/app.log'")), 'path quoted in sh -c')
            terminal()!.sendText('\x03', false)
            await waitFor('tail stopped on the server', () => srv.events.includes('tail:closed'))
            assert.ok(srv.events.includes('tail:ctrl-c'))
            terminal()!.dispose()
        })

        await step('docker: list, follow logs, restart and a shell in a container (fake docker on the test server)', async () => {
            srv.events.length = 0
            const web = 'a'.repeat(64)
            await vscode.commands.executeCommand('dari.dockerContainers', { profileId: HOST_ID, container: 'web', action: 'logs' })
            const logs = () => vscode.window.terminals.find(term => term.name === 'docker logs web (E2E)')
            await waitFor('logs terminal', () => !!logs())
            await waitFor('docker logs on the server', () => srv.events.includes(`docker:logs:${web}`))
            logs()!.sendText('\x03', false)
            await waitFor('docker logs stopped', () => srv.events.includes('docker:logs:closed'))
            logs()!.dispose()

            await vscode.commands.executeCommand('dari.dockerContainers', { profileId: HOST_ID, container: 'web', action: 'restart' })
            assert.ok(srv.events.includes('docker:restart:aaaa'), 'restarted by id')

            await vscode.commands.executeCommand('dari.dockerContainers', { profileId: HOST_ID, container: 'web', action: 'shell' })
            const shell = () => vscode.window.terminals.find(term => term.name === 'web (container on E2E)')
            await waitFor('container shell terminal', () => !!shell())
            await waitFor('docker exec typed', () => srv.events.join('').includes(`docker exec -it ${web} sh -c`))
            shell()!.dispose()
            assert.ok(!srv.events.some(e => e.startsWith('docker:') && e.includes('bbbb')), 'the exited container was not touched')
        })

        await step('docker compose: project from labels, ps tab, up, down, logs, compose file over sftp (fake compose)', async () => {
            srv.events.length = 0
            fs.mkdirSync(local('/home/shop'), { recursive: true })
            fs.writeFileSync(local('/home/shop/compose.yaml'), 'services:\n  web:\n    image: nginx:1.27\n')
            await vscode.commands.executeCommand('dari.dockerCompose', { profileId: HOST_ID, project: 'shop', action: 'ps' })
            assert.ok(srv.events.includes('compose:list'), 'listed from the labels')
            assert.ok(srv.events.includes('compose:ps:shop:files'), 'ps -a in the project folder with its file')
            const ps = vscode.window.activeTextEditor?.document
            assert.equal(ps?.uri.scheme, 'dari-output')
            assert.ok(ps?.getText().includes('shop-web-1'), 'ps output in a read-only tab')

            await vscode.commands.executeCommand('dari.dockerCompose', { profileId: HOST_ID, project: 'shop', action: 'up' })
            assert.ok(srv.events.includes('compose:up:shop:files'), 'up -d')
            await vscode.commands.executeCommand('dari.dockerCompose', { profileId: HOST_ID, project: 'shop', action: 'down' })
            assert.ok(srv.events.includes('compose:down:shop:files'), 'down')
            assert.ok(!srv.events.some(e => e.startsWith('compose:down -v')), 'volumes kept')

            await vscode.commands.executeCommand('dari.dockerCompose', { profileId: HOST_ID, project: 'shop', action: 'logs' })
            const logs = () => vscode.window.terminals.find(term => term.name === 'compose logs shop (E2E)')
            await waitFor('compose logs terminal', () => !!logs())
            await waitFor('compose logs on the server', () => srv.events.includes('compose:logs:shop:files'))
            logs()!.sendText('\x03', false)
            await waitFor('compose logs stopped', () => srv.events.includes('compose:logs:closed'))
            logs()!.dispose()

            await vscode.commands.executeCommand('dari.dockerCompose', { profileId: HOST_ID, project: 'shop', action: 'open' })
            await waitFor('compose file opened', () => vscode.window.activeTextEditor?.document.uri.scheme === 'sftp' && vscode.window.activeTextEditor.document.uri.path === '/home/shop/compose.yaml')
            assert.ok(vscode.window.activeTextEditor!.document.getText().includes('nginx:1.27'))
            await vscode.commands.executeCommand('workbench.action.closeAllEditors')
        })

        await step('services: journal, restart through sudo -n, status in a read-only tab (fake systemd on the test server)', async () => {
            srv.events.length = 0
            await vscode.commands.executeCommand('dari.services', { profileId: HOST_ID, service: 'web', action: 'journal' })
            assert.ok(srv.events.includes('services:list'), 'listed with the script on stdin')
            const journal = () => vscode.window.terminals.find(term => term.name === 'journal web (E2E)')
            await waitFor('journal terminal', () => !!journal())
            await waitFor('journalctl on the server', () => srv.events.includes('journal:web.service'))
            journal()!.sendText('\x03', false)
            await waitFor('journalctl stopped', () => srv.events.includes('journal:closed'))
            journal()!.dispose()

            // not root on the test server: the change goes through sudo -n, without a confirmation (direct call)
            await vscode.commands.executeCommand('dari.services', { profileId: HOST_ID, service: 'web.service', action: 'restart' })
            assert.ok(srv.events.includes('systemctl:sudo:restart:web.service'), srv.events.join(' | '))

            await vscode.commands.executeCommand('dari.services', { profileId: HOST_ID, service: 'web', action: 'status' })
            const editor = vscode.window.activeTextEditor
            assert.equal(editor?.document.uri.scheme, 'dari-output')
            assert.equal(editor?.document.isDirty, false, 'closing it does not ask to save')
            assert.match(editor!.document.getText(), /Active: active \(running\)/)
            assert.equal(editor?.document.languageId, 'log')
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
            assert.ok(!srv.events.some(e => e.includes('worker') || e.includes('spare')), 'other services were not touched')
        })

        await step('listening ports: a port of the server is forwarded to this PC and answers through it', async () => {
            srv.events.length = 0
            // the "program on the server": the test server's direct-tcpip connects to this PC's 127.0.0.1
            const web = http.createServer((_req, res) => res.end('hello through the forward'))
            await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve))
            const webPort = (web.address() as { port: number }).port
            srv.listeningPorts.push(webPort)
            try {
                const local = await vscode.commands.executeCommand<number>('dari.serverPorts', { profileId: HOST_ID, port: webPort })
                assert.ok(srv.events.includes('ports:list'), 'listed with the script on stdin')
                assert.equal(typeof local, 'number')
                assert.notEqual(local, webPort, 'the same number is taken on this PC, so the next free one')
                const body = await (await fetch(`http://127.0.0.1:${local}/`)).text()
                assert.equal(body, 'hello through the forward')
                assert.ok(srv.events.includes(`tcpip:127.0.0.1:${webPort}`), 'forwarded to the listening address')
                const again = await vscode.commands.executeCommand<number>('dari.serverPorts', { profileId: HOST_ID, port: String(webPort) })
                assert.equal(again, local, 'an existing forward is reused')
            } finally {
                srv.listeningPorts.length = 0
                web.close()
            }
        })

        await step('disk usage: measured on the server, largest first, open a folder and come back up from the cache', async () => {
            srv.events.length = 0
            const base = path.join(srv.root, 'home', 'du')
            fs.mkdirSync(path.join(base, 'big'), { recursive: true })
            fs.writeFileSync(path.join(base, 'big', 'data.bin'), Buffer.alloc(300 * 1024))
            fs.writeFileSync(path.join(base, 'small.log'), Buffer.alloc(20 * 1024))
            const done = vscode.commands.executeCommand('dari.diskUsage', { profileId: HOST_ID, path: '/home/du/' })
            await waitFor('du of the folder', () => srv.events.includes('du:/home/du'))
            await new Promise(r => setTimeout(r, 500))
            // rows: "..", big (largest), small.log
            await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext')
            await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
            await waitFor('du of the largest folder', () => srv.events.includes('du:/home/du/big'))
            await new Promise(r => setTimeout(r, 500))
            await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem') // ".."
            await new Promise(r => setTimeout(r, 300))
            assert.equal(srv.events.filter(e => e === 'du:/home/du').length, 1, 'going back up uses the kept result')
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await done
            assert.ok(!srv.events.some(e => e.startsWith('rm:')), 'nothing deleted')
        })

        await step('processes: the list opens; a process ends with SIGTERM, a stubborn one needs SIGKILL', async () => {
            srv.events.length = 0
            const shown = vscode.commands.executeCommand('dari.processes', { profileId: HOST_ID })
            await waitFor('process list measured', () => srv.events.includes('procs:list'))
            await new Promise(r => setTimeout(r, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
            assert.ok(!srv.events.some(e => e.startsWith('kill:')), 'listing ends nothing')

            // own process: plain kill, checked against its start time on the server
            await vscode.commands.executeCommand('dari.processes', { profileId: HOST_ID, pid: 4242 })
            assert.ok(srv.events.includes('kill:TERM:4242'), srv.events.join(' | '))
            assert.ok(srv.events.some(e => e.startsWith('exec:sh -c') && e.includes('/proc/4242/stat') && e.includes('= "500"')), 'start time checked')
            // still running after SIGTERM: a direct call reports it (an error notification), SIGKILL ends it
            await vscode.commands.executeCommand('dari.processes', { profileId: HOST_ID, pid: 4343 })
            await vscode.commands.executeCommand('dari.processes', { profileId: HOST_ID, pid: 4343, signal: 'KILL' })
            assert.ok(srv.events.includes('kill:TERM:4343') && srv.events.includes('kill:KILL:4343'))
            assert.ok(!srv.events.some(e => e.endsWith(':900')), "root's sshd was not touched")
        })

        await step('crontab: opens with a template, saves with crontab -, shows next runs, refuses mistakes and changes made on the server', async () => {
            srv.events.length = 0
            await vscode.commands.executeCommand('dari.editCrontab', { profileId: HOST_ID, user: 'key' })
            const editor = vscode.window.activeTextEditor!
            const doc = editor.document
            assert.equal(doc.uri.scheme, 'dari-crontab')
            assert.equal(doc.languageId, 'crontab')
            assert.match(doc.getText(), /^# crontab of key on E2E/)
            const replaceAll = async (text: string) => editor.edit(b => b.replace(new vscode.Range(0, 0, doc.lineCount, 0), text))

            await replaceAll('MAILTO=""\n0 3 * * * /opt/backup.sh\n@reboot /opt/start.sh\n')
            assert.ok(await doc.save(), 'saved')
            assert.ok(srv.events.includes('crontab:install:3'), srv.events.join(' | '))
            assert.equal(srv.crontab.text, 'MAILTO=""\n0 3 * * * /opt/backup.sh\n@reboot /opt/start.sh\n')
            const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', doc.uri)
            const titles = lenses.map(l => l.command?.title ?? '')
            assert.ok(titles.some(x => /03:00.*\(UTC\+09:00\)/.test(x)), titles.join(' | '))
            assert.equal(titles.length, 2, 'the job and @reboot')
            const hover = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, new vscode.Position(1, 2))
            assert.ok(hover.some(h => h.contents.some(c => (c as vscode.MarkdownString).value?.includes('03:00'))))

            // a mistake: underlined, and not installed
            await replaceAll('0 25 * * * /opt/backup.sh\n')
            await waitFor('problem shown', () => vscode.languages.getDiagnostics(doc.uri).length === 1)
            assert.equal(await doc.save(), false, 'refused')
            assert.equal(srv.crontab.text, 'MAILTO=""\n0 3 * * * /opt/backup.sh\n@reboot /opt/start.sh\n')

            // changed on the server since: VS Code asks instead of overwriting
            srv.crontab.text = '# edited by someone else\n'
            await replaceAll('*/5 * * * * /opt/poll.sh\n')
            assert.equal(await doc.save(), false, 'not saved over a newer crontab')
            assert.equal(srv.crontab.text, '# edited by someone else\n')
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor')
        })

        await step('package updates: report (security first, pending reboot), refresh through sudo -n, the list opens', async () => {
            srv.events.length = 0
            type Report = { manager: string, updates: { name: string, security: boolean, current: string }[], rebootRequired: boolean, listsAgeSeconds: number }
            const report = await vscode.commands.executeCommand<Report>('dari.packageUpdates', { profileId: HOST_ID, action: 'report' })
            assert.equal(report.manager, 'apt')
            assert.deepEqual(report.updates.map(u => [u.name, u.security, u.current]), [['openssl', true, '3.0.11-1~deb12u2'], ['curl', false, '7.88.1-10+deb12u5']])
            assert.equal(report.rebootRequired, true)
            assert.equal(report.listsAgeSeconds, 2 * 86400)
            // not root on the test server: apt-get update through passwordless sudo
            const after = await vscode.commands.executeCommand<Report>('dari.packageUpdates', { profileId: HOST_ID, action: 'refresh' })
            assert.ok(srv.events.includes('pkg:refresh:sudo'), srv.events.join(' | '))
            assert.equal(after.updates.length, 2)
            const shown = vscode.commands.executeCommand('dari.packageUpdates', { profileId: HOST_ID })
            await waitFor('checked for the list', () => srv.events.filter(e => e === 'updates:check').length === 4)
            await new Promise(r => setTimeout(r, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('login history: report (who, last, failed SSH logins by address through sudo -n), the list opens', async () => {
            srv.events.length = 0
            type History = {
                sessions: { user: string, from: string, mine: boolean }[], recent: { user: string, system: boolean, status: string }[]
                failed: { source: string, viaSudo: boolean, attempts: number, sources: { ip: string, attempts: number, users: { name: string }[] }[] }
            }
            const h = await vscode.commands.executeCommand<History>('dari.loginHistory', { profileId: HOST_ID, action: 'report' })
            assert.deepEqual(h.sessions.map(s => [s.user, s.from, s.mine]), [['ops', '172.17.0.1', true]])
            assert.deepEqual(h.recent.map(r => [r.user, r.system, r.status]), [['ops', false, 'still logged in'], ['reboot', true, 'still running']])
            assert.deepEqual([h.failed.source, h.failed.viaSudo, h.failed.attempts], ['journal', true, 3])
            assert.deepEqual(h.failed.sources.map(s => [s.ip, s.attempts, s.users.map(u => u.name)]), [['203.0.113.9', 2, ['root']], ['198.51.100.4', 1, ['admin']]])
            const shown = vscode.commands.executeCommand('dari.loginHistory', { profileId: HOST_ID })
            await waitFor('read for the list', () => srv.events.filter(e => e === 'logins:read').length === 2)
            await new Promise(r => setTimeout(r, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('recent errors: report (journal through sudo -n, by unit / program / kernel, 1 hour), a group opens as text', async () => {
            srv.events.length = 0
            type Errors = {
                source: string, viaSudo: boolean, hours: number, total: number, kernel: { source: string }
                groups: { source: string, count: number, unit?: string, kernel: boolean, priority?: number, message: string, lines: string[] }[]
            }
            const r = await vscode.commands.executeCommand<Errors>('dari.recentErrors', { profileId: HOST_ID, action: 'report' })
            assert.deepEqual([r.source, r.viaSudo, r.hours, r.total, r.kernel.source], ['journal', true, 24, 4, 'journal'])
            assert.deepEqual(r.groups.map(g => [g.source, g.count, g.unit, g.kernel, g.priority, g.message]), [
                ['web.service', 2, 'web.service', false, 3, 'listen EADDRINUSE :8080'],
                ['backupd', 1, undefined, false, 2, 'backup aborted'],
                ['kernel', 1, undefined, true, 3, 'EXT4-fs error (device vda1): bad block'],
            ])
            assert.equal(r.groups[0].lines[0], '2026-11-15T16:11:40+0000 node[812]: cannot open /etc/web.conf')
            const hour = await vscode.commands.executeCommand<Errors>('dari.recentErrors', { profileId: HOST_ID, action: 'report', hours: 1 })
            assert.equal(hour.hours, 1)
            assert.ok(srv.events.includes('errors:read:1'), srv.events.join(' | '))
            const shown = vscode.commands.executeCommand('dari.recentErrors', { profileId: HOST_ID })
            await waitFor('read for the list', () => srv.events.filter(e => e === 'errors:read:24').length === 2)
            await new Promise(r => setTimeout(r, 300))
            await shown
            // the first group (web.service, most messages) opens with all its lines
            await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
            await waitFor('group opened as text', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output' &&
                vscode.window.activeTextEditor.document.getText().includes('listen EADDRINUSE :8080'))
            const text = vscode.window.activeTextEditor!.document.getText()
            assert.ok(text.includes('node[812]: cannot open /etc/web.conf'), text)
            assert.ok(!text.includes('backup aborted'), text)
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
        })

        await step('TLS certificates: ports through the SSH connection (SNI finds a second site), files through sudo -n, soonest first; the list opens', async () => {
            srv.events.length = 0
            const day = 86400000
            const now = Date.now()
            const ca = makeCert({ cn: 'E2E CA', notAfter: now + 3650 * day })
            const site = makeCert({ cn: 'e2e.example.test', altNames: ['e2e.example.test'], notAfter: now + 12 * day + 3600000, issuer: { cn: 'E2E CA', key: ca.key } })
            const old = makeCert({ cn: 'old.e2e.test', altNames: ['old.e2e.test'], notAfter: now - 3 * day + 3600000, issuer: { cn: 'E2E CA', key: ca.key } })
            const self = makeCert({ cn: 'self.e2e.test', notAfter: now + 400 * day + 3600000 })
            // "nginx on the server": the test server's direct-tcpip connects to this PC's 127.0.0.1
            const oldCtx = tls.createSecureContext({ key: old.key, cert: old.cert })
            const web = tls.createServer({ key: site.key, cert: site.cert, SNICallback: (name, cb) => cb(null, name === 'old.e2e.test' ? oldCtx : undefined) }, s => s.end())
            await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve))
            const webPort = (web.address() as { port: number }).port
            srv.listeningPorts.push(webPort)
            srv.certs.files['/etc/letsencrypt/live/e2e.example.test/cert.pem'] = site.cert
            srv.certs.files['/etc/nginx/certs/self.crt'] = self.cert
            srv.certs.serverNames.push('e2e.example.test', 'old.e2e.test')
            type Report = {
                certificates: { name: string, status: string, daysLeft: number, selfSigned: boolean, issuerName: string, locations: { kind: string, port?: number, serverName?: string, path?: string, viaSudo?: boolean }[] }[]
                ports: { method: string, tls: number[] }
            }
            try {
                const r = await vscode.commands.executeCommand<Report>('dari.tlsCertificates', { profileId: HOST_ID, action: 'report' })
                assert.ok(srv.events.includes('certs:discover') && srv.events.includes('certs:read:2'), srv.events.join(' | '))
                assert.ok(srv.events.includes(`tcpip:127.0.0.1:${webPort}`), 'the port was reached through the SSH connection')
                assert.equal(r.ports.method, 'forward')
                assert.deepEqual(r.ports.tls, [webPort])
                assert.deepEqual(r.certificates.map(c => [c.name, c.status, c.daysLeft, c.selfSigned]), [
                    ['old.e2e.test', 'expired', -3, false], ['e2e.example.test', 'warning', 12, false], ['self.e2e.test', 'ok', 400, true],
                ])
                assert.deepEqual(r.certificates[0].locations, [{ kind: 'port', port: webPort, serverName: 'old.e2e.test' }])
                assert.deepEqual(r.certificates[1].locations, [{ kind: 'port', port: webPort }, { kind: 'file', path: '/etc/letsencrypt/live/e2e.example.test/cert.pem', viaSudo: true }])
                assert.equal(r.certificates[1].issuerName, 'E2E CA')

                const shown = vscode.commands.executeCommand('dari.tlsCertificates', { profileId: HOST_ID })
                await waitFor('read for the list', () => srv.events.filter(e => e === 'certs:read:2').length === 2)
                await new Promise(r => setTimeout(r, 800))
                await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem') // the first: the expired one
                await waitFor('details opened', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output')
                const doc = vscode.window.activeTextEditor!.document
                assert.match(doc.getText(), /^# old\.e2e\.test/)
                assert.match(doc.getText(), /-----BEGIN CERTIFICATE-----/)
                assert.equal(doc.isDirty, false)
                await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
                await shown
            } finally {
                srv.listeningPorts.length = 0
                srv.certs.files = {}
                srv.certs.serverNames.length = 0
                web.close()
            }
        })

        await step('firewall: report (ufw through sudo -n, rules, listening but blocked, open with nothing listening), the list opens', async () => {
            srv.events.length = 0
            type Firewall = {
                kind: string, active: boolean, via: string, needsRoot: boolean, sshPort: number, defaults: { incoming: string }
                rules: { ports: string, from?: string, remove: string[] }[], findings: { kind: string, port: number }[]
            }
            const fw = await vscode.commands.executeCommand<Firewall>('dari.firewall', { profileId: HOST_ID, action: 'report' })
            assert.deepEqual([fw.kind, fw.active, fw.via, fw.needsRoot, fw.sshPort, fw.defaults.incoming], ['ufw', true, 'sudo', false, 22, 'deny'])
            assert.deepEqual(fw.rules.map(r => [r.ports, r.from ?? '', r.remove.join(' ')]), [['22', '', 'ufw delete 1'], ['443', '', 'ufw delete 2'], ['5432', '10.0.0.0/8', 'ufw delete 3']])
            assert.deepEqual(fw.findings.map(f => `${f.kind} ${f.port}`), ['blocked 8080', 'unused 443'])
            const shown = vscode.commands.executeCommand('dari.firewall', { profileId: HOST_ID })
            await waitFor('read for the list', () => srv.events.filter(e => e === 'firewall:read').length === 2)
            await new Promise(r => setTimeout(r, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('host keys: list, re-check a changed key, replace it (backup kept), forget; the manager opens', async () => {
            const khFile = process.env.DARI_TEST_KNOWN_HOSTS
            assert.ok(khFile, 'the E2E run uses its own known_hosts')
            const commands = await vscode.commands.getCommands(true)
            assert.ok(commands.includes('dari.manageHostKeys') && commands.includes('dari.forgetHostKey'))
            const blobOf = (pub: string) => (utils.parseKey(pub) as ParsedKey).getPublicSSH()
            const fingerprint = (b: Buffer) => 'SHA256:' + crypto.createHash('sha256').update(b).digest('base64').replace(/=+$/, '')
            const current = blobOf(srv.hostKeyPublic)
            const old = blobOf(keyPair().public)
            const original = `# e2e
[127.0.0.1]:${srv.port} ssh-ed25519 ${old.toString('base64')}
other.example ssh-ed25519 ${current.toString('base64')}
`
            fs.writeFileSync(khFile, original)
            type Item = { source: string, line: number, hosts: string, keyType: string, fingerprint: string, profiles: string[] }
            type Check = { status: string, current: { fingerprint: string }, stored: { fingerprint: string }[], replaced?: boolean, removed?: number, backup?: string }

            const all = await vscode.commands.executeCommand<Item[]>('dari.manageHostKeys', { action: 'list' })
            assert.deepEqual(all.map(i => [i.source, i.line, i.hosts, i.fingerprint]), [
                ['file', 2, `[127.0.0.1]:${srv.port}`, fingerprint(old)], ['file', 3, 'other.example', fingerprint(current)],
            ])
            assert.deepEqual(all[0].profiles, [HOST_ID, JUMP_TARGET_ID])
            assert.deepEqual(all[1].profiles, [])
            const mine = await vscode.commands.executeCommand<Item[]>('dari.manageHostKeys', { profileId: HOST_ID, action: 'list' })
            assert.equal(mine.length, 1)

            const changed = await vscode.commands.executeCommand<Check>('dari.manageHostKeys', { profileId: HOST_ID, action: 'recheck' })
            assert.equal(changed.status, 'changed')
            assert.equal(changed.current.fingerprint, fingerprint(current))
            assert.deepEqual(changed.stored.map(s => s.fingerprint), [fingerprint(old)])

            const replaced = await vscode.commands.executeCommand<Check>('dari.manageHostKeys', { profileId: HOST_ID, action: 'replace' })
            assert.deepEqual([replaced.status, replaced.replaced, replaced.removed, replaced.backup], ['changed', true, 1, `${khFile}.old`])
            assert.equal(fs.readFileSync(`${khFile}.old`, 'utf8'), original)
            assert.equal(fs.readFileSync(khFile, 'utf8'), `# e2e
other.example ssh-ed25519 ${current.toString('base64')}
[127.0.0.1]:${srv.port} ssh-ed25519 ${current.toString('base64')}
`)
            const known = await vscode.commands.executeCommand<Check>('dari.manageHostKeys', { profileId: HOST_ID, action: 'recheck' })
            assert.equal(known.status, 'known')

            const forgot = await vscode.commands.executeCommand<{ removed: number }>('dari.manageHostKeys', { profileId: HOST_ID, action: 'forget' })
            assert.equal(forgot.removed, 1)
            assert.deepEqual(await vscode.commands.executeCommand<Item[]>('dari.manageHostKeys', { profileId: HOST_ID, action: 'list' }), [])

            const shown = vscode.commands.executeCommand('dari.manageHostKeys')
            await new Promise(r => setTimeout(r, 500))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('network: report (ip -j, routes, systemd-resolved upstream), reachability from the server, the list opens', async () => {
            srv.events.length = 0
            type Net = {
                hostname: string, interfaceSource: string, interfaces: { name: string, mine: boolean, rxBytes: number, addresses: { address: string }[] }[]
                gateways: { gateway: string, family: number }[], dns: { stub: boolean, nameservers: string[], upstream: string[], search: string[] }, hosts: unknown[]
            }
            const n = await vscode.commands.executeCommand<Net>('dari.network', { profileId: HOST_ID, action: 'report' })
            assert.deepEqual([n.hostname, n.interfaceSource], ['e2e-box', 'ip -j'])
            assert.deepEqual(n.interfaces.map(i => [i.name, i.mine, i.rxBytes, i.addresses.map(a => a.address)]), [['ens3', true, 123456, ['10.0.0.5', '2001:db8::5']], ['lo', false, 100, ['127.0.0.1']]])
            assert.deepEqual(n.gateways.map(g => [g.family, g.gateway]), [[4, '10.0.0.1'], [6, 'fe80::1']])
            assert.deepEqual([n.dns.stub, n.dns.nameservers, n.dns.upstream, n.dns.search, n.hosts.length], [true, ['127.0.0.53'], ['10.0.0.2', '10.0.0.3'], ['corp.example'], 2])
            type Reach = { status: string, method: string, ms: number, addresses: string[], message?: string }
            const ok = await vscode.commands.executeCommand<Reach>('dari.network', { profileId: HOST_ID, action: 'reach', target: 'db.internal:5432' })
            assert.deepEqual([ok.status, ok.method, ok.ms, ok.addresses], ['open', 'bash', 12, ['10.0.0.20']])
            const closed = await vscode.commands.executeCommand<Reach>('dari.network', { profileId: HOST_ID, action: 'reach', target: 'closed.internal:5432' })
            assert.deepEqual([closed.status, closed.message], ['refused', 'Connection refused'])
            const unknown = await vscode.commands.executeCommand<Reach>('dari.network', { profileId: HOST_ID, action: 'reach', target: 'nosuch.invalid:80' })
            assert.equal(unknown.status, 'unresolved')
            assert.deepEqual(srv.events.filter(e => e.startsWith('reach:')), ['reach:db.internal', 'reach:closed.internal', 'reach:nosuch.invalid'])
            const shown = vscode.commands.executeCommand('dari.network', { profileId: HOST_ID })
            await waitFor('read for the list', () => srv.events.filter(e => e === 'net:read').length === 2)
            await new Promise(r => setTimeout(r, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('timers: report (list-timers columns, schedules, last result), run now / stop through sudo -n, unit files in a tab', async () => {
            srv.events.length = 0
            type Timers = {
                systemctl: string, uid: number
                timers: { unit: string, next?: string, left?: string, passed?: string, enabled: string, activates: string, schedules: string[], service?: { result: string, status?: number } }[]
            }
            const r = await vscode.commands.executeCommand<Timers>('dari.timers', { profileId: HOST_ID, action: 'report' })
            assert.deepEqual([r.systemctl, r.uid], ['systemctl', 1000])
            assert.deepEqual(r.timers.map(x => [x.unit, x.left, x.passed, x.enabled, x.activates, x.schedules.join(' | ')]), [
                ['broken.timer', '2h left', '3min ago', 'enabled', 'broken.service', 'OnBootSec=5min | OnUnitActiveSec=2h'],
                ['backup.timer', '5h left', '19h ago', 'enabled', 'backup.service', 'OnCalendar=*-*-* 03:00:00'],
                ['locked.timer', '1 day left', undefined, 'enabled', 'locked.service', 'OnCalendar=*-*-* 00:00:00'],
                ['spare.timer', undefined, undefined, 'disabled', 'spare.service', 'OnCalendar=Mon *-*-* 00:00:00'],
            ])
            assert.deepEqual([r.timers[0].service?.result, r.timers[0].service?.status], ['exit-code', 2])
            assert.deepEqual(srv.events.filter(e => e.startsWith('timers:')), ['timers:list'], 'plain systemctl lists without sudo')

            // not root on the test server: changes go through sudo -n, without a confirmation (direct call)
            type Change = { ok: boolean, problem?: string, message?: string }
            const ran = await vscode.commands.executeCommand<Change>('dari.timers', { profileId: HOST_ID, timer: 'backup', action: 'run' })
            assert.deepEqual(ran, { ok: true })
            const stopped = await vscode.commands.executeCommand<Change>('dari.timers', { profileId: HOST_ID, timer: 'backup.timer', action: 'stop' })
            assert.deepEqual(stopped, { ok: true })
            const failed = await vscode.commands.executeCommand<Change>('dari.timers', { profileId: HOST_ID, timer: 'broken', action: 'run' })
            assert.deepEqual([failed.ok, failed.problem], [false, 'failed'])
            assert.match(failed.message!, /control process exited with error code/)
            const locked = await vscode.commands.executeCommand<Change>('dari.timers', { profileId: HOST_ID, timer: 'locked', action: 'disable' })
            assert.deepEqual(locked, { ok: false, problem: 'password' }, 'sudo wants a password: a terminal is offered')
            assert.deepEqual(srv.events.filter(e => e.startsWith('systemctl:')), [
                'systemctl:sudo:start:backup.service', 'systemctl:sudo:stop:backup.timer', 'systemctl:sudo:start:broken.service', 'systemctl:sudo:disable:locked.timer',
            ])

            const text = await vscode.commands.executeCommand<string>('dari.timers', { profileId: HOST_ID, timer: 'backup', action: 'cat' })
            assert.match(text, /OnCalendar=\*-\*-\* 03:00:00/)
            assert.ok(srv.events.includes('systemctl:cat:backup.timer,backup.service'), 'the timer and its service')
            const editor = vscode.window.activeTextEditor
            assert.equal(editor?.document.uri.scheme, 'dari-output')
            assert.equal(editor?.document.languageId, 'ini')
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')

            await vscode.commands.executeCommand('dari.timers', { profileId: HOST_ID, timer: 'backup', action: 'journal' })
            const journal = () => vscode.window.terminals.find(term => term.name === 'journal backup (E2E)')
            await waitFor('journal terminal', () => !!journal())
            await waitFor('journalctl on the server', () => srv.events.includes('journal:backup.service'))
            journal()!.sendText('\x03', false)
            await waitFor('journalctl stopped', () => srv.events.includes('journal:closed'))
            journal()!.dispose()
            assert.ok(!srv.events.some(e => e.includes('spare')), 'other timers were not touched')

            const shown = vscode.commands.executeCommand('dari.timers', { profileId: HOST_ID })
            await waitFor('listed for the picker', () => srv.events.filter(e => e === 'timers:list').length === 8)
            await new Promise(res => setTimeout(res, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
            await vscode.commands.executeCommand('notifications.clearAll')
        })

        await step('user accounts: report (people, sudo rules, shadow state, keys through sudo -n), the list opens, an account opens as text', async () => {
            srv.events.length = 0
            type Accounts = {
                user: string, access: string, shadowRead: boolean, sudoersRead: boolean, keysAsRoot: boolean, adminGroups: string[]
                accounts: {
                    name: string, person: boolean, current: boolean, directory: boolean, loginShell: boolean, groups: string[]
                    sudo?: { known: boolean, all: boolean, nopasswd: boolean, groups: string[] }, password?: { state: string }
                    lastLogin?: { from: string, source: string }, keys?: { count: number } | 'denied'
                }[]
            }
            const r = await vscode.commands.executeCommand<Accounts>('dari.userAccounts', { profileId: HOST_ID, action: 'report' })
            assert.deepEqual([r.user, r.access, r.shadowRead, r.sudoersRead, r.keysAsRoot, r.adminGroups], ['tester', 'sudo', true, true, true, ['sudo']])
            const by = new Map(r.accounts.map(a => [a.name, a]))
            assert.deepEqual(r.accounts.filter(a => a.person).map(a => a.name), ['root', 'tester', 'alice', 'locked', 'ldapuser'])
            assert.deepEqual(r.accounts.filter(a => !a.person && a.loginShell).map(a => a.name), ['postgres'])
            const tester = by.get('tester')!
            assert.deepEqual([tester.current, tester.sudo?.all, tester.sudo?.nopasswd, tester.keys], [true, true, true, { count: 1, fingerprints: ['256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM tester@pc (ED25519)'] }])
            assert.deepEqual([by.get('alice')!.sudo?.groups, by.get('alice')!.lastLogin?.from, by.get('alice')!.lastLogin?.source], [['sudo'], '172.17.0.1', 'lastlog'])
            assert.deepEqual([by.get('locked')!.password?.state, by.get('locked')!.sudo], ['locked', undefined])
            assert.deepEqual([by.get('ldapuser')!.directory, by.get('ldapuser')!.groups], [true, ['users']])
            const shown = vscode.commands.executeCommand('dari.userAccounts', { profileId: HOST_ID })
            await waitFor('read for the list', () => srv.events.filter(e => e === 'accounts:read').length === 2)
            await new Promise(r => setTimeout(r, 300))
            await shown
            // the first person (root) opens as text
            await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
            await waitFor('account opened as text', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output' &&
                vscode.window.activeTextEditor.document.getText().startsWith('# root'))
            const text = vscode.window.activeTextEditor!.document.getText()
            assert.ok(text.includes('`root\tALL=(ALL:ALL) ALL` — /etc/sudoers'), text)
            // root has no password here: no "lock", but a command to set one (the extension runs none of them)
            assert.ok(text.includes("`sudo passwd 'root'`") && !text.includes('usermod -L'), text)
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
        })

        await step('authorized keys: list (key in use, options, broken line), add, refuse risky removals, remove, changed file, another account', async () => {
            type Line = { kind: string, line: number, fingerprint?: string, comment?: string, options?: { name: string, value?: string }[], inUse?: boolean, error?: string }
            type Report = {
                user: string, target: string, readOnly: boolean, via: string, keyInUse?: string, authMethod?: string
                files: { name: string, state: string, text: string, lines: Line[] }[], sshd: { passwordLogin: string }
            }
            const fp = (pub: string) => 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(pub.trim().split(/\s+/)[1], 'base64')).digest('base64').replace(/=+$/, '')
            const mine = srv.clientKey.public.trim().split(/\s+/).slice(0, 2).join(' ')
            const other = keyPair().public.trim().split(/\s+/).slice(0, 2).join(' ')
            const files = srv.authKeys.files.tester
            files.authorized_keys = `# laptop\n${mine} me@laptop\n\nfrom="10.0.0.0/8,192.168.0.0/16",no-pty ${other} ci\nssh-ed25519 AAAA-broken\n`
            srv.events.length = 0
            const call = <T>(args: object) => vscode.commands.executeCommand<T>('dari.authorizedKeys', { profileId: HOST_ID, ...args })

            const r = await call<Report>({ action: 'report' })
            assert.deepEqual([r.user, r.target, r.readOnly, r.authMethod, r.keyInUse, r.sshd.passwordLogin], ['tester', 'tester', false, 'publickey', fp(mine), 'no'])
            const lines = r.files[0].lines
            assert.deepEqual(lines.map(l => l.kind), ['comment', 'key', 'blank', 'key', 'invalid'])
            assert.deepEqual([lines[1].inUse, lines[1].comment, lines[3].inUse, lines[3].fingerprint], [true, 'me@laptop', undefined, fp(other)])
            assert.deepEqual(lines[3].options, [{ name: 'from', value: '10.0.0.0/8,192.168.0.0/16' }, { name: 'no-pty' }])
            assert.match(lines[4].error ?? '', /base64/)
            assert.deepEqual(r.files.map(f => `${f.name}:${f.state}`), ['authorized_keys:ok', 'authorized_keys2:missing'])

            // add: a new key once, the second time it is already there (nothing written)
            const added = keyPair().public.trim().split(/\s+/).slice(0, 2).join(' ') + ' new@pc'
            const before = files.authorized_keys
            assert.deepEqual(await call({ action: 'add', key: `restrict ${added}\n` }), { added: [fp(added)], skipped: [] })
            assert.equal(files.authorized_keys, `${before}restrict ${added}\n`)
            assert.equal(files['authorized_keys.dari-bak'], before)
            assert.deepEqual(await call({ action: 'add', key: added }), { added: [], skipped: [fp(added)] })
            assert.equal(srv.events.filter(e => e.startsWith('authkeys:write')).length, 1)
            assert.equal(await call({ action: 'add', key: 'not a key' }), undefined, 'refused with an error')

            // the key this connection uses: only with force (password login is off)
            const risky = await call<{ refused: string, check: { inUse: boolean } }>({ action: 'remove', fingerprint: fp(mine) })
            assert.deepEqual([risky.refused, risky.check.inUse], ['risky', true])
            assert.ok(files.authorized_keys.includes(mine))
            // another key; the broken line by its number
            assert.deepEqual(await call({ action: 'remove', fingerprint: fp(other) }), { removed: 1, backup: '/home/tester/.ssh/authorized_keys.dari-bak' })
            assert.ok(!files.authorized_keys.includes(other))
            assert.deepEqual(await call({ action: 'remove', line: 4 }), { removed: 1, backup: '/home/tester/.ssh/authorized_keys.dari-bak' })
            assert.equal(files.authorized_keys, `# laptop\n${mine} me@laptop\n\nrestrict ${added}\n`)

            // someone else writes the file between reading and writing: nothing is overwritten
            const theirs = `${files.authorized_keys}# added by someone else\n`
            srv.authKeys.changeBeforeWrite = theirs
            assert.equal(await call({ action: 'remove', fingerprint: fp(added) }), undefined)
            assert.equal(files.authorized_keys, theirs)
            assert.ok(srv.events.includes('authkeys:write:changed'))
            await vscode.commands.executeCommand('notifications.clearAll')

            // the last key, which this connection uses, with password login off: refused even with force
            files.authorized_keys = `${mine} me@laptop\n`
            const last = await call<{ refused: string }>({ action: 'remove', fingerprint: fp(mine), force: true })
            assert.equal(last.refused, 'lastKey')
            assert.equal(files.authorized_keys, `${mine} me@laptop\n`)

            // another account through sudo -n: shown, never changed; an unknown account
            srv.authKeys.files.alice = { authorized_keys: `${other} alice@home\n` }
            const alice = await call<Report>({ action: 'report', user: 'alice' })
            assert.deepEqual([alice.target, alice.readOnly, alice.via, alice.files[0].lines[0].fingerprint], ['alice', true, 'sudo', fp(other)])
            const writes = srv.events.filter(e => e.startsWith('authkeys:write')).length
            assert.equal(await call({ action: 'remove', user: 'alice', fingerprint: fp(other) }), undefined)
            assert.equal(srv.events.filter(e => e.startsWith('authkeys:write')).length, writes)
            assert.equal(await call({ action: 'report', user: 'zed' }), undefined)
            await vscode.commands.executeCommand('notifications.clearAll')

            // open as text, then the list
            await call({ action: 'open' })
            await waitFor('file opened', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output' &&
                vscode.window.activeTextEditor.document.getText() === files.authorized_keys)
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
            srv.events.length = 0
            const shown = call({})
            await waitFor('read for the list', () => srv.events.includes('authkeys:read:tester'))
            await new Promise(res => setTimeout(res, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('web server: report (nginx -T sites, Apache vhosts), test, reload only after a passing test, site enable / disable, config file, logs through sudo', async () => {
            srv.events.length = 0
            type Site = { file: string, line: number, names: string[], listen: string[], loaded: boolean, site?: string, proxyPass: string[], sslCertificate?: string }
            type Report = { uid: number, systemd: boolean, servers: { kind: string, version: string, state: string, test: string, source: string, sites: Site[], available: { name: string, enabled: boolean }[] }[] }
            type Result = { ok: boolean, problem?: string, message?: string, reloaded: boolean, steps: { name: string, code: number, output: string }[] }
            const call = <T>(args: object) => vscode.commands.executeCommand<T>('dari.webServer', { profileId: HOST_ID, ...args })

            const r = await call<Report>({ action: 'report' })
            assert.deepEqual([r.uid, r.systemd, r.servers.map(s => [s.kind, s.version, s.state, s.test, s.source])], [1000, true, [
                ['nginx', 'nginx/1.22.1', 'active', 'ok', 'dump'], ['apache', 'Apache/2.4.71 (Debian)', 'active', 'ok', 'dump'],
            ]])
            const nginx = r.servers[0]
            assert.deepEqual(nginx.sites.map(s => [s.loaded, s.names[0], `${s.file}:${s.line}`]), [
                [true, 'localhost', '/etc/nginx/conf.d/status.conf:1'],
                [true, 'app.example.test', '/etc/nginx/sites-enabled/app.example.test:2'],
                [true, 'app.example.test', '/etc/nginx/sites-enabled/app.example.test:14'],
                [true, '_', '/etc/nginx/sites-enabled/default:21'],
                [false, 'static.example.test', '/etc/nginx/sites-available/static.example.test:1'],
            ])
            assert.deepEqual([nginx.sites[2].proxyPass, nginx.sites[2].sslCertificate], [['http://127.0.0.1:4000/'], '/etc/ssl/certs/ssl-cert-snakeoil.pem'])
            assert.deepEqual(r.servers[1].available.map(a => [a.name, a.enabled]), [['000-default.conf', true], ['blog.conf', true], ['default-ssl.conf', false]])

            // both servers: a call without a site has to say which
            assert.equal(await call({ action: 'test' }), undefined, 'both nginx and Apache: the error is shown, nothing runs')
            assert.ok(!srv.events.some(e => e.startsWith('web:test')))
            const tested = await call<Result>({ action: 'test', server: 'nginx' })
            assert.deepEqual([tested.ok, tested.steps.map(s => s.name)], [true, ['test']])
            await waitFor('test output tab', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output'
                && /test is successful/.test(vscode.window.activeTextEditor.document.getText()))
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')

            srv.events.length = 0
            const reloaded = await call<Result>({ action: 'reload', server: 'nginx' })
            assert.deepEqual([reloaded.ok, reloaded.reloaded], [true, true])
            assert.deepEqual(srv.events.filter(e => e.startsWith('web:') && e !== 'web:report'), ['web:test:/usr/sbin/nginx -t', 'web:reload:systemctl reload nginx'])

            // a broken config: the test fails, nothing is reloaded, the output is in a tab
            srv.web.broken = true
            srv.events.length = 0
            const refused = await call<Result>({ action: 'reload', server: 'apache' })
            assert.deepEqual([refused.ok, refused.problem, refused.reloaded], [false, 'test', false])
            assert.match(refused.message!, /Invalid command 'SSLEngine'/)
            assert.deepEqual(srv.events.filter(e => e.startsWith('web:') && e !== 'web:report'), ['web:test:/usr/sbin/apache2ctl configtest'])
            await waitFor('failed test tab', () => /SSLEngine/.test(vscode.window.activeTextEditor?.document.getText() ?? ''))
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')
            srv.web.broken = false

            // Debian sites: the link, then a test; a reload only when asked
            srv.events.length = 0
            const enabled = await call<Result>({ action: 'enable', site: 'static.example.test' })
            assert.deepEqual([enabled.ok, enabled.reloaded, enabled.steps.map(s => s.name)], [true, false, ['enable', 'test']])
            const disabled = await call<Result>({ action: 'disable', site: 'blog', reload: true })
            assert.deepEqual([disabled.ok, disabled.reloaded, disabled.steps.map(s => s.name)], [true, true, ['disable', 'test', 'test', 'reload']])
            assert.deepEqual(srv.events.filter(e => e.startsWith('web:') && e !== 'web:report'), [
                'web:enable:ln -s /etc/nginx/sites-available/static.example.test /etc/nginx/sites-enabled/static.example.test', 'web:test:/usr/sbin/nginx -t',
                'web:disable:a2dissite -q blog', 'web:test:/usr/sbin/apache2ctl configtest', 'web:test:/usr/sbin/apache2ctl configtest', 'web:reload:systemctl reload apache2',
            ])
            assert.equal(await call({ action: 'enable', site: 'app.example.test', server: 'apache' }), undefined, 'no such Apache site')
            await vscode.commands.executeCommand('notifications.clearAll')

            // sudo wants a password: nothing changes, a terminal is offered
            srv.web.password = true
            const locked = await call<Result>({ action: 'reload', server: 'nginx' })
            assert.deepEqual([locked.ok, locked.problem, locked.reloaded], [false, 'password', false])
            srv.web.password = false
            await vscode.commands.executeCommand('notifications.clearAll')

            // the config file opens at the server block (sftp://, editable)
            const conf = path.join(srv.root, 'etc', 'nginx', 'sites-enabled')
            fs.mkdirSync(conf, { recursive: true })
            fs.writeFileSync(path.join(conf, 'app.example.test'), '# app\nserver {\n    listen 80;\n}\n\nserver {\n    listen 443 ssl;\n}\n')
            const uri = await call<string>({ action: 'open', site: 'app.example.test' })
            assert.equal(uri, `sftp://${HOST_ID}/etc/nginx/sites-enabled/app.example.test`)
            await waitFor('config file', () => vscode.window.activeTextEditor?.document.uri.toString() === uri)
            assert.deepEqual([vscode.window.activeTextEditor!.selection.active.line, vscode.window.activeTextEditor!.document.isUntitled], [1, false])
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor')

            // a root-only log: tail -F through sudo -n in a terminal
            srv.events.length = 0
            const log = await call<{ path: string, how: string }>({ action: 'logs', site: 'blog.conf' })
            assert.deepEqual(log, { path: '/var/log/apache2/blog-access.log', how: 'sudo' })
            const term = () => vscode.window.terminals.find(x => x.name === 'tail blog-access.log (E2E)')
            await waitFor('log terminal', () => !!term())
            await waitFor('tail through sudo', () => srv.events.includes('tail:start:sudo'))
            term()!.sendText('\x03', false)
            await waitFor('tail stopped', () => srv.events.includes('tail:closed'))
            term()!.dispose()
            const missing = await call<{ how: string }>({ action: 'logs', server: 'nginx', log: '/var/log/nginx/nope.log' })
            assert.equal(missing.how, 'missing')

            const shown = call({})
            await waitFor('read for the list', () => srv.events.filter(e => e === 'web:report').length === 3)
            await new Promise(res => setTimeout(res, 300))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('archive transfer: a folder downloads and uploads as one tar stream (fake tar), compared with file-by-file SFTP', async () => {
            type Summary = { files: number, symlinks: number, transferred: number, seconds: number, target: string }
            const count = 1000
            makeSmallFiles(local('/home/tarproj'), count)
            fs.mkdirSync(local('/home/tarproj/node_modules/dep'), { recursive: true })
            fs.writeFileSync(local('/home/tarproj/node_modules/dep/index.js'), 'x')
            const downTo = path.join(tmp, 'tar-down')
            fs.mkdirSync(downTo)
            srv.events.length = 0
            const down = await vscode.commands.executeCommand<Summary>('dari.downloadArchive', uri('/home/tarproj'), undefined, { to: downTo, exclude: ['node_modules'] })
            assert.ok(srv.events.includes('tar:create:/home:tarproj:gz:node_modules'), srv.events.join(' '))
            assert.equal(down.files, count)
            const expected = snapshot(local('/home/tarproj'))
            expected.delete('node_modules')
            expected.delete('node_modules/dep')
            expected.delete('node_modules/dep/index.js')
            assert.deepEqual(snapshot(path.join(downTo, 'tarproj')), expected)
            let t0 = Date.now()
            await vscode.workspace.fs.copy(uri('/home/tarproj'), vscode.Uri.file(path.join(tmp, 'sftp-down', 'tarproj')))
            const sftpDown = Date.now() - t0

            const upFrom = path.join(downTo, 'tarproj')
            const up = await vscode.commands.executeCommand<Summary>('dari.uploadArchive', vscode.Uri.file(upFrom), undefined, { host: HOST_ID, remote: '/home/uploaded', exclude: [] })
            assert.equal(up.files, count)
            assert.equal(up.target, '/home/uploaded/tarproj')
            assert.deepEqual(snapshot(local('/home/uploaded/tarproj')), expected)
            // the explorer sees the new folder right away (cached listing dropped)
            assert.ok((await vscode.workspace.fs.readDirectory(uri('/home/uploaded'))).some(([n]) => n === 'tarproj'))
            t0 = Date.now()
            await vscode.workspace.fs.copy(vscode.Uri.file(upFrom), uri('/home/sftp-uploaded'))
            const sftpUp = Date.now() - t0
            console.log(`    (${count} files: archive download ${Math.round(down.seconds * 1000)} ms vs SFTP ${sftpDown} ms; archive upload ${Math.round(up.seconds * 1000)} ms vs SFTP ${sftpUp} ms)`)
        })

        await step('compare across hosts: file diff of two hosts, folder differences (size, content by hash, only on one side), all hosts report', async () => {
            const commands = await vscode.commands.getCommands(true)
            assert.ok(commands.includes('dari.compareWithHost') && commands.includes('dari.compareOnAllHosts'))
            srv.events.length = 0
            // E2E and "Behind bastion" are two hosts serving the same files: /hostdiff/a stands for web1, /hostdiff/b for web2
            const put = (p: string, text: string, mtime: number): void => {
                fs.mkdirSync(path.dirname(local(p)), { recursive: true })
                fs.writeFileSync(local(p), text)
                fs.utimesSync(local(p), mtime, mtime)
            }
            put('/hostdiff/a/nginx.conf', 'worker_processes 2;\n', 1700000000)
            put('/hostdiff/b/nginx.conf', 'worker_processes 4;\n', 1700000100)
            put('/hostdiff/a/bigger.conf', 'a\n', 1700000000)
            put('/hostdiff/b/bigger.conf', 'a longer line\n', 1700000000)
            put('/hostdiff/a/same.conf', 'same\n', 1700000000)
            put('/hostdiff/b/same.conf', 'same\n', 1700000000)
            put('/hostdiff/a/conf.d/touched.conf', 'touched\n', 1700000000)
            put('/hostdiff/b/conf.d/touched.conf', 'touched\n', 1700000999)
            put('/hostdiff/a/only-a.txt', 'a', 1700000000)
            put('/hostdiff/b/conf.d/only-b.conf', 'b', 1700000000)
            put('/hostdiff/a/.git/HEAD', 'ref: x', 1700000000)

            type Folder = {
                kind: string, changed: { path: string, reason: string }[], onlyA: { path: string }[], onlyB: { path: string }[], unknown: unknown[]
                identical: number, identicalBySizeTime: number, hashed: number, tool: string, truncated: boolean, deep: boolean
            }
            const args = { hostA: HOST_ID, pathA: '/hostdiff/a', hostB: JUMP_TARGET_ID, pathB: '/hostdiff/b' }
            const r = await vscode.commands.executeCommand<Folder>('dari.compareWithHost', { ...args, action: 'report' })
            assert.equal(r.kind, 'folder')
            assert.deepEqual(r.changed.map(e => `${e.path}:${e.reason}`), ['bigger.conf:size', 'nginx.conf:content'])
            assert.deepEqual(r.onlyA.map(e => e.path), ['only-a.txt'], '.git is excluded')
            assert.deepEqual(r.onlyB.map(e => e.path), ['conf.d/only-b.conf'])
            assert.deepEqual([r.identical, r.identicalBySizeTime, r.hashed, r.tool, r.unknown.length, r.truncated, r.deep], [2, 1, 2, 'sha256sum', 0, false, false])
            assert.deepEqual(srv.events.filter(e => e.startsWith('hostdiff:')).sort(),
                ['hostdiff:hash:/hostdiff/a', 'hostdiff:hash:/hostdiff/b', 'hostdiff:list:/hostdiff/a', 'hostdiff:list:/hostdiff/b'])

            // one file: hashes on both servers
            type File = { kind: string, same: boolean, tool: string, a: { size: number }, b: { size: number } }
            const f = await vscode.commands.executeCommand<File>('dari.compareWithHost', { ...args, pathA: '/hostdiff/a/same.conf', pathB: '/hostdiff/b/same.conf', action: 'report' })
            assert.deepEqual([f.kind, f.same, f.tool, f.a.size], ['file', true, 'sha256sum', 5])
            const g = await vscode.commands.executeCommand<File>('dari.compareWithHost', { ...args, pathA: '/hostdiff/a/nginx.conf', pathB: '/hostdiff/b/nginx.conf', action: 'report' })
            assert.equal(g.same, false)

            // the file diff opens with both sftp:// URIs
            await vscode.commands.executeCommand('workbench.action.closeAllEditors')
            await vscode.commands.executeCommand('dari.compareWithHost', { ...args, pathA: '/hostdiff/a/nginx.conf', pathB: '/hostdiff/b/nginx.conf' })
            await waitFor('diff editor', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff)
            const tab = vscode.window.tabGroups.activeTabGroup.activeTab!
            const input = tab.input as vscode.TabInputTextDiff
            assert.equal(input.original.toString(), `sftp://${HOST_ID}/hostdiff/a/nginx.conf`)
            assert.equal(input.modified.toString(), `sftp://${JUMP_TARGET_ID}/hostdiff/b/nginx.conf`)
            assert.equal(tab.label, 'nginx.conf (E2E) ↔ nginx.conf (Behind bastion)')
            await vscode.commands.executeCommand('workbench.action.closeAllEditors')

            // the folder list opens; its first entry opens the report as text
            const shown = await vscode.commands.executeCommand<Folder>('dari.compareWithHost', args)
            assert.equal(shown.changed.length, 2)
            await new Promise(res => setTimeout(res, 300))
            await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
            await waitFor('report opened', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output')
            const text = vscode.window.activeTextEditor!.document.getText()
            assert.ok(text.includes(`- nginx.conf  — ${vscode.l10n.t('content differs (same size)')}`), text)
            assert.ok(text.includes(`## ${vscode.l10n.t('Only on {0}', 'Behind bastion')} (1)\n- conf.d/only-b.conf`), text)
            await vscode.commands.executeCommand('workbench.action.closeAllEditors')

            // the same file on many hosts: grouped by hash
            type Groups = { tool: string, groups: { hosts: string[] }[], missing: string[], problems: unknown[] }
            const all = await vscode.commands.executeCommand<Groups>('dari.compareOnAllHosts', { host: HOST_ID, path: '/hostdiff/a/nginx.conf', hosts: [JUMP_TARGET_ID], action: 'report' })
            assert.deepEqual([all.tool, all.groups.map(x => x.hosts), all.missing, all.problems], ['sha256sum', [['E2E', 'Behind bastion']], [], []])
            const none = await vscode.commands.executeCommand<Groups>('dari.compareOnAllHosts', { host: HOST_ID, path: '/hostdiff/nope.conf', hosts: [JUMP_TARGET_ID], action: 'report' })
            assert.deepEqual(none.missing, ['E2E', 'Behind bastion'])
        })

        await step('export hosts to SSH config: a managed block in a file, re-export replaces only that block, the importer skips it', async () => {
            const file = path.join(tmp, 'ssh_config')
            const mine = '# my own host\r\nHost other\r\n    HostName other.example\r\n'
            fs.writeFileSync(file, mine)
            type Result = { hosts: { id: string, alias: string, addedAsJump: boolean }[], file: string, backup?: string, replaced: boolean }
            const first = await vscode.commands.executeCommand<Result>('dari.exportSshConfig', { hosts: [JUMP_TARGET_ID], destination: 'file', file })
            // the jump host comes along so ProxyJump resolves
            assert.deepEqual(first.hosts.map(h => [h.id, h.alias, h.addedAsJump]), [[JUMP_TARGET_ID, 'behind-bastion', false], [HOST_ID, 'e2e', true]])
            assert.equal(first.replaced, false)
            assert.equal(fs.readFileSync(first.backup!, 'utf8'), mine)
            const text1 = fs.readFileSync(file, 'utf8')
            assert.ok(text1.startsWith('# >>> Dari SSH >>>\r\n') && text1.endsWith(`# <<< Dari SSH <<<\r\n\r\n${mine}`), text1)
            assert.ok(text1.includes(`Host behind-bastion\r\n    HostName 127.0.0.1\r\n    Port ${srv.port}\r\n    User key\r\n`), text1)
            assert.ok(text1.includes('    ProxyJump e2e\r\n') && text1.includes('Host e2e\r\n'), text1)
            assert.doesNotMatch(text1.replace(/\r\n/g, ''), /\n/, 'CRLF kept')

            const second = await vscode.commands.executeCommand<Result>('dari.exportSshConfig', { hosts: [HOST_ID], destination: 'file', file })
            assert.equal(second.replaced, true)
            const text2 = fs.readFileSync(file, 'utf8')
            assert.equal(text2.split('# >>> Dari SSH >>>').length, 2, 'one block')
            assert.ok(!text2.includes('behind-bastion') && text2.includes('Host e2e\r\n'), text2)
            assert.ok(text2.endsWith(`# <<< Dari SSH <<<\r\n\r\n${mine}`), text2)

            // Read as ~/.ssh/config: only the user's own host is listed, not the exported copies
            const cfg = vscode.workspace.getConfiguration('dari')
            await cfg.update('sshConfigPath', file, vscode.ConfigurationTarget.Global)
            await cfg.update('importSshConfig', true, vscode.ConfigurationTarget.Global)
            try {
                await waitFor('~/.ssh/config host listed', () => api!.hostTreeItem(sshConfigHostId('other')) !== undefined)
                assert.equal(api!.hostTreeItem(sshConfigHostId('e2e')), undefined)
            } finally {
                await cfg.update('importSshConfig', false, vscode.ConfigurationTarget.Global)
                await cfg.update('sshConfigPath', undefined, vscode.ConfigurationTarget.Global)
            }
        })

        await step('import hosts from an Ansible INI inventory and a CSV into a group; re-import skips duplicates, update refreshes them', async () => {
            type Result = {
                format: string, added: { id: string, name: string, host: string, port: number, user?: string, group?: string }[],
                updated: string[], skipped: { name: string, reason: string }[], problems: { line?: number, message: string }[], summary: string
            }
            const hosts = vscode.workspace.getConfiguration('dari').get<object[]>('hosts') ?? []
            const ini = path.join(tmp, 'inventory.ini')
            fs.writeFileSync(ini, [
                '[web]',
                'web[1:2].example.test ansible_user=deploy',
                '[db]',
                'db1 ansible_host=10.9.0.1 ansible_port=2222 ansible_password=e2e-secret-pw',
                'local ansible_connection=local',
                '[prod:children]',
                'web',
                'db',
                '[prod:vars]',
                'ansible_ssh_common_args=\'-o ProxyJump=bastion.example.test\'',
                'novalue',
                '',
            ].join('\n'))
            const csv = path.join(tmp, 'hosts.csv')
            fs.writeFileSync(csv, '\uFEFFname;host;port;user;group;password\r\nCSV one;10.9.1.1;;admin;Lab;e2e-csv-pw\r\n"CSV; two";10.9.1.2;2200;;;\r\nweb1 again;web1.example.test;22;deploy;;\r\n')
            try {
                const first = await vscode.commands.executeCommand<Result>('dari.importInventory', { file: ini, group: 'Imported' })
                assert.equal(first.format, 'ini')
                assert.deepEqual(first.added.map(a => [a.name, a.host, a.port, a.user, a.group]), [
                    ['web1.example.test', 'web1.example.test', 22, 'deploy', 'Imported/prod/web'],
                    ['web2.example.test', 'web2.example.test', 22, 'deploy', 'Imported/prod/web'],
                    ['db1', '10.9.0.1', 2222, undefined, 'Imported/prod/db'],
                ])
                assert.deepEqual(first.skipped.map(s => s.name), ['local'])
                assert.deepEqual(first.problems.map(p => p.line), [11])
                assert.match(first.summary, /ansible_password/)
                for (const a of first.added) {
                    await waitFor(`${a.name} in the host list`, () => !!api!.hostTreeItem(a.id))
                }
                const saved = vscode.workspace.getConfiguration('dari').get<Record<string, unknown>[]>('hosts') ?? []
                const db1 = saved.find(h => h.id === first.added[2].id)!
                assert.deepEqual([db1.jumpHost, db1.port, db1.password], ['bastion.example.test', 2222, undefined])
                assert.ok(!JSON.stringify(saved).includes('e2e-secret-pw') && !first.summary.includes('e2e-secret-pw'))

                const again = await vscode.commands.executeCommand<Result>('dari.importInventory', { file: ini, group: 'Imported' })
                assert.deepEqual(again.added, [])
                assert.deepEqual(again.skipped.map(s => [s.name, s.reason]), [
                    ['web1.example.test', vscode.l10n.t('already in the host list')],
                    ['web2.example.test', vscode.l10n.t('already in the host list')],
                    ['db1', vscode.l10n.t('already in the host list')],
                    ['local', vscode.l10n.t('ansible_connection={0} (not SSH)', 'local')],
                ])

                const fromCsv = await vscode.commands.executeCommand<Result>('dari.importInventory', { file: csv, group: 'Imported' })
                assert.equal(fromCsv.format, 'csv')
                assert.deepEqual(fromCsv.added.map(a => [a.name, a.host, a.port, a.user, a.group]), [
                    ['CSV one', '10.9.1.1', 22, 'admin', 'Imported/Lab'],
                    ['CSV; two', '10.9.1.2', 2200, undefined, 'Imported'],
                ])
                assert.deepEqual(fromCsv.skipped.map(s => s.name), ['web1 again'])
                assert.ok(!JSON.stringify(vscode.workspace.getConfiguration('dari').get('hosts')).includes('e2e-csv-pw'))

                // Update: the jump host changes in the inventory, the host keeps its name, group and id
                fs.writeFileSync(ini, '[web]\nweb1.example.test ansible_user=deploy ansible_ssh_common_args="-J gw.example.test"\n')
                const updated = await vscode.commands.executeCommand<Result>('dari.importInventory', { file: ini, duplicates: 'update' })
                assert.deepEqual(updated.updated, [first.added[0].id])
                await waitFor('updated jump host', () => api!.hostTreeItem(first.added[0].id) !== undefined
                    && (vscode.workspace.getConfiguration('dari').get<Record<string, unknown>[]>('hosts') ?? []).find(h => h.id === first.added[0].id)?.jumpHost === 'gw.example.test')
                const web1 = (vscode.workspace.getConfiguration('dari').get<Record<string, unknown>[]>('hosts') ?? []).find(h => h.id === first.added[0].id)!
                assert.deepEqual([web1.name, web1.group], ['web1.example.test', 'Imported/prod/web'])
            } finally {
                await config.update('hosts', hosts, vscode.ConfigurationTarget.Global)
            }
        })

        await step('host groups: a new group stays listed while empty, gets sub-groups and a new name, a host moving in makes it normal, deleting moves hosts up (UI-40)', async () => {
            const hosts = vscode.workspace.getConfiguration('dari').get<object[]>('hosts') ?? []
            const savedBefore = vscode.workspace.getConfiguration('dari').inspect<string[]>('hostGroups')?.globalValue
            const run = <T>(id: string, args: object) => vscode.commands.executeCommand<T>(`dari.${id}`, args)
            const saved = () => vscode.workspace.getConfiguration('dari').get<string[]>('hostGroups') ?? []
            const row = (p: string) => api!.hostTreeGroups!().find(g => g.path === p)?.item
            const groupOf = (id: string) => (vscode.workspace.getConfiguration('dari').get<Record<string, unknown>[]>('hosts') ?? []).find(h => h.id === id)?.group
            try {
                assert.deepEqual(await run('newGroup', { name: 'E2E Lab' }), { path: 'E2E Lab' })
                await waitFor('the empty group in the host list', () => !!row('E2E Lab'))
                assert.deepEqual([row('E2E Lab')!.collapsibleState, row('E2E Lab')!.contextValue, row('E2E Lab')!.description],
                    [vscode.TreeItemCollapsibleState.None, 'group.settings', vscode.l10n.t('no hosts')])

                // A sub-group (a path makes two levels), and names that are refused
                assert.deepEqual(await run('newGroup', { parent: 'E2E Lab', name: 'Web/Edge' }), { path: 'E2E Lab/Web/Edge' })
                assert.deepEqual(await run('newGroup', { parent: 'E2E Lab', name: ' ' }), { refused: 'empty' })
                assert.deepEqual(await run('newGroup', { parent: 'E2E Lab', name: 'Web/' }), { refused: 'slash' })
                assert.deepEqual(await run('newGroup', { parent: 'E2E Lab', name: 'Web' }), { refused: 'exists' })
                assert.deepEqual(saved(), ['E2E Lab', 'E2E Lab/Web/Edge'])
                await waitFor('the sub-groups listed', () => !!row('E2E Lab/Web/Edge') && !!row('E2E Lab/Web'))
                assert.equal(row('E2E Lab')!.collapsibleState, vscode.TreeItemCollapsibleState.Expanded)

                // Rename knows empty groups; the sub-group follows
                assert.equal(await run('renameGroup', { from: 'E2E Lab/Web', to: 'E2E Lab/Site' }), 'E2E Lab/Site')
                assert.deepEqual(saved(), ['E2E Lab', 'E2E Lab/Site/Edge'])
                await waitFor('the renamed group listed', () => !!row('E2E Lab/Site/Edge') && !row('E2E Lab/Web'))

                // A host moves in: the groups are normal ones now and leave the setting
                assert.equal(await run('moveToGroup', { hosts: [JUMP_TARGET_ID], group: 'E2E Lab/Site/Edge' }), 1)
                assert.deepEqual([groupOf(JUMP_TARGET_ID), saved()], ['E2E Lab/Site/Edge', []])
                await waitFor('the group shows its host', () => row('E2E Lab/Site/Edge')?.collapsibleState === vscode.TreeItemCollapsibleState.Expanded)

                // Deleting a group with a host moves the host up one level; an empty one just goes
                assert.deepEqual(await run('deleteGroup', { path: 'E2E Lab/Site/Edge', confirm: false }), { path: 'E2E Lab/Site/Edge', movedHosts: 1, movedTo: 'E2E Lab/Site' })
                assert.equal(groupOf(JUMP_TARGET_ID), 'E2E Lab/Site')
                assert.deepEqual(await run('newGroup', { parent: 'E2E Lab', name: 'Empty' }), { path: 'E2E Lab/Empty' })
                await waitFor('the second empty group listed', () => !!row('E2E Lab/Empty'))
                assert.deepEqual(await run('deleteGroup', { path: 'E2E Lab/Empty' }), { path: 'E2E Lab/Empty', movedHosts: 0, movedTo: 'E2E Lab' })
                await waitFor('the empty group gone', () => !row('E2E Lab/Empty') && !row('E2E Lab/Site/Edge') && !!row('E2E Lab/Site'))
                assert.deepEqual(await run('deleteGroup', { path: 'E2E Nowhere' }), { refused: 'notFound' })
                assert.deepEqual(saved(), [])
            } finally {
                await config.update('hosts', hosts, vscode.ConfigurationTarget.Global)
                await config.update('hostGroups', savedBefore, vscode.ConfigurationTarget.Global)
            }
        })

        await step('fleet overview: two hosts and one that refuses connections, worst first, refresh, a row opens Server Status', async () => {
            const commands = await vscode.commands.getCommands(true)
            assert.ok(['dari.fleetOverview', 'dari.fleetRefresh', 'dari.fleetHostStatus'].every(c => commands.includes(c)))
            // A port nobody listens on: connecting is refused at once
            const closed = await new Promise<number>(resolve => {
                const s = http.createServer().listen(0, '127.0.0.1', () => {
                    const port = (s.address() as { port: number }).port
                    s.close(() => resolve(port))
                })
            })
            const hosts = vscode.workspace.getConfiguration('dari').get<object[]>('hosts') ?? []
            await config.update('hosts', [...hosts, {
                id: 'e2e-down', name: 'Down host', group: 'Fleet/Old', host: '127.0.0.1', port: closed, user: 'key', privateKeys: [keyFile],
            }], vscode.ConfigurationTarget.Global)
            await waitFor('the new host in the list', () => !!api!.hostTreeItem('e2e-down'))
            try {
                type Row = {
                    host: string, state: string, error?: string, os?: string, load?: number, cpus?: number, memoryPercent?: number, swapPercent?: number,
                    disk?: { mount: string, percent: number }, failedUnits?: string[], rebootRequired?: boolean, rebootReasons: string[], clockSkewSeconds?: number,
                    problems: { field: string, level: string }[]
                }
                const before = srv.events.filter(e => e === 'fleet:key').length
                const rows = await vscode.commands.executeCommand<Row[]>('dari.fleetOverview', { hosts: ['E2E', 'Down host'], profileIds: [JUMP_TARGET_ID] })
                // Worst first; the two critical hosts are the same test server, so values measured at
                // the moment (clock skew) decide their order: either is fine
                assert.deepEqual([rows[0].host, rows[0].state], ['Down host', 'unreachable'])
                assert.deepEqual(rows.slice(1).map(r => [r.host, r.state]).sort(), [['Behind bastion', 'critical'], ['E2E', 'critical']])
                assert.match(rows[0].error ?? '', /ECONNREFUSED/)
                const e2e = rows.find(r => r.host === 'E2E')!
                assert.deepEqual([e2e.os, e2e.load, e2e.cpus, e2e.memoryPercent, e2e.swapPercent, e2e.disk, e2e.failedUnits, e2e.rebootRequired, e2e.rebootReasons],
                    ['Test Linux 12', 5.2, 4, 75, 10, { mount: '/var', percent: 93, available: 70000 * 1024 }, ['backup.service'], true, ['linux-image-6.1.0-20-amd64']])
                assert.ok(Math.abs((e2e.clockSkewSeconds ?? 0) + 300) <= 2, String(e2e.clockSkewSeconds))
                assert.deepEqual(e2e.problems.map(p => `${p.field}:${p.level}`), ['disk:critical', 'load:warning', 'failed:warning', 'reboot:warning', 'clock:critical'])
                assert.equal(srv.events.filter(e => e === 'fleet:key').length - before, 2)

                // The read-only tab: worst first, warnings marked, the refused host with its reason
                await waitFor('fleet tab', () => vscode.window.activeTextEditor?.document.uri.scheme === 'dari-output')
                const doc = vscode.window.activeTextEditor!.document
                const text = doc.getText()
                const table = text.split('\n')
                const head = table.findIndex(l => l.startsWith(vscode.l10n.t('Host')))
                assert.ok(head > 0, text)
                assert.ok(table[head + 2].startsWith('Down host') && table[head + 2].includes(vscode.l10n.t('unreachable')) && table[head + 2].includes('ECONNREFUSED'), text)
                // The two critical hosts in either order (see above), both with their warnings marked
                for (const line of [table[head + 3], table[head + 4]]) {
                    assert.ok(line.includes('/var 93% !!') && line.includes('5.20/4 !') && line.includes('-5m !!'), text)
                }
                assert.deepEqual([table[head + 3], table[head + 4]].map(l => l.startsWith('E2E') ? 'E2E' : l.startsWith('Behind bastion') ? 'Behind bastion' : l).sort(), ['Behind bastion', 'E2E'], text)

                // Refresh reads the same hosts again and updates the same tab
                const again = await vscode.commands.executeCommand<Row[]>('dari.fleetRefresh')
                assert.equal(again.length, 3)
                assert.equal(srv.events.filter(e => e === 'fleet:key').length - before, 4)
                assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), doc.uri.toString())

                // Host Status: refresh first, then the rows worst first; the third entry (2nd host) opens its Server Status panel
                void vscode.commands.executeCommand('dari.fleetHostStatus')
                await new Promise(res => setTimeout(res, 500))
                for (let i = 0; i < 2; i++) {
                    await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext')
                }
                await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
                // The 2nd host as the refresh sorted them (the two critical ones can swap)
                const statusTitle = vscode.l10n.t('Status: {0}', again[1].host)
                await waitFor('status panel', () => vscode.window.tabGroups.all.some(g => g.tabs.some(tb => tb.label === statusTitle)))
                await vscode.commands.executeCommand('workbench.action.closeAllEditors')

                // A group (with its sub-groups), without the tab
                const group = await vscode.commands.executeCommand<Row[]>('dari.fleetOverview', { group: 'Fleet', show: false })
                assert.deepEqual(group.map(r => [r.host, r.state]), [['Down host', 'unreachable']])
                assert.notEqual(vscode.window.activeTextEditor?.document.uri.scheme, 'dari-output')
            } finally {
                await config.update('hosts', hosts, vscode.ConfigurationTarget.Global)
            }
        })

        await step('authentication profiles: a host with no user or password logs in with the profile\'s, a missing profile is refused, deleting copies it into the host (DATA-28)', async () => {
            const hosts = vscode.workspace.getConfiguration('dari').get<object[]>('hosts') ?? []
            const within = <T>(what: string, p: Thenable<T>): Promise<T> => Promise.race([
                Promise.resolve(p),
                new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`${what}: no answer (a prompt is waiting?)`)), 15000)),
            ])
            const id = await vscode.commands.executeCommand<string>('dari.manageAuthProfiles', { action: 'add', name: 'E2E login', user: 'pw', auth: 'password', password: 'secret' })
            assert.ok(id, 'profile added')
            await config.update('hosts', [...hosts, {
                id: 'e2e-auth', name: 'Auth profile host', host: '127.0.0.1', port: srv.port, authProfile: id,
            }, {
                id: 'e2e-auth-missing', name: 'Missing profile host', host: '127.0.0.1', port: srv.port, user: 'pw', authProfile: 'e2e-no-such-profile',
            }], vscode.ConfigurationTarget.Global)
            await waitFor('the hosts in the list', () => !!api!.hostTreeItem('e2e-auth') && !!api!.hostTreeItem('e2e-auth-missing'))
            try {
                const saved = vscode.workspace.getConfiguration('dari').get<Record<string, unknown>[]>('authProfiles') ?? []
                assert.deepEqual(saved, [{ id, name: 'E2E login', user: 'pw', auth: 'password' }], 'no password in settings')

                srv.events.length = 0
                const listing = await within('login with the profile', vscode.workspace.fs.readDirectory(vscode.Uri.from({ scheme: 'sftp', authority: 'e2e-auth', path: '/home' })))
                assert.ok(listing.length > 0)
                assert.ok(srv.events.includes('auth:pw:password'), srv.events.filter(e => e.startsWith('auth:')).join(' | '))

                // An id that points nowhere: refused with the id in the message, nothing sent to the server
                srv.events.length = 0
                await assert.rejects(within('missing profile', vscode.workspace.fs.readDirectory(vscode.Uri.from({ scheme: 'sftp', authority: 'e2e-auth-missing', path: '/home' }))),
                    (e: Error) => e.message.includes('e2e-no-such-profile'))
                assert.ok(!srv.events.some(e => e.startsWith('auth:')), srv.events.join(' | '))

                // Deleting the profile with "copy into the hosts": the host keeps its login, password included
                await vscode.commands.executeCommand('dari.disconnect', { profileId: 'e2e-auth' })
                await vscode.commands.executeCommand('dari.manageAuthProfiles', { action: 'delete', id, copyToHosts: true })
                await waitFor('profile deleted', () => (vscode.workspace.getConfiguration('dari').get<unknown[]>('authProfiles') ?? []).length === 0)
                const host = (vscode.workspace.getConfiguration('dari').get<Record<string, unknown>[]>('hosts') ?? []).find(h => h.id === 'e2e-auth')!
                assert.deepEqual([host.user, host.auth, host.authProfile], ['pw', 'password', undefined])
                srv.events.length = 0
                await within('login after copying', vscode.workspace.fs.readDirectory(vscode.Uri.from({ scheme: 'sftp', authority: 'e2e-auth', path: '/home' })))
                assert.ok(srv.events.includes('auth:pw:password'))
            } finally {
                await vscode.commands.executeCommand('dari.disconnect', { profileId: 'e2e-auth' })
                await config.update('hosts', hosts, vscode.ConfigurationTarget.Global)
                await config.update('authProfiles', undefined, vscode.ConfigurationTarget.Global)
            }
        })

        await step('user key manager: generate a key into the test key folder, list it with its fingerprint, copy the public key, use it, delete it', async () => {
            const sshDir = process.env.DARI_TEST_SSH_DIR
            assert.ok(sshDir, 'the E2E run uses its own key folder')
            const commands = await vscode.commands.getCommands(true)
            assert.ok(commands.includes('dari.manageKeys'))
            type Key = {
                path: string, name: string, inSshDir: boolean, exists: boolean, type?: string, bits?: number, fingerprint?: string, comment: string
                encrypted: boolean, passphraseSaved: boolean, publicKey?: string, users: { id: string, implicit: boolean }[]
            }
            const fingerprint = (pub: string) => 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(pub.trim().split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')
            const list = () => vscode.commands.executeCommand<Key[]>('dari.manageKeys', { action: 'list' })

            // the key the E2E hosts log in with lives outside the key folder: listed as used by them
            const before = await list()
            const hostKey = before.find(k => k.path.toLowerCase() === keyFile.toLowerCase())
            assert.ok(hostKey, 'a key file a host points to is listed')
            assert.deepEqual([hostKey.inSshDir, hostKey.encrypted, hostKey.fingerprint], [false, false, fingerprint(srv.clientKey.public)])
            assert.ok([HOST_ID, JUMP_TARGET_ID].every(id => hostKey.users.some(u => u.id === id && !u.implicit)))

            const made = await vscode.commands.executeCommand<Key>('dari.manageKeys', { action: 'generate', type: 'ed25519', name: 'id_e2e_new', comment: 'e2e@test', passphrase: 'pw' })
            const file = path.join(sshDir, 'id_e2e_new')
            assert.equal(made.path, file)
            const pub = fs.readFileSync(file + '.pub', 'utf8')
            assert.match(pub, /^ssh-ed25519 \S+ e2e@test\n$/)
            assert.deepEqual([made.type, made.bits, made.comment, made.encrypted, made.passphraseSaved, made.fingerprint], ['ssh-ed25519', 256, 'e2e@test', true, false, fingerprint(pub)])
            const listed = (await list()).find(k => k.path === file)
            assert.ok(listed, 'the new key is listed')
            assert.deepEqual([listed.inSshDir, listed.fingerprint, listed.users], [true, fingerprint(pub), []])
            // the same name again fails (the error is shown, the command returns nothing)
            assert.equal(await vscode.commands.executeCommand('dari.manageKeys', { action: 'generate', name: 'id_e2e_new' }), undefined)
            assert.equal(fs.readFileSync(file + '.pub', 'utf8'), pub, 'an existing key is never overwritten')

            await vscode.env.clipboard.writeText('')
            const line = await vscode.commands.executeCommand<string>('dari.manageKeys', { action: 'copyPublicKey', path: file })
            assert.equal(line, pub.trim())
            assert.equal(await vscode.env.clipboard.readText(), pub.trim())
            const exported = path.join(tmp, 'exported.pub')
            await vscode.commands.executeCommand('dari.manageKeys', { action: 'exportPublicKey', path: file, to: exported })
            assert.equal(fs.readFileSync(exported, 'utf8'), pub)

            // the current list (the suite's `config` is a snapshot from before the E2E hosts were added)
            const hosts = vscode.workspace.getConfiguration('dari').get<object[]>('hosts') ?? []
            try {
                const keys = await vscode.commands.executeCommand<string[]>('dari.manageKeys', { action: 'useInHost', path: file, profileId: HOST_ID })
                // added after the host's own key, in ~ form when it is under the home folder
                assert.equal(keys.length, 2)
                assert.equal(keys[0], keyFile)
                assert.equal(path.resolve(keys[1].replace(/^~(?=[\\/])/, os.homedir())).toLowerCase(), file.toLowerCase())
                await waitFor('the host uses the key', () => (vscode.workspace.getConfiguration('dari').get<{ id: string, privateKeys?: string[] }[]>('hosts') ?? [])
                    .find(h => h.id === HOST_ID)?.privateKeys?.length === 2)
                assert.deepEqual((await list()).find(k => k.path === file)?.users.map(u => u.id), [HOST_ID])

                const open = await vscode.commands.executeCommand<Key>('dari.manageKeys', { action: 'changePassphrase', path: file, oldPassphrase: 'pw', newPassphrase: '' })
                assert.deepEqual([open.encrypted, open.fingerprint], [false, fingerprint(pub)])
            } finally {
                await config.update('hosts', hosts, vscode.ConfigurationTarget.Global)
            }

            const removed = await vscode.commands.executeCommand<{ deleted: string[] }>('dari.manageKeys', { action: 'delete', path: file })
            assert.deepEqual(removed.deleted, [file, file + '.pub'])
            assert.ok(!fs.existsSync(file) && !fs.existsSync(file + '.pub'))
            assert.equal((await list()).some(k => k.path === file), false)

            const shown = vscode.commands.executeCommand('dari.manageKeys')
            await new Promise(r => setTimeout(r, 500))
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
            await shown
        })

        await step('agent server: connect starts it on 127.0.0.1, the MCP SDK client lists tools, a wrong token is refused, disconnect stops it (AI-01); the token and port survive a restart, a new token replaces it, the status bar shows on or off (AI-10)', async () => {
            type Info = { url: string, token: string }
            const info = await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true })
            assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
            assert.ok(info.token.length >= 40, 'a 32-byte token')
            // Running already: same address and token
            assert.deepEqual(await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true }), info)

            const transport = (token: string) => new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
            const client = new Client({ name: 'e2e', version: '1.0.0' })
            await client.connect(transport(info.token))
            try {
                assert.equal(client.getServerVersion()?.name, 'dari-ssh')
                const { tools } = await client.listTools()
                assert.ok(Array.isArray(tools))
            } finally {
                await client.close()
            }
            await assert.rejects(new Client({ name: 'e2e-wrong', version: '1.0.0' }).connect(transport('wrong-token')))

            assert.equal(await vscode.commands.executeCommand('dari.agentDisconnect'), true)
            await assert.rejects(new Client({ name: 'e2e-late', version: '1.0.0' }).connect(transport(info.token)), 'stopped')
            assert.equal(await vscode.commands.executeCommand('dari.agentDisconnect'), false)

            // AI-10: the status bar shows off, then on after a start
            type Bar = { text: string, shown: boolean, command: string }
            const bar = () => vscode.commands.executeCommand<Bar>('dari.agentMenu', { statusBar: true })
            const off = await bar()
            assert.ok(off.shown && off.command === 'dari.agentMenu', 'shown by default, opens the menu')
            assert.match(off.text, /circle-slash/)

            // AI-10: a new start keeps the token (keychain) and the port, so setups keep working
            const next = await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true })
            assert.deepEqual(next, info)
            assert.match((await bar()).text, /hubot/)
            const again = new Client({ name: 'e2e-again', version: '1.0.0' })
            await again.connect(transport(info.token))
            await again.close()

            // A new token: the running server takes it, the old one is refused
            assert.equal(await vscode.commands.executeCommand('dari.agentNewToken', { confirm: false }), true)
            const renewed = await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true })
            assert.notEqual(renewed.token, info.token)
            assert.equal(renewed.url, info.url, 'same port')
            await assert.rejects(new Client({ name: 'e2e-old', version: '1.0.0' }).connect(transport(info.token)), 'old token')

            // Another VS Code window serves agents on the remembered port with the same token: this
            // window starts no second server and makes no new token; it shows "other window"
            assert.equal(await vscode.commands.executeCommand('dari.agentDisconnect'), true)
            const otherWindow = await startAgentServer({
                tools: () => [], policy: { hosts: () => [], authorize: async () => ({ allowed: false, reason: 'test' }) },
                audit: { record: () => undefined }, token: renewed.token, port: Number(new URL(renewed.url).port),
            })
            try {
                assert.deepEqual(await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true }), { ...renewed, elsewhere: true })
                assert.match((await bar()).text, /Other Window/)
                assert.equal(await vscode.commands.executeCommand('dari.agentNewToken', { confirm: false }), false, 'no new token from this window')
                assert.equal(await vscode.commands.executeCommand('dari.agentDisconnect'), false, 'nothing to stop here')
            } finally {
                await otherWindow.close()
            }
            // That window closed: this one starts its own server, same address and token
            assert.deepEqual(await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true }), renewed)

            // Another program on the remembered port: a free port and a new token (agents set up
            // earlier would send the old token to that program)
            assert.equal(await vscode.commands.executeCommand('dari.agentDisconnect'), true)
            const squatter = http.createServer((_req, res) => res.end())
            await new Promise<void>(resolve => squatter.listen(Number(new URL(renewed.url).port), '127.0.0.1', () => resolve()))
            try {
                const moved = await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true })
                assert.notEqual(moved.url, renewed.url)
                assert.notEqual(moved.token, renewed.token, 'a new token with the new port')
                await assert.rejects(new Client({ name: 'e2e-moved-old', version: '1.0.0' }).connect(
                    new StreamableHTTPClientTransport(new URL(moved.url), { requestInit: { headers: { Authorization: `Bearer ${renewed.token}` } } })), 'the spent token')
            } finally {
                await new Promise(resolve => squatter.close(resolve))
            }

            // dari.statusBar.agent hides it
            const config = vscode.workspace.getConfiguration('dari')
            await config.update('statusBar.agent', false, vscode.ConfigurationTarget.Global)
            try {
                assert.equal((await bar()).shown, false)
            } finally {
                await config.update('statusBar.agent', undefined, vscode.ConfigurationTarget.Global)
            }
            assert.equal(await vscode.commands.executeCommand('dari.agentDisconnect'), true)
            assert.match((await bar()).text, /circle-slash/)
        })

        await step('drop to upload: files and a folder dropped on an SSH terminal go into the shell folder (OSC 7, else the title) once confirmed, not typed; ask (the default) can type the path; off types it (TERM-30, SEC-27)', async () => {
            const config = vscode.workspace.getConfiguration('dari')
            const saved = config.inspect('terminal.dropUpload')?.globalValue
            const accept = async (next = 0): Promise<void> => {
                await new Promise(r => setTimeout(r, 500))
                for (let i = 0; i < next; i++) {
                    await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext')
                }
                await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
            }
            const local = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-drop-'))
            const file = path.join(local, 'drop me.txt')
            fs.writeFileSync(file, 'alpha')
            const folder = path.join(local, 'dropdir')
            fs.mkdirSync(folder)
            fs.writeFileSync(path.join(folder, 'b.txt'), 'beta')
            const into = (name: string): string => {
                const dir = path.join(srv.root, 'home', name)
                fs.mkdirSync(dir, { recursive: true })
                return dir
            }
            const first = into('drop1')
            const second = into('drop2')
            const typed = (text: string): boolean => srv.events.some(e => e.startsWith('shell:data:') && e.includes(text))
            const terminals: vscode.Terminal[] = []
            const open = async (): Promise<vscode.Terminal> => {
                const before = srv.events.filter(e => e.startsWith('shell:start:')).length
                // earlier steps put the host list back; the store follows the setting a moment later
                await waitFor('the E2E host is in the host list', () => !!api!.hostTreeItem(HOST_ID))
                const term = api!.openTerminal(HOST_ID)
                assert.ok(term, `no terminal for ${HOST_ID}; hosts: ${JSON.stringify((vscode.workspace.getConfiguration('dari').get<{ id: string }[]>('hosts') ?? []).map(h => h.id))}`)
                terminals.push(term)
                await waitFor('shell', () => srv.events.filter(e => e.startsWith('shell:start:')).length > before)
                return term
            }
            try {
                // upload: one confirmation (the first item, Upload) before anything goes up
                await config.update('terminal.dropUpload', 'upload', vscode.ConfigurationTarget.Global)
                srv.events.length = 0

                // The shell reports its folder (OSC 7): a file with a space and a folder, dropped together
                const ssh = await open()
                ssh.sendText('report-cwd /home/drop1', true)
                await waitFor('the folder is reported', () => typed('report-cwd /home/drop1'))
                await new Promise(r => setTimeout(r, 300))
                ssh.sendText(`${file} ${folder}`, false)
                await new Promise(r => setTimeout(r, 300))
                assert.ok(!fs.existsSync(path.join(first, 'drop me.txt')), 'nothing is uploaded before the confirmation (SEC-27)')
                await accept()
                await waitFor('uploaded into the reported folder', () => fs.existsSync(path.join(first, 'drop me.txt')) && fs.existsSync(path.join(first, 'dropdir', 'b.txt')))
                assert.equal(fs.readFileSync(path.join(first, 'drop me.txt'), 'utf8'), 'alpha')
                assert.equal(fs.readFileSync(path.join(first, 'dropdir', 'b.txt'), 'utf8'), 'beta')
                assert.ok(!typed('drop me.txt'), 'the local paths were not typed into the shell')

                // No OSC 7: the folder from a "user@host: dir" title; a quoted path (as a shell would get it)
                const ssh2 = await open()
                ssh2.sendText('set-title pw@e2e: /home/drop2', true)
                await waitFor('the title is set', () => typed('set-title pw@e2e'))
                await new Promise(r => setTimeout(r, 300))
                ssh2.sendText(`'${file}'`, false)
                await accept()
                await waitFor('uploaded into the folder of the title', () => fs.existsSync(path.join(second, 'drop me.txt')))
                assert.ok(!typed('drop me.txt'))

                // Typing is untouched: a command with a path is sent as it is
                ssh2.sendText(`cat ${file}`, false)
                await waitFor('a command is typed', () => typed(`cat ${file}`))

                // TERM-32: several files and folders dropped on the host in the host list (VS Code hands a
                // terminal only the first): all go into the current folder of its active terminal; Enter picks it
                const many = [path.join(local, 'multi-a.txt'), path.join(local, 'multi-b.txt'), path.join(local, 'multidir1'), path.join(local, 'multidir2')]
                fs.writeFileSync(many[0], 'a')
                fs.writeFileSync(many[1], 'b')
                for (const dir of many.slice(2)) {
                    fs.mkdirSync(dir)
                    fs.writeFileSync(path.join(dir, 'inner.txt'), path.basename(dir))
                }
                ssh2.show()
                await waitFor('the second terminal is active', () => vscode.window.activeTerminal === ssh2)
                const list = ['# dropped', ...many.map(p => vscode.Uri.file(p).toString()), 'sftp://elsewhere/ignored'].join('\r\n')
                const dropped = api!.hostDrop!(HOST_ID, list)
                await accept()
                await dropped
                await waitFor('all four went into the folder of the terminal', () => fs.existsSync(path.join(second, 'multi-a.txt')) && fs.existsSync(path.join(second, 'multi-b.txt'))
                    && fs.existsSync(path.join(second, 'multidir1', 'inner.txt')) && fs.existsSync(path.join(second, 'multidir2', 'inner.txt')))
                assert.equal(fs.readFileSync(path.join(second, 'multidir2', 'inner.txt'), 'utf8'), 'multidir2')
                assert.ok(!typed('multi-a.txt'), 'nothing typed into the shell')

                // ask (the default, SEC-27): a pasted path that exists locally is not uploaded unless picked
                await config.update('terminal.dropUpload', undefined, vscode.ConfigurationTarget.Global)
                const pasted = `\x1b[200~${folder}\x1b[201~`
                ssh2.sendText(pasted, false)
                await new Promise(r => setTimeout(r, 500))
                await vscode.commands.executeCommand('workbench.action.closeQuickOpen')
                await new Promise(r => setTimeout(r, 300))
                assert.ok(!fs.existsSync(path.join(second, 'dropdir')), 'closing the question uploads nothing')
                assert.ok(!typed(folder), 'closing the question types nothing')
                // upload here / another folder / type the path: the third types it as pasted
                ssh2.sendText(pasted, false)
                await accept(2)
                await waitFor('the pasted path is typed', () => typed(folder))
                assert.ok(!fs.existsSync(path.join(second, 'dropdir')), 'typed, not uploaded')

                // off: VS Code's usual behavior, the path is typed
                await config.update('terminal.dropUpload', 'off', vscode.ConfigurationTarget.Global)
                ssh2.sendText(folder, false)
                await waitFor('the path is typed when off', () => srv.events.includes(`shell:data:${folder}`))
            } finally {
                await config.update('terminal.dropUpload', saved, vscode.ConfigurationTarget.Global)
                for (const term of terminals) {
                    term.dispose()
                }
                fs.rmSync(local, { recursive: true, force: true })
            }
        })

        await step('FTP hosts: an FTPS host in the list opens its files over FTP, a pinned certificate and a saved password ask nothing, SSH-only features are refused (CONN-35)', async () => {
            const ftp = await startFtpServer({ tls: 'explicit', users: { webuser: 'webpass' } })
            fs.mkdirSync(path.join(ftp.root, 'site'))
            fs.writeFileSync(path.join(ftp.root, 'site', 'index.html'), '<h1>ftp</h1>')
            const settings = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('dari')
            const hosts = settings().get<object[]>('hosts') ?? []
            const fingerprint = new crypto.X509Certificate(ftp.cert!.cert).fingerprint256
            let profileId: string | undefined
            try {
                await settings().update('ftp.trustedCertificates', { [`127.0.0.1:${ftp.port}`]: fingerprint }, vscode.ConfigurationTarget.Global)
                // The password comes from an authentication profile (saved in the keychain, no prompt)
                profileId = await vscode.commands.executeCommand<string>('dari.manageAuthProfiles', { action: 'add', name: 'E2E FTP login', user: 'webuser', auth: 'password', password: 'webpass' })
                await settings().update('hosts', [...hosts, { id: 'e2e-ftp', name: 'E2E FTP', host: '127.0.0.1', port: ftp.port, protocol: 'ftps', authProfile: profileId }], vscode.ConfigurationTarget.Global)
                await waitFor('the FTP host is listed', () => !!api!.hostTreeItem('e2e-ftp'))
                const item = api!.hostTreeItem('e2e-ftp')!
                assert.equal(item.contextValue, 'ftp.settings.tls', 'FTP menus, not SSH ones; FTPS ones have the certificate command')
                assert.equal(item.description, `ftps://webuser@127.0.0.1:${ftp.port}`)

                const uri = (p: string): vscode.Uri => vscode.Uri.parse(`sftp://e2e-ftp${p}`)
                assert.deepEqual(await vscode.workspace.fs.readDirectory(uri('/')), [['site', vscode.FileType.Directory]])
                assert.equal(Buffer.from(await vscode.workspace.fs.readFile(uri('/site/index.html'))).toString(), '<h1>ftp</h1>')
                assert.deepEqual(ftp.events, ['login:webuser'], 'logged in once, with the saved password')
                assert.equal(api!.hostTreeItem('e2e-ftp')!.contextValue, 'ftp.settings.tls.connected')

                await vscode.workspace.fs.writeFile(uri('/site/new page.html'), Buffer.from('새 페이지'))
                assert.equal(fs.readFileSync(path.join(ftp.root, 'site', 'new page.html'), 'utf8'), '새 페이지')
                await vscode.workspace.fs.createDirectory(uri('/site/img'))
                await vscode.workspace.fs.rename(uri('/site/new page.html'), uri('/site/img/page.html'))
                assert.ok(fs.existsSync(path.join(ftp.root, 'site', 'img', 'page.html')))
                assert.equal((await vscode.workspace.fs.stat(uri('/site/img/page.html'))).size, Buffer.byteLength('새 페이지'))
                await vscode.workspace.fs.delete(uri('/site/img'), { recursive: true })
                assert.ok(!fs.existsSync(path.join(ftp.root, 'site', 'img')))
                await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri('/site/missing.txt'))), (e: vscode.FileSystemError) => e.code === 'FileNotFound')

                // Files copied in from this PC (Explorer upload, drop on a remote folder) go over FTP too
                const local = path.join(os.tmpdir(), `dari-ftp-up-${Date.now()}.txt`)
                fs.writeFileSync(local, 'from this PC')
                try {
                    await vscode.workspace.fs.copy(vscode.Uri.file(local), uri('/site/upload.txt'), { overwrite: true })
                    assert.equal(fs.readFileSync(path.join(ftp.root, 'site', 'upload.txt'), 'utf8'), 'from this PC')
                } finally {
                    fs.rmSync(local, { force: true })
                }

                // SSH-only features say why
                const term = api!.openTerminal('e2e-ftp')
                assert.ok(term)
                const shown: string[] = []
                const sub = api!.terminalOutput!(term, d => shown.push(d))
                await waitFor('the terminal says FTP hosts have no terminal', () => /FTP host/.test(shown.join('')))
                sub?.dispose()
                term.dispose()

                await vscode.commands.executeCommand('dari.disconnect', { profileId: 'e2e-ftp' })
                await waitFor('disconnected', () => api!.hostTreeItem('e2e-ftp')?.contextValue === 'ftp.settings.tls')
            } finally {
                await settings().update('hosts', hosts, vscode.ConfigurationTarget.Global)
                if (profileId) {
                    await vscode.commands.executeCommand('dari.manageAuthProfiles', { action: 'delete', id: profileId, copyToHosts: false })
                }
                await settings().update('ftp.trustedCertificates', undefined, vscode.ConfigurationTarget.Global)
                await ftp.close()
                fs.rmSync(ftp.root, { recursive: true, force: true })
            }
        })

        await step('FTPS: a changed certificate is refused without a trust button; replacing it fetches it again without logging in and asks once more; a pinned setting is changed by the user (SEC-29)', async () => {
            const users = { webuser: 'webpass' }
            let ftp = await startFtpServer({ tls: 'explicit', users })
            const root = ftp.root
            const port = ftp.port
            const fingerprintOf = (s: typeof ftp): string => new crypto.X509Certificate(s.cert!.cert).fingerprint256
            const first = fingerprintOf(ftp)
            const settings = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('dari')
            const hosts = settings().get<object[]>('hosts') ?? []
            const savedBefore = await api!.ftpSavedCertificates!()
            const dialogs: FtpDialog[] = []
            // The button each dialog kind gets (undefined = closed)
            const answers: Partial<Record<FtpDialog['kind'], number>> = { trust: 0 }
            api!.ftpCertificateDialogs!(d => {
                dialogs.push(d)
                return answers[d.kind]
            })
            const kinds = (): string[] => dialogs.map(d => d.kind)
            const uri = vscode.Uri.parse('sftp://e2e-ftps-cert/')
            const listRoot = async (): Promise<string[]> => (await vscode.workspace.fs.readDirectory(uri)).map(([name]) => name)
            const disconnect = async (): Promise<void> => {
                await vscode.commands.executeCommand('dari.disconnect', { profileId: 'e2e-ftps-cert' })
                await waitFor('disconnected', () => !/\.connected$/.test(api!.hostTreeItem('e2e-ftps-cert')?.contextValue ?? ''))
            }
            let profileId: string | undefined
            try {
                fs.writeFileSync(path.join(root, 'index.html'), 'x')
                profileId = await vscode.commands.executeCommand<string>('dari.manageAuthProfiles', { action: 'add', name: 'E2E FTPS cert login', user: 'webuser', auth: 'password', password: 'webpass' })
                await settings().update('hosts', [...hosts, { id: 'e2e-ftps-cert', name: 'E2E FTPS cert', host: '127.0.0.1', port, protocol: 'ftps', authProfile: profileId }], vscode.ConfigurationTarget.Global)
                await waitFor('the FTPS host is listed', () => !!api!.hostTreeItem('e2e-ftps-cert'))

                // First time: one question ("Trust and connect"), unchanged
                assert.deepEqual(await listRoot(), ['index.html'])
                assert.deepEqual(kinds(), ['trust'])
                assert.equal((await api!.ftpSavedCertificates!())[`127.0.0.1:${port}`], first)
                await disconnect()

                // The same server with another certificate: refused, the dialog has no button that trusts it
                await ftp.close()
                ftp = await startFtpServer({ tls: 'explicit', users, root, port })
                const second = fingerprintOf(ftp)
                assert.notEqual(second, first)
                dialogs.length = 0
                await assert.rejects(Promise.resolve(vscode.workspace.fs.readDirectory(uri)))
                assert.deepEqual(kinds(), ['changed'])
                assert.equal(dialogs[0].severity, 'error')
                assert.equal(dialogs[0].buttons.length, 1, 'only the way to replace it')
                assert.ok(dialogs[0].detail.includes(first) && dialogs[0].detail.includes(second), 'both fingerprints')
                assert.deepEqual(ftp.events, [], 'the password was not sent')
                assert.equal((await api!.ftpSavedCertificates!())[`127.0.0.1:${port}`], first, 'still the old one')

                // Checking only reports (no dialog, no login, nothing changed)
                dialogs.length = 0
                const status = await vscode.commands.executeCommand<{ plan: string, certificate: { fingerprint: string }, pin?: { source: string, fingerprint: string } }>('dari.replaceFtpCertificate', { profileId: 'e2e-ftps-cert', action: 'check' })
                assert.equal(status?.plan, 'replace')
                assert.equal(status?.certificate.fingerprint, second)
                assert.deepEqual(status?.pin, { source: 'saved', fingerprint: first })
                assert.deepEqual(kinds(), [])

                // Replace: fetched again, both fingerprints, a second confirmation; closing it changes nothing
                type Replaced = { plan: string, replaced: boolean, fingerprint: string, trusted?: string }
                const cancelled = await vscode.commands.executeCommand<Replaced>('dari.replaceFtpCertificate', { profileId: 'e2e-ftps-cert' })
                assert.deepEqual([cancelled?.plan, cancelled?.replaced], ['replace', false])
                assert.deepEqual(kinds(), ['replace'])
                assert.ok(dialogs[0].detail.includes(first) && dialogs[0].detail.includes(second), 'old and new fingerprints')
                assert.equal((await api!.ftpSavedCertificates!())[`127.0.0.1:${port}`], first)
                answers.replace = 0
                const replaced = await vscode.commands.executeCommand<Replaced>('dari.replaceFtpCertificate', { profileId: 'e2e-ftps-cert' })
                assert.deepEqual([replaced?.replaced, replaced?.fingerprint, replaced?.trusted], [true, second, first])
                assert.equal((await api!.ftpSavedCertificates!())[`127.0.0.1:${port}`], second)
                assert.deepEqual(ftp.events, [], 'replacing logs in to nothing')

                // Now it connects without a question
                dialogs.length = 0
                assert.deepEqual(await listRoot(), ['index.html'])
                assert.deepEqual(kinds(), [])
                assert.deepEqual(ftp.events, ['login:webuser'])
                await disconnect()

                // Pinned in the user setting: refused too, and not replaceable from here
                await settings().update('ftp.trustedCertificates', { [`127.0.0.1:${port}`]: first }, vscode.ConfigurationTarget.Global)
                dialogs.length = 0
                await assert.rejects(Promise.resolve(vscode.workspace.fs.readDirectory(uri)))
                assert.deepEqual(kinds(), ['changed'])
                assert.match(dialogs[0].detail, /dari\.ftp\.trustedCertificates/)
                const fromSettings = await vscode.commands.executeCommand<Replaced>('dari.replaceFtpCertificate', { profileId: 'e2e-ftps-cert' })
                assert.deepEqual([fromSettings?.plan, fromSettings?.replaced], ['settings', false])
                assert.deepEqual(kinds(), ['changed', 'settings'])
                assert.equal((await api!.ftpSavedCertificates!())[`127.0.0.1:${port}`], second, 'the saved one is left alone')
                assert.deepEqual(ftp.events, ['login:webuser'], 'no login while refused')
            } finally {
                api!.ftpCertificateDialogs!(undefined)
                if (/\.connected$/.test(api!.hostTreeItem('e2e-ftps-cert')?.contextValue ?? '')) {
                    await vscode.commands.executeCommand('dari.disconnect', { profileId: 'e2e-ftps-cert' })
                }
                await settings().update('hosts', hosts, vscode.ConfigurationTarget.Global)
                if (profileId) {
                    await vscode.commands.executeCommand('dari.manageAuthProfiles', { action: 'delete', id: profileId, copyToHosts: false })
                }
                await settings().update('ftp.trustedCertificates', undefined, vscode.ConfigurationTarget.Global)
                await api!.ftpSavedCertificates!(savedBefore)
                await ftp.close()
                fs.rmSync(root, { recursive: true, force: true })
            }
        })

        await step('command suggestions: echoed commands are remembered (passwords are not), gray text after the cursor, Tab takes it, Shift+Tab is the shell\'s, the Ctrl+Space list (TERM-31)', async () => {
            type Item = { kind: string, value: string, description?: string }
            const config = vscode.workspace.getConfiguration('dari')
            const commands = await vscode.commands.getCommands(true)
            for (const id of ['terminalSuggest', 'terminalToggleSuggest', 'clearCommandHistory']) {
                assert.ok(commands.includes(`dari.${id}`), `dari.${id}`)
            }
            const history = async (): Promise<string[]> => ((await vscode.commands.executeCommand<{ cmd: string }[]>('dari.terminalSuggest', { history: HOST_ID })) ?? []).map(e => e.cmd)
            fs.writeFileSync(path.join(srv.root, 'home', 'suggest-me.txt'), 'x')
            await vscode.commands.executeCommand('dari.clearCommandHistory', { hostId: HOST_ID })
            const toggled = await vscode.commands.executeCommand<{ inline: boolean }>('dari.terminalToggleSuggest', { enabled: true })
            assert.deepEqual(toggled, { inline: true })
            await waitFor('the E2E host is in the host list', () => !!api!.hostTreeItem(HOST_ID))
            srv.events.length = 0
            const ssh = api!.openTerminal(HOST_ID)!
            const shown: string[] = []
            const sub = api!.terminalOutput!(ssh, d => shown.push(d))
            try {
                await waitFor('shell', () => srv.events.some(e => e.startsWith('shell:start:')))
                await waitFor('the terminal is active', () => vscode.window.activeTerminal === ssh)
                ssh.sendText('plain-echo', true)
                await waitFor('plain echo', () => srv.events.includes('shell:data:plain-echo\r'))
                // The server's answer to it must be on screen before typing, or it would pass for an echo
                await waitFor('the answer to plain-echo', () => shown.join('').includes('echo:plain-echo'))
                await new Promise(r => setTimeout(r, 200))
                // Letter by letter, each echoed before the next, like a person typing
                const type = async (keys: string): Promise<void> => {
                    for (const k of keys) {
                        const before = shown.join('').length
                        ssh.sendText(k, false)
                        const echo = k === '\r' ? '\n' : k
                        await waitFor(`echo of ${JSON.stringify(k)}`, () => shown.join('').slice(before).includes(echo))
                        await new Promise(r => setTimeout(r, 20))
                    }
                }
                await type('uptime -p\r')
                for (const start = Date.now(); !(await history()).includes('uptime -p');) {
                    if (Date.now() - start > 10000) {
                        throw new Error(`the command was not remembered: ${JSON.stringify(await history())}`)
                    }
                    await new Promise(r => setTimeout(r, 50))
                }

                // A password prompt does not echo: the answer is not remembered
                ssh.sendText('ask-secret', true)
                await waitFor('the password prompt', () => shown.join('').includes('Password: '))
                for (const k of 'hunter2') {
                    ssh.sendText(k, false)
                    await new Promise(r => setTimeout(r, 20))
                }
                ssh.sendText('\r', false)
                await waitFor('the prompt answered', () => srv.events.includes('shell:data:\r') && shown.join('').endsWith('\r\n'))
                await new Promise(r => setTimeout(r, 300))
                assert.ok(!(await history()).some(c => c.includes('hunter2')), 'the password was not remembered')

                // Gray text after the cursor; Tab types the rest
                shown.length = 0
                await type('upt')
                await waitFor('gray text', () => shown.join('').includes('\x1b[90mime -p\x1b[0m'))
                srv.events.length = 0
                ssh.sendText('\t', false)
                await waitFor('Tab took the suggestion', () => srv.events.includes('shell:data:ime -p'))
                assert.ok(!srv.events.includes('shell:data:\t'), 'the Tab itself did not reach the shell')
                await type('\r')

                // Shift+Tab while gray text shows: the shell's own completion
                shown.length = 0
                await type('upt')
                await waitFor('gray text again', () => shown.join('').includes('\x1b[90mime -p'))
                srv.events.length = 0
                ssh.sendText('\x1b[Z', false)
                await waitFor('Shift+Tab sent a Tab to the shell', () => srv.events.includes('shell:data:\t'))
                ssh.sendText('\x03', false)

                // The list: history and the catalog for the command name, files for an argument
                await type('upt')
                const items = await vscode.commands.executeCommand<Item[]>('dari.terminalSuggest', { list: true })
                assert.ok(items.some(i => i.kind === 'line' && i.value === 'uptime -p'), JSON.stringify(items.slice(0, 5)))
                assert.ok(items.some(i => i.kind === 'word' && i.value === 'uptime' && /load|부하/.test(i.description ?? '')))
                srv.events.length = 0
                assert.equal(await vscode.commands.executeCommand('dari.terminalSuggest', { choose: 'uptime -p' }), true)
                await waitFor('the choice is typed', () => srv.events.includes('shell:data:ime -p'))
                await type('\r')
                ssh.sendText('report-cwd /home', true)
                await waitFor('the folder is reported', () => srv.events.includes('shell:data:report-cwd /home\r'))
                await new Promise(r => setTimeout(r, 200))
                await type('cat sugg')
                const files = await vscode.commands.executeCommand<Item[]>('dari.terminalSuggest', { list: true })
                assert.ok(files.some(i => i.value === 'suggest-me.txt'), JSON.stringify(files))
                srv.events.length = 0
                await vscode.commands.executeCommand('dari.terminalSuggest', { choose: 'suggest-me.txt' })
                await waitFor('the file name is completed', () => srv.events.includes('shell:data:est-me.txt '))

                // Off: no gray text
                ssh.sendText('\x03', false)
                await vscode.commands.executeCommand('dari.terminalToggleSuggest', { enabled: false })
                shown.length = 0
                await type('upt')
                await new Promise(r => setTimeout(r, 300))
                assert.ok(!shown.join('').includes('\x1b[90m'), 'no gray text when off')
                ssh.sendText('\x15', false)
                assert.ok(await vscode.commands.executeCommand<number>('dari.clearCommandHistory', { hostId: HOST_ID }) >= 2)
                assert.deepEqual(await history(), [])
            } finally {
                sub?.dispose()
                ssh.dispose()
                await config.update('terminal.suggest.inline', undefined, vscode.ConfigurationTarget.Global)
                fs.rmSync(path.join(srv.root, 'home', 'suggest-me.txt'), { force: true })
            }
        })

        await step('agents: only listed hosts, reads without a question, read-only refuses, ask once or for the session, dangerous commands always ask (AI-02)', async () => {
            const agent = api?.agentPolicy?.()
            assert.ok(agent?.hooks, 'the policy and its test hooks')
            const { policy, hooks } = agent
            const commands = await vscode.commands.getCommands(true)
            assert.ok(commands.includes('dari.agentHosts') && commands.includes('dari.agentForgetApprovals'))
            const ask = (access: AgentRequest['access'], detail?: string, hostId = HOST_ID) =>
                policy.authorize({ client: 'e2e', tool: access === 'read' ? 'read_file' : 'run_command', access, hostId, summary: `${access} ${detail ?? ''}`, detail })
            const setModes = (modes: Record<string, string | null>) => vscode.commands.executeCommand<Record<string, string>>('dari.agentHosts', { modes })
            try {
                assert.deepEqual(policy.hosts(), [], 'nothing is listed by default')
                assert.deepEqual(await setModes({ [HOST_ID]: 'readOnly', 'no-such-host': 'allow' }), { [HOST_ID]: 'readOnly', 'no-such-host': 'allow' })
                const hosts = policy.hosts()
                assert.equal(hosts.length, 1, 'a listed id without a host is left out')
                assert.deepEqual(Object.keys(hosts[0]).sort(), ['address', 'connected', 'id', 'mode', 'name', 'user'])
                assert.deepEqual({ ...hosts[0], connected: undefined }, { id: HOST_ID, name: 'E2E', address: `127.0.0.1:${srv.port}`, user: 'key', connected: undefined, mode: 'readOnly' })
                assert.equal(typeof hosts[0].connected, 'boolean')
                assert.ok(!JSON.stringify(hosts).includes('id_e2e'), 'no key paths')

                // read: allowed without a question; exec on readOnly: refused; a host not listed: refused
                assert.deepEqual(await ask('read', '/home/a.txt'), { allowed: true })
                const readOnly = await ask('exec', 'uptime')
                assert.ok(!readOnly.allowed && /read-only/.test(readOnly.reason), JSON.stringify(readOnly))
                assert.equal((await ask('read', '/home', JUMP_TARGET_ID)).allowed, false)
                assert.equal(hooks.asked().length, 0)

                // ask: "once" allows one request, the next asks again (no answer left: deny)
                await setModes({ [HOST_ID]: 'ask', 'no-such-host': null })
                hooks.answerNext('once')
                assert.deepEqual(await ask('exec', 'uptime'), { allowed: true })
                assert.equal(hooks.asked().length, 1)
                const again = await ask('exec', 'uptime')
                assert.ok(!again.allowed && /denied/.test(again.reason))
                assert.equal(hooks.asked().length, 2)

                // "for this session": no second question until forgotten
                hooks.answerNext('session')
                assert.deepEqual(await ask('exec', 'uptime'), { allowed: true })
                assert.deepEqual(await ask('exec', 'df -h'), { allowed: true })
                assert.equal(hooks.asked().length, 3)
                assert.equal(await vscode.commands.executeCommand('dari.agentForgetApprovals'), 1)
                assert.equal((await ask('exec', 'df -h')).allowed, false)
                assert.equal(hooks.asked().length, 4)

                // allow: harmless commands run without a question, a dangerous one still asks
                await setModes({ [HOST_ID]: 'allow' })
                assert.deepEqual(await ask('exec', 'systemctl status nginx'), { allowed: true })
                assert.equal(hooks.asked().length, 4)
                hooks.answerNext('once')
                assert.deepEqual(await ask('exec', 'sudo rm -rf /var/www'), { allowed: true })
                const asked = hooks.asked()
                assert.equal(asked.length, 5)
                assert.equal(asked[4].request.detail, 'sudo rm -rf /var/www')
                assert.ok(asked[4].dangerous, 'asked as dangerous')
                assert.equal(asked[0].dangerous, undefined)
            } finally {
                await config.update('agent.hosts', undefined, vscode.ConfigurationTarget.Global)
            }
            assert.deepEqual(policy.hosts(), [])
        })

        await step('agents end to end: an MCP client lists the tools and the allowed hosts, reads a file, a denied command never reaches the server, an approved one runs, a write shows its diff and lands, other hosts stay invisible (AI-05)', async () => {
            const agent = api?.agentPolicy?.()
            assert.ok(agent?.hooks, 'the policy test hooks')
            const { hooks } = agent
            type Info = { url: string, token: string }
            type Result = { content: { type: string, text?: string }[], isError?: boolean }
            const text = (r: unknown): string => ((r as Result).content ?? []).map(c => c.text ?? '').join('')
            const config = vscode.workspace.getConfiguration('dari')
            fs.mkdirSync(local('/home/agent'), { recursive: true })
            fs.writeFileSync(local('/home/agent/app.conf'), 'port=80\n')
            const info = await vscode.commands.executeCommand<Info>('dari.agentConnect', { reveal: true })
            const client = new Client({ name: 'e2e-agent', version: '1.0.0' })
            await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.token}` } } }))
            try {
                await vscode.commands.executeCommand('dari.agentHosts', { modes: { [HOST_ID]: 'ask' } })
                const { tools } = await client.listTools()
                assert.deepEqual(tools.map(t => t.name).sort(), ['list_dir', 'list_hosts', 'read_file', 'run_command', 'server_status', 'tail_log', 'write_file'])

                const hosts = text(await client.callTool({ name: 'list_hosts', arguments: {} }))
                assert.ok(hosts.includes(HOST_ID), hosts)
                assert.ok(!hosts.includes(JUMP_TARGET_ID) && !hosts.includes('id_e2e'), 'only allowed hosts, no key paths')

                // A read needs no question
                const read = await client.callTool({ name: 'read_file', arguments: { host: HOST_ID, path: '/home/agent/app.conf' } }) as Result
                assert.ok(!read.isError && text(read).includes('port=80'), text(read))

                // A secret file asks first, even for a read; denied, nothing of it reaches the agent
                fs.writeFileSync(local('/home/agent/.env'), 'API_KEY=e2e-secret-value\n')
                hooks.answerNext('deny')
                const secret = await client.callTool({ name: 'read_file', arguments: { host: HOST_ID, path: '/home/agent/.env' } }) as Result
                assert.ok(secret.isError && !text(secret).includes('e2e-secret-value'), text(secret))
                const secretAsk = hooks.asked().at(-1)
                assert.equal(secretAsk?.request.access, 'read')
                assert.ok(secretAsk?.dangerous, 'asked as a secret file')
                hooks.answerNext('once')
                const allowed = await client.callTool({ name: 'read_file', arguments: { host: HOST_ID, path: '/home/agent/.env' } }) as Result
                assert.ok(!allowed.isError && text(allowed).includes('e2e-secret-value'), text(allowed))
                const asked = hooks.asked().length

                // A denied command never reaches the server; an approved one runs
                srv.events.length = 0
                hooks.answerNext('deny')
                const denied = await client.callTool({ name: 'run_command', arguments: { host: HOST_ID, command: 'test:echo agent-ran' } }) as Result
                assert.ok(denied.isError, text(denied))
                assert.ok(!srv.events.some(e => e.includes('agent-ran')), 'nothing ran')
                hooks.answerNext('once')
                const ran = await client.callTool({ name: 'run_command', arguments: { host: HOST_ID, command: 'test:echo agent-ran' } }) as Result
                assert.ok(!ran.isError && text(ran).includes('agent-ran'), text(ran))
                assert.ok(srv.events.includes('exec:test:echo agent-ran'))

                // AI-09: with an SSH terminal of the host open, the next command shows there as a
                // note (on screen only: the shell gets nothing), and fully in the activity record
                const term = api!.openTerminal(HOST_ID)!
                let screen = ''
                const sub = api!.terminalOutput!(term, d => { screen += d })!
                try {
                    await waitFor('shell open', () => screen.includes('TERM='))
                    term.show()
                    await waitFor('the SSH terminal is active', () => vscode.window.activeTerminal === term)
                    const typedBefore = srv.events.filter(e => e.startsWith('shell:data:')).length
                    hooks.answerNext('once')
                    const noted = await client.callTool({ name: 'run_command', arguments: { host: HOST_ID, command: 'test:echo agent-noted' } }) as Result
                    assert.ok(!noted.isError, text(noted))
                    await waitFor('the note on screen', () => screen.includes('[agent] e2e-agent') && screen.includes('agent-noted'))
                    assert.ok(screen.includes('see Agent Activity'))
                    const typedAfter = srv.events.filter(e => e.startsWith('shell:data:')).slice(typedBefore)
                    assert.ok(!typedAfter.some(e => e.includes('agent')), `nothing typed into the shell: ${typedAfter.join(' | ')}`)
                } finally {
                    sub.dispose()
                    term.dispose()
                }
                const history = () => vscode.commands.executeCommand<string>('dari.agentActivity', { history: true })
                const record = await history()
                assert.ok(record.includes('run "test:echo agent-noted"') && record.includes('agent-ran'), record)
                assert.ok(record.includes('sent to the agent') && !record.includes('port=80') && !record.includes('e2e-secret-value'), 'reads show their size only')
                // Each host has its own activity terminal; calls about no host have none
                const hostRecord = await vscode.commands.executeCommand<string>('dari.agentActivity', { history: true, host: HOST_ID })
                assert.ok(hostRecord.includes('run "test:echo agent-noted"'), hostRecord)
                const terminals = () => vscode.commands.executeCommand<string[]>('dari.agentActivity', { terminals: true })
                assert.ok((await terminals()).some(n => n.startsWith('Agent Activity: ')), (await terminals()).join(', '))
                const beforeHostless = (await history()).length
                await client.callTool({ name: 'list_hosts', arguments: {} })
                assert.equal((await history()).length, beforeHostless, 'list_hosts has no activity terminal')
                await config.update('agent.showActivity', 'single', vscode.ConfigurationTarget.Global)
                try {
                    hooks.answerNext('once')
                    const single = await client.callTool({ name: 'run_command', arguments: { host: HOST_ID, command: 'test:echo agent-single' } }) as Result
                    assert.ok(!single.isError, text(single))
                    let open: string[] = []
                    for (let i = 0; i < 50 && !open.includes('Dari Agent Activity'); i++) {
                        open = await terminals()
                        await new Promise(r => setTimeout(r, 100))
                    }
                    assert.ok(open.includes('Dari Agent Activity'), `the one activity terminal: ${open.join(', ')}`)
                    assert.ok(!(await vscode.commands.executeCommand<string>('dari.agentActivity', { history: true, host: HOST_ID })).includes('agent-single'), 'single: not in the host terminal')
                    assert.ok((await history()).includes('agent-single'))
                } finally {
                    await config.update('agent.showActivity', undefined, vscode.ConfigurationTarget.Global)
                }
                await config.update('agent.showActivity', 'off', vscode.ConfigurationTarget.Global)
                try {
                    const before = (await history()).length
                    hooks.answerNext('once')
                    const quiet = await client.callTool({ name: 'run_command', arguments: { host: HOST_ID, command: 'test:echo agent-off' } }) as Result
                    assert.ok(!quiet.isError, text(quiet))
                    assert.equal((await history()).length, before, 'off: nothing on screen')
                } finally {
                    await config.update('agent.showActivity', undefined, vscode.ConfigurationTarget.Global)
                }

                // A write shows the diff in the question, and lands once approved
                hooks.answerNext('once')
                const wrote = await client.callTool({ name: 'write_file', arguments: { host: HOST_ID, path: '/home/agent/app.conf', content: 'port=8080\n' } }) as Result
                assert.ok(!wrote.isError, text(wrote))
                assert.equal(fs.readFileSync(local('/home/agent/app.conf'), 'utf8'), 'port=8080\n')
                const questions = hooks.asked()
                assert.equal(questions.length, asked + 6, 'deny, run, the noted, single and off runs and write each asked')
                const write = questions[questions.length - 1].request
                assert.equal(write.client, 'e2e-agent')
                assert.ok(write.detail?.includes('-port=80') && write.detail.includes('+port=8080'), write.detail)

                // A host that is not allowed does not exist for the agent
                const other = await client.callTool({ name: 'read_file', arguments: { host: JUMP_TARGET_ID, path: '/home/agent/app.conf' } }) as Result
                assert.ok(other.isError, text(other))
            } finally {
                await client.close()
                await vscode.commands.executeCommand('dari.agentDisconnect')
                await config.update('agent.hosts', undefined, vscode.ConfigurationTarget.Global)
                fs.rmSync(local('/home/agent'), { recursive: true, force: true })
            }
        })

        await step('GMTerminal: a registered server lists group → asset → account, a click opens a terminal through the bastion with a one-time token, an expired token shows a row that fixes it (DARI-01/02)', async () => {
            const gmt = await startFakeGmt()
            let serverId: string | undefined
            try {
                const added = await vscode.commands.executeCommand<{ id: string } | undefined>('dari.gmtAddServer', { url: gmt.url, token: gmt.apiToken, label: 'Fake GMT' })
                assert.ok(added, 'server registered')
                serverId = added.id
                const tree = async () => (await api!.gmtTree!()).map(r => `${'  '.repeat(r.depth)}${r.label}`)
                assert.deepEqual(await tree(), [
                    'Fake GMT', '  Prod', '    Web', '      web01', '        ops', '    db01', '      dba', '      root',
                    '  Team A', '    web01', '      ops', '  lab', '    me',
                ])
                const rows = await api!.gmtTree!()
                assert.equal(rows.find(r => r.label === 'ops')?.contextValue, 'gmt.account.files.forward')
                assert.equal(rows.find(r => r.label === 'dba')?.contextValue, 'gmt.account')
                assert.ok(gmt.requests.every(r => r.auth === `Bearer ${gmt.apiToken}`))

                const terminal = await vscode.commands.executeCommand<vscode.Terminal | undefined>('dari.gmtConnect', { serverId, assetId: ASSET_ID, accountId: ACCOUNT_ID })
                assert.ok(terminal, 'terminal opened')
                let screen = ''
                const sub = api!.terminalOutput!(terminal, d => { screen += d })!
                await waitFor('the bastion shell', () => screen.includes(`GMT ${GMT_USER}#ops#${ASSET_ID}`), 15000)
                sub.dispose()
                assert.equal(gmt.issued.length, 1, 'one connection token')
                assert.deepEqual(gmt.logins, [`${GMT_USER}#ops#${ASSET_ID}:password:ok`])
                terminal.dispose()

                // The token stops working: the server row explains it and offers a new token
                const good = gmt.apiToken
                gmt.apiToken = 'rotated-token'
                await vscode.commands.executeCommand('dari.gmtRefresh', { serverId })
                const broken = await api!.gmtTree!()
                assert.deepEqual(broken.map(r => [r.depth, r.contextValue]), [[0, 'gmt.server'], [1, 'gmt.message']])
                await vscode.commands.executeCommand('dari.gmtSetToken', { serverId, token: 'rotated-token' })
                assert.equal((await api!.gmtTree!()).length, 13)
                gmt.apiToken = good
                await vscode.commands.executeCommand('dari.gmtSetToken', { serverId, token: good })
            } finally {
                if (serverId) {
                    await vscode.commands.executeCommand('dari.gmtRemoveServer', { serverId, confirm: false })
                }
                await gmt.close()
            }
            assert.deepEqual(await api!.gmtTree!(), [], 'removed')
        })

        await step('GMTerminal links: a token in a link is refused, an unknown server is only registered when the user says so, a known one connects only after the user confirms (DARI-04)', async () => {
            const gmt = await startFakeGmt()
            const dialogs: { message: string, buttons: string[] }[] = []
            let answer: (buttons: string[]) => string | undefined = () => undefined
            api!.gmtDialogs!(d => {
                dialogs.push({ message: d.message, buttons: d.buttons })
                return answer(d.buttons)
            })
            const link = (q: string) => `vscode://kopensource.dari-ssh/connect?${q}`
            const server = encodeURIComponent(gmt.url)
            try {
                assert.equal(await api!.gmtHandleUri!(link(`server=${server}&asset=web01&token=GMT-abc`)), 'refused')
                assert.equal(await api!.gmtHandleUri!(link(`server=${server}&asset=web01&password=x`)), 'refused')
                assert.equal(dialogs.length, 0, 'refused before any question')

                assert.equal(await api!.gmtHandleUri!(link(`server=${server}&asset=web01&account=ops`)), 'cancelled')
                assert.equal(dialogs.length, 1)
                assert.ok(dialogs[0].message.includes(gmt.url), 'the address is shown')
                assert.deepEqual(await api!.gmtTree!(), [], 'nothing registered')
                assert.deepEqual(gmt.requests, [], 'the unknown server was not contacted')

                const added = await vscode.commands.executeCommand<{ id: string }>('dari.gmtAddServer', { url: gmt.url, token: gmt.apiToken })
                // Declining the confirmation connects nothing
                assert.equal(await api!.gmtHandleUri!(link(`server=${server}&asset=web01&account=ops`)), 'cancelled')
                assert.equal(gmt.issued.length, 0)
                const ask = dialogs[dialogs.length - 1]
                assert.ok(ask.message.includes('ops@web01'), ask.message)
                assert.equal(ask.buttons.length, 2, 'terminal and remote folder')

                answer = buttons => buttons[0]
                const before = vscode.window.terminals.length
                assert.equal(await api!.gmtHandleUri!(link(`server=${server}&asset=${ASSET_ID}&account=${ACCOUNT_ID}`)), 'opened')
                await waitFor('a terminal', () => vscode.window.terminals.length > before)
                await waitFor('a bastion login', () => gmt.logins.length === 1, 15000)
                assert.deepEqual(gmt.logins, [`${GMT_USER}#ops#${ASSET_ID}:password:ok`])
                vscode.window.terminals[vscode.window.terminals.length - 1].dispose()
                await vscode.commands.executeCommand('dari.gmtRemoveServer', { serverId: added.id, confirm: false })
            } finally {
                api!.gmtDialogs!(undefined)
                await gmt.close()
            }
        })

        console.log('E2E passed')
    } finally {
        await server?.close()
        try {
            fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        } catch (e) {
            // a file still open (a failed step) must not hide the step's own error
            console.log(`could not remove ${tmp}: ${String(e)}`)
        }
    }
}
