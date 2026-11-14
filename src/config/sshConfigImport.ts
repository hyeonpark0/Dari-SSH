/**
 * Reads hosts from an OpenSSH client config (~/.ssh/config).
 * Field mapping follows Tabby's importer (tabby-electron/src/sshImporters.ts).
 * `Include` is expanded beforehand by sshConfigInclude.ts (DATA-23).
 */
import SSHConfig, { LineType } from 'ssh-config'
import { AlgorithmKind, AlgorithmSettings } from '../ssh/algorithms'
import { ForwardSpec, ForwardType, parseOpenSshForward } from '../forward/spec'
import { HostProfile, PROFILE_DEFAULTS } from './profile'

function first (v: string | string[] | undefined): string | undefined {
    if (Array.isArray(v)) {
        return v[0]
    }
    return v
}

function all (v: string | string[] | undefined): string[] {
    if (v === undefined) {
        return []
    }
    return Array.isArray(v) ? v : [v]
}

function hostAliases (value: unknown): string[] {
    if (typeof value === 'string') {
        return value.split(/\s+/).filter(Boolean)
    }
    if (Array.isArray(value)) {
        return value.map(x => (typeof x === 'string' ? x : (x as { val: string }).val)).filter(Boolean)
    }
    return []
}

/** Stable, URI-authority-safe id for a config alias (used in sftp://<id>/path). */
export function sshConfigHostId (alias: string): string {
    const slug = alias.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    let hash = 0
    for (const ch of alias) {
        hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
    }
    return `cfg-${slug || 'host'}-${hash.toString(36)}`
}

export function parseSshConfigHosts (text: string): HostProfile[] {
    const config = SSHConfig.parse(text)
    const profiles: HostProfile[] = []
    const seen = new Set<string>()

    for (const line of config) {
        if (line.type !== LineType.DIRECTIVE || line.param.toLowerCase() !== 'host') {
            continue
        }
        for (const alias of hostAliases(line.value)) {
            // Patterns (`*`, `?`, `!negated`) are defaults for other hosts, not connectable hosts
            if (/[*?!]/.test(alias) || seen.has(alias)) {
                continue
            }
            seen.add(alias)

            // matchExec: false — never run `Match exec` commands from the config file while importing
            const c = config.compute(alias, { ignoreCase: true, matchExec: false }) as Record<string, string | string[] | undefined>

            const port = parseInt(first(c.port) ?? '', 10)
            const connectTimeout = parseInt(first(c.connecttimeout) ?? '', 10)
            const aliveInterval = parseInt(first(c.serveraliveinterval) ?? '', 10)
            const aliveCount = parseInt(first(c.serveralivecountmax) ?? '', 10)

            const unsupported: string[] = []
            const proxyJump = first(c.proxyjump)
            const jumpHosts = proxyJump && proxyJump.toLowerCase() !== 'none'
                ? proxyJump.split(',').map(x => x.trim()).filter(Boolean)
                : []
            const proxyCommandRaw = all(c.proxycommand).join(' ').trim()
            const proxyCommand = proxyCommandRaw && proxyCommandRaw.toLowerCase() !== 'none' ? proxyCommandRaw : undefined

            const forwards: ForwardSpec[] = []
            const forwardKeys: [string, ForwardType][] = [['localforward', 'local'], ['remoteforward', 'remote'], ['dynamicforward', 'dynamic']]
            for (const [key, type] of forwardKeys) {
                for (const v of all(c[key])) {
                    const spec = parseOpenSshForward(type, v)
                    if (spec) {
                        forwards.push(spec)
                    } else {
                        unsupported.push(`${key} ${v}`)
                    }
                }
            }

            // CONN-09: KexAlgorithms, Ciphers, HostKeyAlgorithms, MACs keep OpenSSH's +/-/^ syntax
            const algorithms: AlgorithmSettings = {}
            const algorithmKeys: [string, AlgorithmKind][] = [['kexalgorithms', 'kex'], ['ciphers', 'cipher'], ['hostkeyalgorithms', 'serverHostKey'], ['macs', 'hmac']]
            for (const [key, kind] of algorithmKeys) {
                const v = first(c[key])
                if (v) {
                    algorithms[kind] = v
                }
            }
            if ((first(c.compression) ?? '').toLowerCase() === 'yes') {
                algorithms.compress = '^zlib@openssh.com,zlib'
            }

            profiles.push({
                id: sshConfigHostId(alias),
                name: alias,
                host: first(c.hostname) ?? alias,
                port: Number.isInteger(port) && port > 0 ? port : PROFILE_DEFAULTS.port,
                user: first(c.user),
                auth: 'auto',
                privateKeys: all(c.identityfile),
                keepaliveInterval: aliveInterval > 0 ? aliveInterval * 1000 : PROFILE_DEFAULTS.keepaliveInterval,
                keepaliveCountMax: aliveCount > 0 ? aliveCount : PROFILE_DEFAULTS.keepaliveCountMax,
                readyTimeout: connectTimeout > 0 ? connectTimeout * 1000 : PROFILE_DEFAULTS.readyTimeout,
                term: PROFILE_DEFAULTS.term,
                skipBanner: false,
                reuseConnection: true,
                jumpHosts,
                proxyCommand,
                forwards,
                loginScripts: [],
                backspace: PROFILE_DEFAULTS.backspace,
                dynamicTitle: false,
                rememberCwd: false,
                x11: (first(c.forwardx11) ?? '').toLowerCase() === 'yes',
                agentForward: (first(c.forwardagent) ?? '').toLowerCase() === 'yes',
                onSessionEnd: PROFILE_DEFAULTS.onSessionEnd,
                algorithms: Object.keys(algorithms).length ? algorithms : undefined,
                source: 'sshConfig',
                unsupported,
            })
        }
    }
    return profiles
}
