/**
 * ZModem sessions on top of src/terminal/zmodem.ts: receiving what `sz` sends and sending to `rz`.
 * No vscode imports. The pty feeds the server's bytes in and writes what the session sends; the UI
 * layer gives the files (sinks to write to, sources to read from) and shows progress.
 *
 * The protocol never waits for the user: received files go to a sink the UI opens at once (a temporary
 * file), so a slow save dialog cannot make `sz` time out.
 */
import {
    ABORT_SEQUENCE, binaryHeader, CANFC32, CANFDX, CANOVIO, crc32, dataSubpacket, ESCCTL, FileOffer, fileInfo,
    flagBytes, headerPosition, hexHeader, parseFileInfo, positionBytes, SUBPACKET_SIZE, ZABORT, ZACK, ZCAN, ZCBIN,
    ZCOMMAND, ZCRC, ZCRCE, ZCRCG, ZCRCQ, ZCRCW, ZDATA, ZEOF, ZEvent, ZFERR, ZFILE, ZFIN, ZHeader, ZmodemStartKind,
    ZDLE, ZNAK, ZReader, ZRINIT, ZRPOS, ZRQINIT, ZSINIT, ZSKIP,
} from './zmodem'
import { t } from '../core/l10n'

/** Where the session writes to the server */
export interface ZmodemIo {
    /** false: the channel buffers, wait for whenWritable() before writing much more */
    write (data: Buffer): boolean
    whenWritable (): Promise<void>
}

export interface FileSink {
    write (chunk: Buffer): void
    /** The file is complete */
    close (): Promise<void>
    /** The transfer of this file failed: remove what was written */
    abort (): Promise<void>
}

/** SEC-40: how much received data may wait in temporary files while the user has not chosen where to save */
export const UNDECIDED_LIMIT = 1024 ** 3

/**
 * SEC-40: wraps a sink so the data of files whose destination is not decided yet (the save dialog
 * is open) stays under a shared budget. Over it, the data is dropped and `onOverflow` runs once
 * (the transfer is cancelled): a server can't fill the disk while a dialog waits.
 */
export function limitUndecided (sink: FileSink, budget: { used: number, limit: number }, undecided: () => boolean, onOverflow: () => void): FileSink {
    let own = 0
    let over = false
    const release = (): void => {
        budget.used -= own
        own = 0
    }
    return {
        write: chunk => {
            if (over) {
                return
            }
            if (undecided()) {
                own += chunk.length
                budget.used += chunk.length
                if (budget.used > budget.limit) {
                    over = true
                    onOverflow()
                    return
                }
            } else if (own) {
                release()
            }
            sink.write(chunk)
        },
        close: () => {
            release()
            return sink.close()
        },
        abort: () => {
            release()
            return sink.abort()
        },
    }
}

export interface FileSource {
    /** Name sent to the server (no folders) */
    name: string
    size: number
    mtime?: Date
    read (offset: number, length: number): Promise<Buffer>
    close? (): Promise<void>
}

export interface TransferProgress {
    file: string
    /** 1-based */
    index: number
    /** Number of files, when known */
    count?: number
    fileBytes: number
    fileSize?: number
    /** All files so far */
    bytes: number
}

export type FileStatus = 'done' | 'skipped' | 'failed'

export interface TransferFile {
    name: string
    size?: number
    bytes: number
    status: FileStatus
}

export interface TransferResult {
    kind: ZmodemStartKind
    status: 'done' | 'cancelled' | 'failed'
    error?: string
    files: TransferFile[]
    /** Bytes of file data moved */
    bytes: number
    ms: number
}

export interface SessionOptions {
    io: ZmodemIo
    /** The session is over; `rest` is what the server printed after it (back to the terminal) */
    onEnd (result: TransferResult, rest: Buffer): void
    progress? (p: TransferProgress): void
    /** Receiving: no frame from `sz` for this long ends the session (default 60 s) */
    idleMs?: number
    /** Sending: how long to wait for each answer of `rz` (default 30 s) */
    replyMs?: number
    /** Sending: a ZRINIT older than this (default 8 s) may be from an rz that gave up; wait for the next */
    freshMs?: number
    /** Sending: how long to wait for that next ZRINIT (default 12 s; rz repeats it every 10 s) */
    rzRepeatMs?: number
    /** After a cancel: the line must be quiet this long before the terminal gets it back (default 0.5 s) */
    drainMs?: number
}

export class TransferError extends Error { }

/** What the server printed after the last frame, without the end of a hex header, the rest of an abort (CAN, BS) and lrzsz's "OO" */
export function shellOutputAfter (tail: Buffer): Buffer {
    let i = 0
    while (i < tail.length && [0x0d, 0x0a, 0x8a, 0x11, 0x18, 0x08].includes(tail[i])) {
        i++
    }
    if (tail[i] === 0x4f && tail[i + 1] === 0x4f) {
        i += 2
    }
    // Abort sequences (CAN…, then the backspaces that wipe them) are not output
    const out: number[] = []
    for (; i < tail.length; i++) {
        if (tail[i] === ZDLE) {
            while (tail[i + 1] === ZDLE) {
                i++
            }
            while (tail[i + 1] === 0x08) {
                i++
            }
            continue
        }
        out.push(tail[i])
    }
    return Buffer.from(out)
}

/** After a cancel, what still arrives (data on its way, then the shell): the text after the last binary byte */
export function shellOutputAfterGarbage (buf: Buffer): Buffer {
    let cut = 0
    for (let i = 0; i < buf.length; i++) {
        const c = buf[i]
        if ((c < 0x20 && c !== 0x0d && c !== 0x0a && c !== 0x09 && c !== 0x1b && c !== 0x07 && c !== 0x08) || c === 0x7f) {
            // ZDLE: the escaped byte after it is binary too
            cut = c === ZDLE ? Math.min(buf.length, i + 2) : i + 1
        }
    }
    // High bytes that do not start a valid UTF-8 character are binary too
    while (cut < buf.length && buf[cut] >= 0x80 && !utf8At(buf, cut)) {
        cut++
    }
    return shellOutputAfter(buf.subarray(cut))
}

/** A complete, valid UTF-8 multi-byte character starts at `i` */
function utf8At (buf: Buffer, i: number): boolean {
    const c = buf[i]
    const n = c >= 0xc2 && c <= 0xdf ? 1 : c >= 0xe0 && c <= 0xef ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : -1
    if (n < 0) {
        return false
    }
    for (let k = 1; k <= n; k++) {
        if (i + k >= buf.length || (buf[i + k] & 0xc0) !== 0x80) {
            return false
        }
    }
    return true
}

abstract class ZmodemSession {
    protected readonly reader = new ZReader()
    protected readonly files: TransferFile[] = []
    protected bytes = 0
    private readonly started = Date.now()
    /** The protocol has stopped (done, failed or cancelled) */
    private stopped = false
    /** onEnd was called */
    private ended = false
    protected cancelled?: string
    /** After we cancelled: bytes still arriving are kept out of the terminal until the line is quiet */
    private drain?: { status: TransferResult['status'], error?: string, data: Buffer[], size: number, quiet?: ReturnType<typeof setTimeout>, max: ReturnType<typeof setTimeout> }

    constructor (readonly kind: ZmodemStartKind, protected readonly opts: SessionOptions) { }

    /** The protocol has stopped (the session may still drain what is on its way) */
    get isOver (): boolean {
        return this.stopped
    }

    /** Bytes from the server */
    feed (data: Buffer): void {
        const drain = this.drain
        if (drain) {
            drain.data.push(Buffer.from(data))
            drain.size += data.length
            while (drain.size > 65536 && drain.data.length > 1) {
                drain.size -= drain.data.shift()!.length
            }
            this.armDrain()
            return
        }
        if (!this.stopped) {
            this.onData(data)
        }
    }

    protected abstract onData (data: Buffer): void

    /**
     * Stops the transfer. `reason` undefined = the user cancelled. With `notifyServer` (the default)
     * the abort sequence goes to the server and what is still on its way is dropped until the line is
     * quiet; without (the server cancelled, the channel is gone) the session ends at once.
     */
    cancel (reason?: string, notifyServer = true): void {
        if (this.stopped) {
            return
        }
        this.stopped = true
        this.cancelled = reason ?? t('cancelled')
        this.cleanup()
        const status = reason ? 'failed' : 'cancelled'
        if (!notifyServer) {
            const tail = this.reader.tail
            this.report(status, reason, this.reader.cancelledInFrame ? shellOutputAfterGarbage(tail) : shellOutputAfter(tail))
            return
        }
        this.opts.io.write(ABORT_SEQUENCE)
        const max = setTimeout(() => this.endDrain(), 5000)
        this.drain = { status, error: reason, data: [], size: 0, max }
        this.armDrain()
    }

    private armDrain (): void {
        const drain = this.drain!
        clearTimeout(drain.quiet)
        drain.quiet = setTimeout(() => this.endDrain(), this.opts.drainMs ?? 500)
    }

    private endDrain (): void {
        const drain = this.drain
        if (!drain) {
            return
        }
        this.drain = undefined
        clearTimeout(drain.quiet)
        clearTimeout(drain.max)
        this.report(drain.status, drain.error, shellOutputAfterGarbage(Buffer.concat(drain.data)))
    }

    protected write (data: Buffer): boolean {
        return this.stopped ? true : this.opts.io.write(data)
    }

    /** The protocol is over (done or failed without anything to tell the server) */
    protected end (status: TransferResult['status'], error?: string): void {
        if (this.stopped) {
            return
        }
        this.stopped = true
        this.cleanup()
        this.report(status, error, shellOutputAfter(this.reader.tail))
    }

    private report (status: TransferResult['status'], error: string | undefined, rest: Buffer): void {
        if (this.ended) {
            return
        }
        this.ended = true
        const result: TransferResult = { kind: this.kind, status, files: this.files, bytes: this.bytes, ms: Date.now() - this.started }
        if (error) {
            result.error = error
        }
        this.opts.onEnd(result, rest)
    }

    protected cleanup (): void { }
}

// ---- receiving (the server runs sz) --------------------------------------------------------

export interface ReceiveHandler {
    /** A sink for this file, or undefined to skip it (ZSKIP). `index` is 1-based. */
    open (offer: FileOffer, index: number): Promise<FileSink | undefined>
}

interface Incoming {
    offer: FileOffer
    sink: FileSink
    pos: number
    entry: TransferFile
}

/** Our ZRINIT: full duplex, can overlap I/O, CRC-32, no buffer limit */
const RECEIVER_FLAGS = CANFDX | CANOVIO | CANFC32

export class ZmodemReceiver extends ZmodemSession {
    private queue: Promise<void> = Promise.resolve()
    private expect: 'none' | 'sinit' | 'file' | 'data' = 'none'
    private file?: Incoming
    /** Data of a frame at the wrong position is dropped until the right ZDATA comes */
    private discarding = false
    private idleTimer?: ReturnType<typeof setTimeout>
    private finishing = false

    /** `flags`: the ZRINIT capabilities we announce (tests use others) */
    constructor (opts: SessionOptions, private readonly handler: ReceiveHandler, private readonly flags = RECEIVER_FLAGS) {
        super('receive', opts)
    }

    /** Answers the ZRQINIT that started the session */
    start (): void {
        this.touch()
        // After the bytes that came with ZRQINIT: sz that cannot open its file sends ZRQINIT and its
        // abort together, and a ZRINIT then would be typed into the shell
        queueMicrotask(() => {
            if (!this.isOver) {
                this.sendZrinit()
            }
        })
    }

    protected onData (data: Buffer): void {
        this.touch()
        for (const ev of this.reader.feed(data)) {
            if (ev.kind === 'cancel') {
                // At once, not after the queue: nothing more may be written to the server
                this.abortFile()
                this.cancel(t('cancelled by the server'), false)
                return
            }
            this.queue = this.queue.then(() => this.isOver ? undefined : this.handle(ev)).catch(e => this.fail(e))
        }
    }

    private touch (): void {
        clearTimeout(this.idleTimer)
        if (!this.finishing) {
            const ms = this.opts.idleMs ?? 60000
            this.idleTimer = setTimeout(() => this.cancel(t('no answer from the server for {0} seconds', Math.round(ms / 1000))), ms)
        }
    }

    private fail (e: unknown): void {
        this.abortFile()
        this.cancel(e instanceof Error ? e.message : String(e))
    }

    /** The file being received is incomplete: remove it */
    private abortFile (): void {
        if (this.file) {
            this.file.entry.status = 'failed'
            void this.file.sink.abort().catch(() => undefined)
            this.file = undefined
        }
    }

    protected override cleanup (): void {
        clearTimeout(this.idleTimer)
        if (this.cancelled) {
            this.abortFile()
        }
    }

    private sendZrinit (): void {
        this.write(hexHeader(ZRINIT, flagBytes(this.flags)))
    }

    private sendPos (type: number, pos: number): void {
        this.write(hexHeader(type, positionBytes(pos)))
    }

    private async handle (ev: ZEvent): Promise<void> {
        switch (ev.kind) {
            case 'cancel':
                this.abortFile()
                this.cancel(t('cancelled by the server'), false)
                return
            case 'badHeader':
                if (this.file) {
                    this.discarding = true
                    this.sendPos(ZRPOS, this.file.pos)
                } else {
                    this.write(hexHeader(ZNAK, [0, 0, 0, 0]))
                }
                return
            case 'header':
                return this.header(ev.header)
            case 'data':
                return this.data(ev.data, ev.end, ev.crcOk)
        }
    }

    private async header (h: ZHeader): Promise<void> {
        this.expect = 'none'
        switch (h.type) {
            case ZRQINIT:
                if (!this.file) {
                    this.sendZrinit()
                }
                return
            case ZSINIT:
                this.expect = 'sinit'
                return
            case ZFILE:
                this.expect = 'file'
                return
            case ZDATA: {
                const pos = headerPosition(h.bytes)
                if (!this.file) {
                    this.discarding = true
                    this.sendZrinit()
                } else if (pos !== this.file.pos) {
                    this.discarding = true
                    this.sendPos(ZRPOS, this.file.pos)
                } else {
                    this.discarding = false
                    this.expect = 'data'
                }
                return
            }
            case ZEOF: {
                const pos = headerPosition(h.bytes)
                if (!this.file) {
                    // A repeated ZEOF of a file we finished: our ZRINIT got lost
                    this.sendZrinit()
                    return
                }
                if (pos !== this.file.pos) {
                    return // stale; the data still to come brings us there
                }
                const f = this.file
                this.file = undefined
                await f.sink.close()
                f.entry.status = 'done'
                this.sendZrinit()
                return
            }
            case ZFIN:
                this.finishing = true
                clearTimeout(this.idleTimer)
                this.write(hexHeader(ZFIN, [0, 0, 0, 0]))
                // lrzsz answers with "OO"; wait a moment so it does not reach the shell's output
                for (let i = 0; i < 25 && !this.reader.tail.includes('OO'); i++) {
                    await new Promise(r => setTimeout(r, 20))
                }
                this.end(this.files.some(f => f.status === 'failed') ? 'failed' : 'done')
                return
            case ZCOMMAND:
                // Never run a command the server sends (sz -c)
                throw new TransferError(t('the server asked to run a command on this PC (refused)'))
            case ZFERR:
                throw new TransferError(t('the server could not read the file'))
            case ZABORT:
            case ZCAN:
                throw new TransferError(t('cancelled by the server'))
            default:
                return // ZACK, ZNAK, … nothing to do
        }
    }

    private async data (data: Buffer, end: number, crcOk: boolean): Promise<void> {
        const expect = this.expect
        if (end === ZCRCE || end === ZCRCW || !crcOk) {
            this.expect = 'none'
        }
        switch (expect) {
            case 'sinit':
                if (crcOk) {
                    this.write(hexHeader(ZACK, [0, 0, 0, 0]))
                }
                return
            case 'file':
                if (!crcOk) {
                    this.write(hexHeader(ZNAK, [0, 0, 0, 0]))
                    return
                }
                return this.offer(parseFileInfo(data))
            case 'data': {
                const f = this.file
                if (!f || this.discarding) {
                    return
                }
                if (!crcOk) {
                    this.discarding = true
                    this.sendPos(ZRPOS, f.pos)
                    return
                }
                if (data.length) {
                    f.sink.write(data)
                    f.pos += data.length
                    f.entry.bytes = f.pos
                    this.bytes += data.length
                    this.opts.progress?.({ file: f.offer.name, index: this.files.length, count: this.count(f.offer), fileBytes: f.pos, fileSize: f.offer.size, bytes: this.bytes })
                }
                if (end === ZCRCQ || end === ZCRCW) {
                    this.sendPos(ZACK, f.pos)
                }
                return
            }
            default:
                return
        }
    }

    private count (offer: FileOffer): number | undefined {
        return offer.filesLeft ? this.files.length - 1 + offer.filesLeft : undefined
    }

    private async offer (offer: FileOffer): Promise<void> {
        if (this.file) {
            if (this.file.offer.name === offer.name) {
                // sz sent ZFILE again before it got our ZRPOS
                this.sendPos(ZRPOS, this.file.pos)
                return
            }
            // A new file without ZEOF for the previous one: that one is incomplete
            this.file.entry.status = 'failed'
            await this.file.sink.abort()
            this.file = undefined
        }
        const entry: TransferFile = { name: offer.name, size: offer.size, bytes: 0, status: 'skipped' }
        this.files.push(entry)
        const sink = await this.handler.open(offer, this.files.length)
        if (this.isOver) {
            await sink?.abort()
            return
        }
        if (!sink) {
            this.write(hexHeader(ZSKIP, [0, 0, 0, 0]))
            return
        }
        this.file = { offer, sink, pos: 0, entry }
        this.discarding = false
        this.opts.progress?.({ file: offer.name, index: this.files.length, count: this.count(offer), fileBytes: 0, fileSize: offer.size, bytes: this.bytes })
        this.sendPos(ZRPOS, 0)
    }
}

// ---- sending (the server runs rz) ----------------------------------------------------------

export class ZmodemSender extends ZmodemSession {
    private inbox: ZEvent[] = []
    private wake?: () => void
    private use32: boolean
    private escapeControl: boolean
    /** Receiver buffer size from ZRINIT (0 = can take a stream) */
    private window: number
    private lastZrinit = Date.now()

    constructor (opts: SessionOptions, zrinit: ZHeader) {
        super('send', opts)
        const zf0 = zrinit.bytes[3]
        this.use32 = !!(zf0 & CANFC32)
        this.escapeControl = !!(zf0 & ESCCTL)
        const buf = zrinit.bytes[0] | (zrinit.bytes[1] << 8)
        this.window = buf || (zf0 & CANOVIO && zf0 & CANFDX ? 0 : SUBPACKET_SIZE)
    }

    protected onData (data: Buffer): void {
        for (const ev of this.reader.feed(data)) {
            if (ev.kind === 'header' && ev.header.type === ZRINIT) {
                this.lastZrinit = Date.now()
                this.applyZrinit(ev.header)
            }
            if (ev.kind === 'cancel') {
                this.cancel(t('cancelled by the server'), false)
                return
            }
            this.inbox.push(ev)
        }
        this.wake?.()
    }

    private applyZrinit (h: ZHeader): void {
        const zf0 = h.bytes[3]
        this.use32 = !!(zf0 & CANFC32)
        this.escapeControl = !!(zf0 & ESCCTL)
    }

    protected override cleanup (): void {
        this.wake?.()
    }

    /** Waits for the next header (or throws on timeout / end) */
    private async next (timeoutMs: number): Promise<ZHeader | undefined> {
        const until = Date.now() + timeoutMs
        for (;;) {
            if (this.isOver) {
                throw new TransferError(this.cancelled ?? t('cancelled'))
            }
            const ev = this.inbox.shift()
            if (ev?.kind === 'header') {
                return ev.header
            }
            if (ev) {
                continue // data subpackets, bad headers: nothing a sender acts on
            }
            const left = until - Date.now()
            if (left <= 0) {
                return undefined
            }
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, left)
                this.wake = () => {
                    clearTimeout(timer)
                    resolve()
                }
            })
            this.wake = undefined
        }
    }

    /** A ZRPOS / ZSKIP that arrived while we were sending data (removed from the inbox) */
    private interruption (): ZHeader | undefined {
        const i = this.inbox.findIndex(ev => ev.kind === 'header' && (ev.header.type === ZRPOS || ev.header.type === ZSKIP))
        if (i < 0) {
            return undefined
        }
        const ev = this.inbox.splice(0, i + 1)[i]
        return ev.kind === 'header' ? ev.header : undefined
    }

    private async send (data: Buffer): Promise<void> {
        if (this.isOver) {
            throw new TransferError(this.cancelled ?? t('cancelled'))
        }
        if (!this.opts.io.write(data)) {
            await this.opts.io.whenWritable()
        }
    }

    private header (type: number, bytes: number[]): Buffer {
        return binaryHeader(type, bytes, this.use32, this.escapeControl)
    }

    /**
     * Sends the files (rz must be waiting: the session started on its ZRINIT). Resolves when the
     * session is over (the result also goes to onEnd).
     */
    async run (sources: FileSource[]): Promise<void> {
        try {
            await this.waitForReceiver()
            let bytesLeft = sources.reduce((n, s) => n + s.size, 0)
            for (let i = 0; i < sources.length; i++) {
                const src = sources[i]
                const entry: TransferFile = { name: src.name, size: src.size, bytes: 0, status: 'failed' }
                this.files.push(entry)
                try {
                    entry.status = await this.sendFile(src, entry, i + 1, sources.length, bytesLeft)
                } finally {
                    await src.close?.().catch(() => undefined)
                }
                bytesLeft -= src.size
            }
            await this.finish()
            this.end(this.files.some(f => f.status === 'failed') ? 'failed' : 'done')
        } catch (e) {
            if (!this.isOver) {
                this.cancel(e instanceof Error ? e.message : String(e))
            }
        }
    }

    /** Nothing to send (the user cancelled the file picker): stop rz */
    skipAll (): void {
        this.cancel()
    }

    /**
     * rz sends ZRINIT about every 10 seconds and gives up after a while. If the last one is old (the
     * user took time to pick files), wait for the next so nothing is typed into a shell when rz is gone.
     */
    private async waitForReceiver (): Promise<void> {
        if (Date.now() - this.lastZrinit < (this.opts.freshMs ?? 8000)) {
            this.inbox = []
            return
        }
        this.inbox = []
        for (;;) {
            const h = await this.next(this.opts.rzRepeatMs ?? 12000)
            if (!h) {
                throw new TransferError(t('rz is no longer waiting'))
            }
            if (h.type === ZRINIT) {
                this.inbox = []
                return
            }
        }
    }

    /** `index` counts from 1 */
    private async sendFile (src: FileSource, entry: TransferFile, index: number, count: number, bytesLeft: number): Promise<FileStatus> {
        const start = await this.offerFile(src, fileInfo(src.name, src.size, src.mtime, count - index + 1, bytesLeft))
        if (start === 'skipped') {
            return 'skipped'
        }
        let pos = start
        for (;;) {
            const stop = await this.sendData(src, entry, pos, index, count)
            if (stop) {
                if (stop.type === ZSKIP) {
                    return 'skipped'
                }
                pos = headerPosition(stop.bytes)
                continue
            }
            const answer = await this.waitAfterEof(src)
            if (answer.type === ZRINIT) {
                return 'done'
            }
            if (answer.type === ZSKIP) {
                return 'skipped'
            }
            pos = headerPosition(answer.bytes)
        }
    }

    /** Offers the file (ZFILE with `info`) until rz answers: the position to send from, or 'skipped' */
    private async offerFile (src: FileSource, info: Buffer): Promise<number | 'skipped'> {
        const offer = (): Promise<void> => this.send(Buffer.concat([
            this.header(ZFILE, flagBytes(ZCBIN)),
            dataSubpacket(info, ZCRCW, this.use32, this.escapeControl),
        ]))
        await offer()
        for (let tries = 0; ;) {
            const h = await this.next(this.opts.replyMs ?? 30000)
            if (!h || h.type === ZNAK || h.type === ZRINIT) {
                // No answer, a garbled ZFILE (ZNAK) or rz still asking (ZRINIT): offer again
                if (++tries > 5) {
                    throw new TransferError(t('rz did not answer'))
                }
                await offer()
                continue
            }
            switch (h.type) {
                case ZRPOS:
                    return headerPosition(h.bytes)
                case ZSKIP:
                    return 'skipped'
                case ZCRC:
                    await this.send(hexHeader(ZCRC, positionBytes(await fileCrc(src))))
                    break
                case ZFIN: case ZABORT: case ZCAN: case ZFERR:
                    throw new TransferError(t('cancelled by the server'))
                default:
                    break
            }
        }
    }

    /** Sends the file from `pos`, then ZEOF; returns a ZRPOS / ZSKIP that interrupted it */
    private async sendData (src: FileSource, entry: TransferFile, pos: number, index: number, count: number): Promise<ZHeader | undefined> {
        // A ZDATA header must be followed by data: nothing left (empty file) = only ZEOF
        if (pos < src.size) {
            await this.send(this.header(ZDATA, positionBytes(pos)))
        }
        let sinceAck = 0
        while (pos < src.size) {
            const stop = this.interruption()
            if (stop) {
                return stop
            }
            const chunk = await src.read(pos, Math.min(SUBPACKET_SIZE, src.size - pos))
            if (!chunk.length) {
                throw new TransferError(t('{0}: the file got shorter while sending', src.name))
            }
            pos += chunk.length
            sinceAck += chunk.length
            const last = pos >= src.size
            const wait = !last && this.window > 0 && sinceAck >= this.window
            await this.send(dataSubpacket(chunk, last ? ZCRCE : wait ? ZCRCW : ZCRCG, this.use32, this.escapeControl))
            entry.bytes = Math.max(entry.bytes, pos)
            this.bytes = this.files.reduce((n, f) => n + f.bytes, 0)
            this.opts.progress?.({ file: src.name, index, count, fileBytes: pos, fileSize: src.size, bytes: this.bytes })
            if (wait) {
                // A receiver with a small buffer: it acknowledges the frame before the next one
                sinceAck = 0
                const stop = await this.waitForAck()
                if (stop) {
                    return stop
                }
                await this.send(this.header(ZDATA, positionBytes(pos)))
            }
        }
        await this.send(this.header(ZEOF, positionBytes(src.size)))
        return undefined
    }

    /** After a ZCRCW frame: undefined once rz acknowledges it (ZACK), or the ZRPOS / ZSKIP it sent instead */
    private async waitForAck (): Promise<ZHeader | undefined> {
        for (;;) {
            const h = await this.next(this.opts.replyMs ?? 30000)
            if (!h) {
                throw new TransferError(t('rz did not answer'))
            }
            if (h.type === ZRPOS || h.type === ZSKIP) {
                return h
            }
            if (h.type === ZACK) {
                return undefined
            }
            if (endsSession(h)) {
                throw new TransferError(t('cancelled by the server'))
            }
        }
    }

    private async waitAfterEof (src: FileSource): Promise<ZHeader> {
        for (let tries = 0; ;) {
            const h = await this.next(this.opts.replyMs ?? 30000)
            if (!h || h.type === ZNAK) {
                if (++tries > 3) {
                    throw new TransferError(t('rz did not answer'))
                }
                await this.send(this.header(ZEOF, positionBytes(src.size)))
                continue
            }
            if (h.type === ZRINIT || h.type === ZSKIP || h.type === ZRPOS) {
                return h
            }
            if (endsSession(h)) {
                throw new TransferError(t('cancelled by the server'))
            }
        }
    }

    private async finish (): Promise<void> {
        for (let tries = 0; tries < 3; tries++) {
            await this.send(hexHeader(ZFIN, [0, 0, 0, 0]))
            for (;;) {
                const h = await this.next(5000)
                if (!h) {
                    break
                }
                if (h.type === ZFIN) {
                    this.write(Buffer.from('OO', 'latin1'))
                    return
                }
            }
        }
        // rz ended without answering: the files are there, nothing more to do
    }
}

/** rz ended the session (ZFIN) or gave up on it while we still had a file to send */
function endsSession (h: ZHeader): boolean {
    return h.type === ZFIN || h.type === ZABORT || h.type === ZCAN || h.type === ZFERR
}

async function fileCrc (src: FileSource): Promise<number> {
    let crc = 0
    for (let pos = 0; pos < src.size;) {
        const chunk = await src.read(pos, Math.min(65536, src.size - pos))
        if (!chunk.length) {
            break
        }
        crc = crc32(chunk, crc)
        pos += chunk.length
    }
    return crc
}
