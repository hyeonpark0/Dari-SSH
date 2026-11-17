/**
 * Launches VS Code with this extension and runs test/e2e/suite (TEST-17).
 * Uses the locally installed VS Code when VSCODE_EXECUTABLE is set or found, else downloads one.
 *
 *   npm run test:e2e
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { runTests } from '@vscode/test-electron'

function findLocalVscode (): string | undefined {
    if (process.env.VSCODE_EXECUTABLE) {
        return process.env.VSCODE_EXECUTABLE
    }
    const candidates = process.platform === 'win32'
        ? [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'), 'C:\\Program Files\\Microsoft VS Code\\Code.exe']
        : process.platform === 'darwin'
            ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron']
            : ['/usr/share/code/code']
    return candidates.find(c => fs.existsSync(c))
}

async function main (): Promise<void> {
    const root = path.resolve(__dirname, '../../..')
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-e2e-user-'))
    // A user who comes from the pre-rename build: an sshTool.* setting that no extension declares any more
    fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true })
    fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({ 'sshTool.sftp.largeFileWarningMB': 77 }))
    try {
        await runTests({
            vscodeExecutablePath: findLocalVscode(),
            extensionDevelopmentPath: root,
            extensionTestsPath: path.resolve(__dirname, 'suite'),
            // The host key manager step edits this file instead of the user's ~/.ssh/known_hosts
            // The user key manager step uses its own folder instead of ~/.ssh (DARI_TEST_SSH_DIR)
            extensionTestsEnv: { DARI_TEST_KNOWN_HOSTS: path.join(userDataDir, 'known_hosts'), DARI_TEST_SSH_DIR: path.join(userDataDir, 'ssh') },
            launchArgs: [
                '--disable-extensions', '--user-data-dir', userDataDir, '--skip-welcome', '--skip-release-notes', '--new-window',
                // DARI_E2E_CONFLICT=1: activation while another extension owns sftp://
                // DARI_E2E_LOCALE=ko runs the suite with the Korean bundles (needs the Korean language pack in VS Code)
                ...(process.env.DARI_E2E_LOCALE ? ['--locale', process.env.DARI_E2E_LOCALE] : []),
            ],
        })
    } finally {
        fs.rmSync(userDataDir, { recursive: true, force: true })
    }
}

main().catch(e => {
    console.error('E2E failed:', e)
    process.exit(1)
})
