export interface Logger {
    debug(message: string): void
    info(message: string): void
    warn(message: string): void
    error(message: string): void
}

/** Prefixes every message, e.g. with the host a connection belongs to. */
export function prefixedLogger (inner: Logger, prefix: string): Logger {
    return {
        debug: m => inner.debug(`[${prefix}] ${m}`),
        info: m => inner.info(`[${prefix}] ${m}`),
        warn: m => inner.warn(`[${prefix}] ${m}`),
        error: m => inner.error(`[${prefix}] ${m}`),
    }
}

export const nullLogger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
}

/** Strips ANSI escape sequences so service messages written to the terminal read cleanly in the log. */
export function stripAnsi (s: string): string {
    // eslint-disable-next-line no-control-regex
    return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}
