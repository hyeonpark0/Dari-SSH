/**
 * Minimal event emitter with the same listener shape as `vscode.Event`, so modules under
 * `src/core`, `src/config` (except profileStore), `src/ssh` and `src/sftp/sftpOps` stay free of
 * the `vscode` import and can be unit/integration tested in plain Node.
 */
export interface Disposable {
    dispose(): void
}

export type Listener<T> = (value: T) => void

export type Event<T> = (listener: Listener<T>) => Disposable

export class Emitter<T> {
    private listeners = new Set<Listener<T>>()

    readonly event: Event<T> = listener => {
        this.listeners.add(listener)
        return { dispose: () => this.listeners.delete(listener) }
    }

    fire (value: T): void {
        for (const l of [...this.listeners]) {
            try {
                l(value)
            } catch (e) {
                console.error('Event listener failed', e)
            }
        }
    }

    dispose (): void {
        this.listeners.clear()
    }
}
