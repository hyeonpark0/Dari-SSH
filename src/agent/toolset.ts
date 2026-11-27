/**
 * The tools agents call (AI-03 reads, AI-04 actions). Every tool finds the host among the
 * allowlisted ones, asks `AgentPolicy.authorize` before it touches the server (write_file first
 * reads the current file, a read, to show the diff in the request), and cuts its output.
 *
 * Nothing is installed on servers: only SFTP and commands that are already there (sh, tail,
 * journalctl, systemctl, df, /proc).
 *
 * No `vscode` import: `src/ui/agentTools.ts` supplies the connections (and node tests a fake).
 */
import type { SFTPWrapper } from 'ssh2'
import { CancelledError, errorMessage, isCancelled } from '../core/util'
import { listDirectory, safeWriteFile, SFTP_STATUS, sftpErrorCode, statPath, RemoteStat } from '../sftp/sftpOps'
import type { ExecResult } from '../ssh/connection'
import { parseStatus, sections, StatusSample, summarize } from '../ssh/serverStatus'
import { AGENT_OUTPUT_LIMIT, AgentAccess, AgentHost, AgentTool, AgentToolContext, AgentToolResult, limitOutput } from './contract'
import {
    AGENT_STATUS_SCRIPT, ArgumentError, boolArg, COMMAND_MAX_LENGTH, decodeHead, formatCommandOutput, formatEntries, formatHosts,
    formatServerStatus, hostArg, intArg, isBinary, LIST_MAX_ENTRIES, oneLine, parseFailedUnits, READ_DEFAULT_BYTES, READ_MAX_BYTES,
    remotePathArg, RUN_DEFAULT_TIMEOUT, RUN_MAX_TIMEOUT, stringArg, TAIL_DEFAULT_LINES, TAIL_MAX_LINES, tailCommand, tailTargetArg,
    unifiedDiff, WRITE_MAX_BYTES,
} from './tools'

/** What the tools need from a connection */
export interface AgentConnection {
    exec (command: string, opts?: { signal?: AbortSignal, maxBytes?: number, stdin?: Uint8Array }): Promise<ExecResult>
    sftp (): Promise<SFTPWrapper>
}

export interface AgentBackend {
    /** Runs `fn` on a connection to the host, connecting first when needed */
    withConnection<T> (hostId: string, signal: AbortSignal, fn: (conn: AgentConnection) => Promise<T>): Promise<T>
    /** A file was written: refresh editors and the explorer */
    fileWritten? (hostId: string, path: string, created: boolean): void
}

/** Largest output of a command or log read before it is cut for the agent */
const EXEC_MAX_BYTES = 1024 * 1024
const STATUS_MAX_BYTES = 8 * 1024 * 1024

const HOST_PROPERTY = { type: 'string', description: 'Host id or name, from list_hosts' }

function fail (text: string): AgentToolResult {
    return { text, isError: true }
}

/** Asks the policy; a refusal becomes the tool result */
async function authorize (
    ctx: AgentToolContext, tool: string, access: AgentAccess, host: AgentHost, summary: string, detail?: string, path?: string,
): Promise<AgentToolResult | undefined> {
    const decision = await ctx.policy.authorize({
        client: ctx.client, tool, access, hostId: host.id, summary, ...(detail === undefined ? {} : { detail }), ...(path === undefined ? {} : { path }),
    }, ctx.signal)
    return decision.allowed ? undefined : fail(decision.reason)
}

/** Argument errors, cancellation and server errors as results the agent can read */
function guarded (run: AgentTool['run']): AgentTool['run'] {
    return async (input, ctx) => {
        try {
            return await run(input ?? {}, ctx)
        } catch (e) {
            if (e instanceof ArgumentError) {
                return fail(`Invalid arguments: ${e.message}`)
            }
            if (isCancelled(e) || ctx.signal.aborted) {
                return fail('Cancelled')
            }
            return fail(`Error: ${errorMessage(e)}`)
        }
    }
}

function call<T> (fn: (cb: (err: Error | null | undefined, result: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => fn((err, result) => (err ? reject(err) : resolve(result))))
}

/** Up to `limit` bytes from the start of a file */
async function readHead (sftp: SFTPWrapper, path: string, limit: number, signal: AbortSignal): Promise<Buffer> {
    const handle = await call<Buffer>(cb => sftp.open(path, 'r', cb))
    try {
        const chunks: Buffer[] = []
        let size = 0
        while (size < limit) {
            if (signal.aborted) {
                throw new CancelledError()
            }
            const buf = Buffer.alloc(Math.min(32 * 1024, limit - size))
            const n = await new Promise<number>((resolve, reject) => {
                sftp.read(handle, buf, 0, buf.length, size, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead ?? 0)))
            })
            if (n <= 0) {
                break
            }
            chunks.push(buf.subarray(0, n))
            size += n
        }
        return Buffer.concat(chunks)
    } finally {
        await new Promise<void>(resolve => sftp.close(handle, () => resolve()))
    }
}

async function statOrUndefined (sftp: SFTPWrapper, path: string): Promise<RemoteStat | undefined> {
    try {
        return await statPath(sftp, path)
    } catch (e) {
        if (sftpErrorCode(e) === SFTP_STATUS.NO_SUCH_FILE) {
            return undefined
        }
        throw e
    }
}

function isDirectory (st: RemoteStat): boolean {
    return st.kind === 'directory' || (st.kind === 'symlink' && st.targetKind === 'directory')
}

function isRegularFile (st: RemoteStat): boolean {
    return st.kind === 'file' || (st.kind === 'symlink' && st.targetKind === 'file')
}

/** Writes a file that must not exist yet (fails on servers that honour O_EXCL if it appeared meanwhile) */
async function createFile (sftp: SFTPWrapper, path: string, data: Buffer): Promise<void> {
    await call<void>(cb => sftp.writeFile(path, data, { flag: 'wx', mode: 0o644 }, err => cb(err, undefined)))
}

async function sampleStatus (conn: AgentConnection, signal: AbortSignal): Promise<{ sample: StatusSample, failed?: string[] }> {
    const r = await conn.exec('sh -s', { signal, maxBytes: STATUS_MAX_BYTES, stdin: Buffer.from(AGENT_STATUS_SCRIPT + '\n') })
    const text = r.stdout.toString('utf8')
    try {
        return { sample: parseStatus(text), failed: parseFailedUnits(sections(text).get('failed')) }
    } catch {
        throw new Error(r.stderr.trim() || `the server did not run the status script (exit code ${r.code})`)
    }
}

function delay (ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        const onAbort = (): void => {
            clearTimeout(timer)
            reject(new CancelledError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

/** The agent tools, over connections from `backend` */
export function buildAgentTools (backend: AgentBackend): AgentTool[] {
    const listHosts: AgentTool = {
        name: 'list_hosts',
        title: 'List hosts',
        description: 'Lists the SSH hosts you may use (the user\'s allowlist), as JSON: id, name, group, address, user, '
            + 'whether Dari SSH is connected, and the mode (readOnly: reads only; ask: writes and commands need the user\'s approval; '
            + 'allow: approved for this session). Call this first; other tools take a host id or name from here.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        access: 'read',
        run: guarded(async (_input, ctx) => {
            const hosts = ctx.policy.hosts()
            if (!hosts.length) {
                return { text: 'No hosts are available to agents. The user can add hosts to the agent allowlist (setting dari.agent.hosts).' }
            }
            return { text: limitOutput(formatHosts(hosts)) }
        }),
    }

    const serverStatus: AgentTool = {
        name: 'server_status',
        title: 'Server status',
        description: 'Summary of a Linux server\'s health: OS, uptime, load, CPU use (measured over about one second), memory, '
            + 'disk use per mount, busiest processes and failed systemd units. Reads /proc and runs df and systemctl; changes nothing.',
        inputSchema: {
            type: 'object', properties: { host: HOST_PROPERTY }, required: ['host'], additionalProperties: false,
        },
        access: 'read',
        run: guarded(async (input, ctx) => {
            const host = hostArg(input, ctx.policy.hosts())
            const denied = await authorize(ctx, 'server_status', 'read', host, 'read server status')
            if (denied) {
                return denied
            }
            return backend.withConnection(host.id, ctx.signal, async conn => {
                const first = await sampleStatus(conn, ctx.signal)
                await delay(1000, ctx.signal)
                const second = await sampleStatus(conn, ctx.signal)
                const status = summarize(first.sample, second.sample, 5)
                return { text: limitOutput(formatServerStatus(status, second.failed)) }
            })
        }),
    }

    const listDir: AgentTool = {
        name: 'list_dir',
        title: 'List a folder',
        description: `Lists a folder on a host over SFTP: one line per entry with type, size in bytes, modified time (UTC) and name; folders first. At most ${LIST_MAX_ENTRIES} entries.`,
        inputSchema: {
            type: 'object',
            properties: { host: HOST_PROPERTY, path: { type: 'string', description: 'Absolute folder path, e.g. /var/log' } },
            required: ['host', 'path'],
            additionalProperties: false,
        },
        access: 'read',
        run: guarded(async (input, ctx) => {
            const host = hostArg(input, ctx.policy.hosts())
            const path = remotePathArg(input)
            const denied = await authorize(ctx, 'list_dir', 'read', host, `list ${oneLine(path)}`)
            if (denied) {
                return denied
            }
            return backend.withConnection(host.id, ctx.signal, async conn => {
                const sftp = await conn.sftp()
                const entries = await listDirectory(sftp, path)
                return { text: limitOutput(formatEntries(path, entries.map(e => ({ name: e.name, ...e.stat })))) }
            })
        }),
    }

    const readFile: AgentTool = {
        name: 'read_file',
        title: 'Read a file',
        description: `Reads a text file on a host over SFTP. Returns the first maxBytes bytes (default ${READ_DEFAULT_BYTES}, at most ${READ_MAX_BYTES}) and says when the file is longer. `
            + 'Binary files are refused. For the end of a log, use tail_log.',
        inputSchema: {
            type: 'object',
            properties: {
                host: HOST_PROPERTY,
                path: { type: 'string', description: 'Absolute file path' },
                maxBytes: { type: 'integer', minimum: 1, maximum: READ_MAX_BYTES, description: `Bytes to read from the start (default ${READ_DEFAULT_BYTES})` },
            },
            required: ['host', 'path'],
            additionalProperties: false,
        },
        access: 'read',
        run: guarded(async (input, ctx) => {
            const host = hostArg(input, ctx.policy.hosts())
            const path = remotePathArg(input)
            const maxBytes = intArg(input, 'maxBytes', READ_DEFAULT_BYTES, 1, READ_MAX_BYTES)
            const denied = await authorize(ctx, 'read_file', 'read', host, `read ${oneLine(path)}`, undefined, path)
            if (denied) {
                return denied
            }
            return backend.withConnection(host.id, ctx.signal, async conn => {
                const sftp = await conn.sftp()
                const st = await statPath(sftp, path)
                if (isDirectory(st)) {
                    return fail(`${path} is a folder; use list_dir`)
                }
                if (!isRegularFile(st)) {
                    return fail(`${path} is not a regular file`)
                }
                const data = await readHead(sftp, path, maxBytes + 1, ctx.signal)
                if (isBinary(data)) {
                    return fail(`${path} is a binary file (${st.size} bytes); only text files can be read`)
                }
                const cut = data.length > maxBytes
                const text = decodeHead(cut ? data.subarray(0, maxBytes) : data)
                const note = cut
                    ? `\n… (cut: the file is ${Math.max(st.size, data.length)} bytes, only the first ${maxBytes} are shown; `
                        + `call read_file with a larger maxBytes (at most ${READ_MAX_BYTES}), or tail_log for the end)`
                    : text === '' ? '(empty file)' : ''
                return { text: limitOutput(text + note, Math.max(AGENT_OUTPUT_LIMIT, maxBytes + note.length)) }
            })
        }),
    }

    const tailLog: AgentTool = {
        name: 'tail_log',
        title: 'Tail a log',
        description: `Last lines of a systemd unit's journal (journalctl -u UNIT) or of a log file (tail -n). Give either unit or path. lines defaults to ${TAIL_DEFAULT_LINES}, at most ${TAIL_MAX_LINES}.`,
        inputSchema: {
            type: 'object',
            properties: {
                host: HOST_PROPERTY,
                unit: { type: 'string', description: 'systemd unit, e.g. nginx or nginx.service' },
                path: { type: 'string', description: 'Absolute path of a log file, e.g. /var/log/syslog' },
                lines: { type: 'integer', minimum: 1, maximum: TAIL_MAX_LINES, description: `Number of lines (default ${TAIL_DEFAULT_LINES})` },
            },
            required: ['host'],
            additionalProperties: false,
        },
        access: 'read',
        run: guarded(async (input, ctx) => {
            const host = hostArg(input, ctx.policy.hosts())
            const target = tailTargetArg(input)
            const lines = intArg(input, 'lines', TAIL_DEFAULT_LINES, 1, TAIL_MAX_LINES)
            const command = tailCommand(target, lines)
            const what = 'unit' in target ? `journal of ${target.unit}` : target.path
            const denied = await authorize(ctx, 'tail_log', 'read', host, oneLine(`read the last ${lines} lines of ${what}`), command, 'path' in target ? target.path : undefined)
            if (denied) {
                return denied
            }
            return backend.withConnection(host.id, ctx.signal, async conn => {
                const r = await conn.exec(command, { signal: ctx.signal, maxBytes: EXEC_MAX_BYTES })
                if (r.code !== 0 && !r.stdout.length) {
                    return fail(r.stderr.trim() || `exit code ${r.code}`)
                }
                if (isBinary(r.stdout)) {
                    return fail(`${what} has binary content; only text can be read`)
                }
                const text = r.stdout.toString('utf8') + (r.stderr.trim() ? `\n--- stderr ---\n${r.stderr.trim()}` : '')
                return { text: limitOutput(text || '(no lines)') }
            })
        }),
    }

    const runCommand: AgentTool = {
        name: 'run_command',
        title: 'Run a command',
        description: 'Runs a shell command on a host (exec channel, no terminal, empty stdin) and returns the exit code, stdout and stderr. '
            + `The user approves each command unless they allowed it earlier. timeoutSeconds defaults to ${RUN_DEFAULT_TIMEOUT}, at most ${RUN_MAX_TIMEOUT}. `
            + 'Commands that ask for a password or need a terminal (interactive sudo, editors, pagers) cannot work: use sudo -n, --no-pager and similar. '
            + 'Nothing is installed on the server for you.',
        inputSchema: {
            type: 'object',
            properties: {
                host: HOST_PROPERTY,
                command: { type: 'string', description: 'Shell command, run by the login shell' },
                timeoutSeconds: { type: 'integer', minimum: 1, maximum: RUN_MAX_TIMEOUT, description: `Seconds before the command is stopped (default ${RUN_DEFAULT_TIMEOUT})` },
            },
            required: ['host', 'command'],
            additionalProperties: false,
        },
        access: 'exec',
        run: guarded(async (input, ctx) => {
            const host = hostArg(input, ctx.policy.hosts())
            const command = stringArg(input, 'command')
            if (!command.trim()) {
                throw new ArgumentError('"command" is empty')
            }
            if (command.length > COMMAND_MAX_LENGTH) {
                throw new ArgumentError(`"command" is longer than ${COMMAND_MAX_LENGTH} characters; put a long script in a file with write_file and run that`)
            }
            if (command.includes('\0')) {
                throw new ArgumentError('"command" must not contain NUL characters')
            }
            const timeout = intArg(input, 'timeoutSeconds', RUN_DEFAULT_TIMEOUT, 1, RUN_MAX_TIMEOUT)
            const denied = await authorize(ctx, 'run_command', 'exec', host, `run "${oneLine(command, 100)}"`, command)
            if (denied) {
                return denied
            }
            return backend.withConnection(host.id, ctx.signal, async conn => {
                const abort = new AbortController()
                let timedOut = false
                const timer = setTimeout(() => {
                    timedOut = true
                    abort.abort()
                }, timeout * 1000)
                const onAbort = (): void => abort.abort()
                ctx.signal.addEventListener('abort', onAbort, { once: true })
                try {
                    const r = await conn.exec(command, { signal: abort.signal, maxBytes: EXEC_MAX_BYTES })
                    // A non-zero exit code is a result, not a failure of the tool: the text says it
                    return { text: limitOutput(formatCommandOutput(r)) }
                } catch (e) {
                    if (timedOut) {
                        return fail(`Timed out after ${timeout} seconds: the channel was closed, but the command may still be running on the server.`)
                    }
                    throw e
                } finally {
                    clearTimeout(timer)
                    ctx.signal.removeEventListener('abort', onAbort)
                }
            })
        }),
    }

    const writeFile: AgentTool = {
        name: 'write_file',
        title: 'Write a file',
        description: `Writes a UTF-8 text file on a host over SFTP (at most ${WRITE_MAX_BYTES} bytes), replacing it or creating it. `
            + 'The user sees the diff and approves the write. Existing files are replaced atomically and keep their permissions. '
            + 'With createOnly, an existing file is left alone and the call fails. The parent folder must exist.',
        inputSchema: {
            type: 'object',
            properties: {
                host: HOST_PROPERTY,
                path: { type: 'string', description: 'Absolute file path' },
                content: { type: 'string', description: 'The whole new content of the file' },
                createOnly: { type: 'boolean', description: 'Fail if the file exists (default false)' },
            },
            required: ['host', 'path', 'content'],
            additionalProperties: false,
        },
        access: 'write',
        run: guarded(async (input, ctx) => {
            const host = hostArg(input, ctx.policy.hosts())
            const path = remotePathArg(input)
            const content = stringArg(input, 'content')
            const createOnly = boolArg(input, 'createOnly')
            const data = Buffer.from(content, 'utf8')
            if (data.length > WRITE_MAX_BYTES) {
                throw new ArgumentError(`"content" is ${data.length} bytes; at most ${WRITE_MAX_BYTES} bytes can be written`)
            }
            if (isBinary(data)) {
                throw new ArgumentError('"content" must be text (it contains NUL characters)')
            }
            if (host.mode === 'readOnly') {
                // Refused anyway: ask the policy (it records the refusal) before reading anything for the diff
                const denied = await authorize(ctx, 'write_file', 'write', host, `write ${oneLine(path)}`)
                if (denied) {
                    return denied
                }
            }
            return backend.withConnection(host.id, ctx.signal, async conn => {
                const sftp = await conn.sftp()
                // The current content, for the diff in the approval request
                const st = await statOrUndefined(sftp, path)
                let before: Buffer | undefined
                if (st) {
                    if (isDirectory(st)) {
                        return fail(`${path} is a folder`)
                    }
                    if (createOnly) {
                        return fail(`${path} already exists (createOnly is set)`)
                    }
                    if (!isRegularFile(st)) {
                        return fail(`${path} is not a regular file`)
                    }
                    before = await readHead(sftp, path, WRITE_MAX_BYTES + 1, ctx.signal)
                    if (before.length > WRITE_MAX_BYTES) {
                        return fail(`${path} is larger than ${WRITE_MAX_BYTES} bytes; agents can only replace smaller files`)
                    }
                    if (isBinary(before)) {
                        return fail(`${path} is a binary file; agents can only replace text files`)
                    }
                    if (before.equals(data)) {
                        return { text: `${path} already has this content; nothing was written.` }
                    }
                }
                const diff = unifiedDiff(path, before?.toString('utf8'), content)
                const summary = before
                    ? `write ${oneLine(path)} (+${diff.added} -${diff.removed} lines)`
                    : `create ${oneLine(path)} (${data.length} bytes)`
                const denied = await authorize(ctx, 'write_file', 'write', host, summary, diff.text)
                if (denied) {
                    return denied
                }
                // The approval may have taken a while: write only over what the user saw
                const now = await statOrUndefined(sftp, path)
                const changed = before
                    ? !now || !isRegularFile(now) || !(await readHead(sftp, path, WRITE_MAX_BYTES + 1, ctx.signal)).equals(before)
                    : now !== undefined
                if (changed) {
                    return fail(`${path} changed on the server while waiting for approval; nothing was written. Read it again and retry.`)
                }
                if (before) {
                    await safeWriteFile(sftp, path, data)
                } else {
                    await createFile(sftp, path, data)
                }
                backend.fileWritten?.(host.id, path, !before)
                return { text: `${before ? 'Replaced' : 'Created'} ${path} (${data.length} bytes, +${diff.added} -${diff.removed} lines).` }
            })
        }),
    }

    return [listHosts, serverStatus, listDir, readFile, tailLog, runCommand, writeFile]
}
