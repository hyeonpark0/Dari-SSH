/**
 * Explorer context commands for sftp:// files (SFTP-27…31).
 * Tabby's SFTP panel actions (download, upload, chmod, copy path) on the VS Code explorer.
 */
import { posix as posixPath } from 'path'
import * as vscode from 'vscode'
import { SFTP_SCHEME } from '../sftp/sftpFileSystem'
import { openSshTerminal } from '../terminal/sshPty'
import { CommandContext } from './common'
import type { Register } from './commands'

/** Explorer passes (clicked, allSelected); the palette passes nothing (use the active editor). */
function targets (clicked: unknown, selected: unknown): vscode.Uri[] {
    const list = Array.isArray(selected) && selected.length ? selected : clicked ? [clicked] : []
    const uris = list.filter((u): u is vscode.Uri => u instanceof vscode.Uri && u.scheme === SFTP_SCHEME)
    if (!uris.length) {
        const active = vscode.window.activeTextEditor?.document.uri
        if (active?.scheme === SFTP_SCHEME) {
            return [active]
        }
        throw new Error('탐색기에서 원격(sftp) 파일이나 폴더를 선택하세요')
    }
    return uris
}

async function isDirectory (uri: vscode.Uri): Promise<boolean> {
    return ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) !== 0
}

async function exists (uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri)
        return true
    } catch {
        return false
    }
}

/** Copies with progress; asks before overwriting. Works across file systems (sftp ↔ local). */
async function copyAll (pairs: { from: vscode.Uri, to: vscode.Uri }[], title: string): Promise<number> {
    let overwriteAll = false
    let done = 0
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        for (const { from, to } of pairs) {
            if (token.isCancellationRequested) {
                break
            }
            const name = posixPath.basename(from.path)
            if (!overwriteAll && await exists(to)) {
                const pick = await vscode.window.showWarningMessage(`${name} 이(가) 이미 있습니다. 덮어쓸까요?`, { modal: true }, '덮어쓰기', '모두 덮어쓰기', '건너뛰기')
                if (pick === '모두 덮어쓰기') {
                    overwriteAll = true
                } else if (pick !== '덮어쓰기') {
                    continue
                }
            }
            progress.report({ message: name, increment: 100 / pairs.length })
            await vscode.workspace.fs.copy(from, to, { overwrite: true })
            done++
        }
    })
    return done
}

async function download (clicked: unknown, selected: unknown): Promise<void> {
    const sources = targets(clicked, selected)
    const dest = await vscode.window.showOpenDialog({
        title: '내려받을 폴더 선택',
        canSelectFiles: false,
        canSelectFolders: true,
        openLabel: '여기에 저장',
    })
    if (!dest?.length) {
        return
    }
    const pairs = sources.map(from => ({ from, to: vscode.Uri.joinPath(dest[0], posixPath.basename(from.path)) }))
    const n = await copyAll(pairs, 'SFTP 다운로드')
    const reveal = '폴더 열기'
    const pick = await vscode.window.showInformationMessage(`SFTP: ${n}개 항목을 내려받았습니다.`, reveal)
    if (pick === reveal) {
        await vscode.commands.executeCommand('revealFileInOS', pairs[0].to)
    }
}

async function upload (clicked: unknown, selected: unknown, folders: boolean): Promise<void> {
    const [target] = targets(clicked, selected)
    const dir = await isDirectory(target) ? target : target.with({ path: posixPath.dirname(target.path) })
    const files = await vscode.window.showOpenDialog({
        title: folders ? `업로드할 폴더 → ${dir.path}` : `업로드할 파일 → ${dir.path}`,
        canSelectFiles: !folders,
        canSelectFolders: folders,
        canSelectMany: true,
        openLabel: '업로드',
    })
    if (!files?.length) {
        return
    }
    const pairs = files.map(from => ({ from, to: vscode.Uri.joinPath(dir, posixPath.basename(from.path)) }))
    const n = await copyAll(pairs, `SFTP 업로드 → ${dir.path}`)
    void vscode.window.showInformationMessage(`SFTP: ${n}개 항목을 ${dir.path} 에 올렸습니다.`)
}

async function chmod (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    const uris = targets(clicked, selected)
    const current = await ctx.fs.permissions(uris[0])
    const value = await vscode.window.showInputBox({
        title: `권한 변경 (chmod): ${uris.length > 1 ? `${uris.length}개 항목` : posixPath.basename(uris[0].path)}`,
        prompt: '8진수 권한 (예: 644 = rw-r--r--, 755 = rwxr-xr-x)',
        value: current.toString(8).padStart(3, '0'),
        ignoreFocusOut: true,
        validateInput: v => (/^[0-7]{3,4}$/.test(v.trim()) ? undefined : '3~4자리 8진수 (예: 644)'),
    })
    if (value === undefined) {
        return
    }
    for (const uri of uris) {
        await ctx.fs.chmod(uri, parseInt(value.trim(), 8))
    }
}

async function openTerminalHere (ctx: CommandContext, clicked: unknown, selected: unknown): Promise<void> {
    const [uri] = targets(clicked, selected)
    const profile = ctx.store.get(uri.authority)
    if (!profile) {
        throw new Error(`알 수 없는 호스트입니다: ${uri.authority}`)
    }
    const dir = await isDirectory(uri) ? uri.path : posixPath.dirname(uri.path)
    openSshTerminal(profile, ctx.manager, ctx.logger, dir)
}

export function registerSftpCommands (ctx: CommandContext, reg: Register): vscode.Disposable[] {
    return [
        reg('download', '다운로드', (clicked, selected) => download(clicked, selected)),
        reg('upload', '업로드', (clicked, selected) => upload(clicked, selected, false)),
        reg('uploadFolder', '폴더 업로드', (clicked, selected) => upload(clicked, selected, true)),
        reg('chmod', '권한 변경', (clicked, selected) => chmod(ctx, clicked, selected)),
        reg('copyRemotePath', '원격 경로 복사', async (clicked, selected) => {
            const paths = targets(clicked, selected).map(u => u.path)
            await vscode.env.clipboard.writeText(paths.join('\n'))
        }),
        reg('openTerminalHere', '여기서 터미널 열기', (clicked, selected) => openTerminalHere(ctx, clicked, selected)),
    ]
}
