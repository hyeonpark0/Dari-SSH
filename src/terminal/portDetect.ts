/**
 * Finds local web addresses in terminal output ("http://localhost:3000", "Listening on
 * http://0.0.0.0:8080/app") so the server port can be forwarded to this PC — like VS Code Remote's
 * automatic port forwarding, but only offered, never done silently.
 * No `vscode` import (unit tested).
 */
import { stripAnsi } from '../core/log'

export interface DetectedPort {
    port: number
    /** Path and query after the port, e.g. "/app?x=1" ('' when none) */
    path: string
    https: boolean
}

/** Addresses that mean "this machine" on the server */
const LOCAL_HOST = '(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\]|\\[::\\])'
const URL = new RegExp(`\\b(https?)://${LOCAL_HOST}:(\\d{2,5})(/[^\\s"'<>)\\]]*)?`, 'gi')

/** Ports that are almost never web apps someone wants to open (SSH itself, X11) */
const IGNORED = new Set([22, 6010, 6011, 6012])

export class PortDetector {
    private tail = ''
    private readonly seen = new Set<number>()

    /** Feed terminal output; returns ports seen for the first time. */
    feed (output: string): DetectedPort[] {
        // Keep a little of the previous chunk so an address split between chunks is still found
        const text = this.tail + stripAnsi(output)
        this.tail = text.slice(-200)
        const found: DetectedPort[] = []
        for (const m of text.matchAll(URL)) {
            const port = Number(m[2])
            if (port < 1 || port > 65535 || IGNORED.has(port) || this.seen.has(port)) {
                continue
            }
            this.seen.add(port)
            found.push({ port, path: (m[3] ?? '').replace(/[.,;:]+$/, ''), https: m[1].toLowerCase() === 'https' })
        }
        return found
    }

    /** Offer this port again later (e.g. the user dismissed the notification) */
    forget (port: number): void {
        this.seen.delete(port)
    }
}
