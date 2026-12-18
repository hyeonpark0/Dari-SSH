/**
 * The Windows OpenSSH agent's named pipe. Shared by the connection (which agent to use) and the
 * host details view (which agent a connection would use).
 */
import * as fs from 'fs'

export const WINDOWS_OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

/** The Windows OpenSSH agent pipe when it exists (a busy pipe exists too), else undefined */
export function windowsAgentPipe (): string | undefined {
    try {
        fs.statSync(WINDOWS_OPENSSH_AGENT_PIPE)
        return WINDOWS_OPENSSH_AGENT_PIPE
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EBUSY' ? WINDOWS_OPENSSH_AGENT_PIPE : undefined
    }
}
