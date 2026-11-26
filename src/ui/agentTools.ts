/**
 * The agent tools (AI-03, AI-04) over the extension's own connections: hosts come from the host
 * list, connections are shared with terminals and the SFTP explorer, and files written by an agent
 * refresh open editors and the explorer. The tools themselves are in `src/agent/toolset.ts`.
 */
import { AgentTool } from '../agent/contract'
import { AgentBackend, buildAgentTools } from '../agent/toolset'
import { sftpUri } from '../sftp/sftpFileSystem'
import { CommandContext } from './common'

export function createAgentTools (ctx: CommandContext): AgentTool[] {
    const backend: AgentBackend = {
        async withConnection (hostId, signal, fn) {
            const profile = ctx.store.get(hostId)
            if (!profile) {
                throw new Error(`host ${hostId} is no longer in the host list`)
            }
            const conn = ctx.manager.acquire(profile, { shared: true })
            try {
                if (conn.state !== 'connected') {
                    await conn.connect(signal)
                }
                return await fn(conn)
            } finally {
                conn.unref()
            }
        },
        fileWritten (hostId, path, created) {
            ctx.fs.notifyChanged(sftpUri(hostId, path), created)
        },
    }
    return buildAgentTools(backend)
}
