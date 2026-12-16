/**
 * DARI-03: how Dari tells a server which client it is.
 *
 * - The SSH version string (`SSH-2.0-Dari_0.50.2`): sent once per connection, so every channel,
 *   SFTP included, is labelled. Servers log it; GMTerminal shows it in its audit log.
 * - The `GMT_CLIENT=dari/0.50.2` environment variable on shell and exec channels: GMTerminal reads
 *   it (M2-23). Sent without asking for a reply, so a server that does not accept the name
 *   (OpenSSH without `AcceptEnv GMT_CLIENT`) ignores it and the channel opens as usual.
 */

/** Environment variable GMTerminal reads the client name from */
export const CLIENT_ENV_NAME = 'GMT_CLIENT'

/** Name and version parts GMTerminal accepts in GMT_CLIENT (`parse_declared`) */
const TOKEN = /^[A-Za-z0-9._+-]{1,64}$/

export interface ClientId {
    /** Software part of the SSH version string (ssh2 `ident`) */
    ident: string
    /** Variables sent on shell and exec channels */
    env: Record<string, string>
}

/**
 * What Dari `version` sends. Undefined when the version cannot be sent as is (then the
 * connection says nothing and keeps ssh2's own version string).
 */
export function clientId (version: string): ClientId | undefined {
    if (!TOKEN.test(version)) {
        return undefined
    }
    return {
        // RFC 4253 4.2: no spaces or minus signs in the software version
        ident: `Dari_${version.replace(/-/g, '_')}`,
        env: { [CLIENT_ENV_NAME]: `dari/${version}` },
    }
}
