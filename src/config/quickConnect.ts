/**
 * Parses quick-connect strings. Based on Tabby's SSHProfilesService.quickConnect()
 * (tabby-ssh/src/profiles.ts), with stricter validation and bare IPv6 support.
 *
 *   host            user@host         user@host:2222
 *   [::1]:2222      user@[fe80::1]    a@b@host  (user "a@b")
 *   ::1             (bare IPv6, port 22)
 */
export interface QuickConnectTarget {
    user?: string
    host: string
    port: number
}

export function parseQuickConnect (query: string): QuickConnectTarget | null {
    let rest = query.trim()
    if (!rest || /\s/.test(rest)) {
        return null
    }

    let user: string | undefined
    const at = rest.lastIndexOf('@')
    if (at >= 0) {
        user = rest.slice(0, at) || undefined
        rest = rest.slice(at + 1)
    }

    let host: string
    let port = 22
    if (rest.startsWith('[')) {
        const close = rest.indexOf(']')
        if (close < 0) {
            return null
        }
        host = rest.slice(1, close)
        const after = rest.slice(close + 1)
        if (after) {
            if (!after.startsWith(':')) {
                return null
            }
            const p = parsePort(after.slice(1))
            if (p === null) {
                return null
            }
            port = p
        }
    } else if ((rest.match(/:/g) ?? []).length > 1) {
        host = rest // bare IPv6 without brackets
    } else if (rest.includes(':')) {
        const [h, p] = rest.split(':')
        const parsed = parsePort(p)
        if (parsed === null) {
            return null
        }
        host = h
        port = parsed
    } else {
        host = rest
    }

    if (!host || !isPlainHostName(host)) {
        return null
    }
    return { user, host, port }
}

/**
 * SEC-21: false for a host name with whitespace, control characters or the pattern characters of
 * known_hosts and ssh_config (`,` `*` `?` `!` `#`). "real.example,*" would otherwise be written to
 * known_hosts as a line that matches every host, and a line break would end an HTTP CONNECT request.
 */
export function isPlainHostName (host: string): boolean {
    // eslint-disable-next-line no-control-regex
    return !/[\s,*?!#\x00-\x1f\x7f]/.test(host)
}

function parsePort (s: string): number | null {
    if (!/^\d+$/.test(s)) {
        return null
    }
    const n = parseInt(s, 10)
    return n >= 1 && n <= 65535 ? n : null
}
