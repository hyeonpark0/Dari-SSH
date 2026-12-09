import * as crypto from 'crypto'
import { t } from './l10n'

/**
 * Quotes a string for a POSIX shell: wraps it in single quotes and escapes embedded ones.
 * Used for every remote command we build from a path or user input (SEC-07).
 */
export function shellQuote (s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * SEC-16: true when `s` has C0 / C1 control characters or DEL. Quoting does not protect text typed
 * into an interactive shell: the terminal acts on Ctrl-C, Ctrl-U or a line break before the shell
 * sees the quotes. Server-provided paths and names with these are never typed.
 */
export function hasControlChars (s: string): boolean {
    // eslint-disable-next-line no-control-regex
    return /[\x00-\x1f\x7f-\x9f]/.test(s)
}

/**
 * SEC-24: text shown as Markdown (tooltips, hovers) without becoming links, images or HTML.
 * Host names come from imported files, crontab users from the server.
 */
export function escapeMarkdown (s: string): string {
    return s.replace(/[\\`*_{}[\]()#+\-.!|<>&~]/g, '\\$&').replace(/\r?\n/g, ' ')
}

/**
 * SEC-43: server-provided text for a QuickPick label, with `$(name)` kept from turning into an
 * icon (a zero-width space after the `$`), so a file or process name can't pose as UI.
 */
export function plainLabel (s: string): string {
    return s.replace(/\$\(/g, '$\u200b(')
}

/**
 * The `cd` line typed into a new shell to start in `dir`; undefined when `dir` must not be typed (SEC-16).
 * The leading space keeps it out of shell history with HISTCONTROL=ignorespace (as Tabby does).
 */
export function typedCdLine (dir: string): string | undefined {
    return hasControlChars(dir) ? undefined : ` cd -- ${shellQuote(dir)}\n`
}

export function sha512Hex (data: string | Buffer): string {
    return crypto.createHash('sha512').update(data).digest('hex')
}

export function randomId (): string {
    return crypto.randomUUID()
}

/** Thrown when the user dismisses a prompt; callers treat it as "stop quietly", not as a failure. */
export class CancelledError extends Error {
    constructor (message = 'Cancelled') {
        super(message)
        this.name = 'CancelledError'
    }
}

export function isCancelled (e: unknown): boolean {
    return e instanceof CancelledError
}

/**
 * A quiet connection attempt (VS Code reopening remote files by itself) needed the user — a
 * password, a passphrase, a host key, a choice — so it stopped instead of asking.
 */
export class NeedsUserError extends Error {
    constructor (readonly host: string) {
        super(`${host}: connecting needs you (a password or a confirmation)`)
        this.name = 'NeedsUserError'
    }
}

export class TimeoutError extends Error {
    constructor (message = 'Timed out') {
        super(message)
        this.name = 'TimeoutError'
    }
}

/**
 * Waits for `promise` at most `ms` (0 = no limit) and until `signal` aborts.
 * A result that arrives after giving up is handed to `discard` (e.g. to close a late channel).
 */
export function withTimeout<T> (promise: Promise<T>, ms: number, signal?: AbortSignal, discard?: (late: T) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false
        const finish = (fn: () => void) => {
            if (!settled) {
                settled = true
                clearTimeout(timer)
                signal?.removeEventListener('abort', onAbort)
                fn()
            }
        }
        const onAbort = () => finish(() => reject(new CancelledError(t('Connection cancelled'))))
        const timer = ms > 0 ? setTimeout(() => finish(() => reject(new TimeoutError())), ms) : undefined
        if (signal?.aborted) {
            onAbort()
        } else {
            signal?.addEventListener('abort', onAbort, { once: true })
        }
        promise.then(
            v => (settled ? discard?.(v) : finish(() => resolve(v))),
            e => finish(() => reject(e)),
        )
    })
}

export function errorMessage (e: unknown): string {
    if (e instanceof Error) {
        return e.message
    }
    return String(e)
}

/**
 * Runs async tasks one at a time, in call order. Used so that several connections
 * asking for credentials at once (e.g. a folder and a terminal on reload) get one
 * input box after another instead of fighting over the single QuickInput (UI-28).
 */
export class SerialQueue {
    private tail: Promise<unknown> = Promise.resolve()

    run<T> (task: () => Promise<T>): Promise<T> {
        const result = this.tail.then(task, task)
        this.tail = result.catch(() => undefined)
        return result
    }
}

/** At most `limit` tasks run at once; the rest wait in call order (SFTP-22). */
export class Semaphore {
    private active = 0
    private waiting: (() => void)[] = []

    constructor (private readonly limit: number) { }

    get running (): number {
        return this.active
    }

    async run<T> (task: () => Promise<T>): Promise<T> {
        if (this.active >= this.limit) {
            await new Promise<void>(resolve => this.waiting.push(resolve))
        }
        this.active++
        try {
            return await task()
        } finally {
            this.active--
            this.waiting.shift()?.()
        }
    }
}

/** Runs `fn` over `items` with at most `limit` in flight; keeps result order. */
export async function mapLimit<T, R> (items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length)
    let next = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++
            results[i] = await fn(items[i])
        }
    })
    await Promise.all(workers)
    return results
}
