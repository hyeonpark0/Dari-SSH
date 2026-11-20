/**
 * A small tar implementation for archive transfers (`dari.downloadArchive` / `dari.uploadArchive`):
 * a header writer (ustar, with PAX extended headers for long names, long link targets and big sizes)
 * and a streaming reader (ustar, PAX `x`/`g`, GNU `L`/`K` long names, base-256 numbers) that hands
 * entries and their data to a sink without keeping the archive in memory.
 * No `vscode` import (unit tested).
 */

export const BLOCK = 512

export type TarEntryType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'other'

export interface TarHeader {
    /** Path inside the archive with "/" separators (directories may end with "/") */
    path: string
    type: TarEntryType
    /** Permission bits (mode & 0o7777) */
    mode: number
    /** Data size in bytes (0 for directories and links) */
    size: number
    /** Modification time in seconds since the epoch */
    mtime: number
    /** Target of a symlink or hard link */
    linkname: string
}

/** Receives what the reader finds; every call is awaited before the reader goes on (backpressure). */
export interface TarSink {
    entry (header: TarHeader): Promise<void> | void
    data (chunk: Buffer): Promise<void> | void
    endEntry (): Promise<void> | void
}

export class TarFormatError extends Error {
    constructor (message: string) {
        super(message)
        this.name = 'TarFormatError'
    }
}

// ---------------------------------------------------------------- writing

const MAX_OCTAL_11 = 0o77777777777
/** Largest PAX / GNU long-name body accepted when reading */
const MAX_META = 1024 * 1024

function writeString (block: Buffer, offset: number, length: number, s: string): void {
    const bytes = Buffer.from(s, 'utf8')
    bytes.copy(block, offset, 0, Math.min(bytes.length, length))
}

function writeOctal (block: Buffer, offset: number, length: number, n: number): void {
    const s = Math.max(0, Math.floor(n)).toString(8).padStart(length - 1, '0')
    block.write(s.slice(-(length - 1)) + '\0', offset, length, 'ascii')
}

function headerChecksum (block: Buffer): number {
    let sum = 0
    for (let i = 0; i < BLOCK; i++) {
        sum += i >= 148 && i < 156 ? 0x20 : block[i]
    }
    return sum
}

function typeFlag (type: TarEntryType): string {
    switch (type) {
        case 'directory': return '5'
        case 'symlink': return '2'
        case 'hardlink': return '1'
        default: return '0'
    }
}

function rawHeader (name: string, flag: string, h: { mode: number, size: number, mtime: number, linkname: string }): Buffer {
    const block = Buffer.alloc(BLOCK)
    writeString(block, 0, 100, name)
    writeOctal(block, 100, 8, h.mode & 0o7777)
    writeOctal(block, 108, 8, 0) // uid: whoever extracts owns the files
    writeOctal(block, 116, 8, 0) // gid
    writeOctal(block, 124, 12, Math.min(h.size, MAX_OCTAL_11))
    writeOctal(block, 136, 12, Math.min(Math.max(0, h.mtime), MAX_OCTAL_11))
    block.write(flag, 156, 1, 'ascii')
    writeString(block, 157, 100, h.linkname)
    block.write('ustar\0', 257, 6, 'ascii')
    block.write('00', 263, 2, 'ascii')
    writeOctal(block, 329, 8, 0)
    writeOctal(block, 337, 8, 0)
    const sum = headerChecksum(block)
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    return block
}

/** One PAX record: "<length> <key>=<value>\n", where length counts the whole record in bytes. */
export function paxRecord (key: string, value: string): string {
    const rest = ` ${key}=${value}\n`
    const restBytes = Buffer.byteLength(rest, 'utf8')
    let len = restBytes + 1
    while (String(len).length + restBytes !== len) {
        len = String(len).length + restBytes
    }
    return `${len}${rest}`
}

/** Zero bytes that fill `size` up to a whole block */
export function padding (size: number): Buffer {
    const rest = size % BLOCK
    return Buffer.alloc(rest ? BLOCK - rest : 0)
}

/**
 * Header block(s) for an entry: a PAX extended header first when the path or link target is longer
 * than the ustar fields (100 bytes) or the size does not fit in 11 octal digits.
 */
export function encodeHeader (h: TarHeader): Buffer {
    let name = h.path
    if (h.type === 'directory' && !name.endsWith('/')) {
        name += '/'
    }
    const size = h.type === 'file' ? h.size : 0
    const records: string[] = []
    if (Buffer.byteLength(name, 'utf8') > 100) {
        records.push(paxRecord('path', name))
    }
    if (Buffer.byteLength(h.linkname, 'utf8') > 100) {
        records.push(paxRecord('linkpath', h.linkname))
    }
    if (size > MAX_OCTAL_11) {
        records.push(paxRecord('size', String(size)))
    }
    const main = rawHeader(name, typeFlag(h.type), { mode: h.mode, size, mtime: h.mtime, linkname: h.linkname })
    if (!records.length) {
        return main
    }
    const body = Buffer.from(records.join(''), 'utf8')
    const pax = rawHeader('././@PaxHeader', 'x', { mode: 0o644, size: body.length, mtime: h.mtime, linkname: '' })
    return Buffer.concat([pax, body, padding(body.length), main])
}

/** Two zero blocks end an archive */
export function endOfArchive (): Buffer {
    return Buffer.alloc(BLOCK * 2)
}

// ---------------------------------------------------------------- reading

function readString (block: Buffer, offset: number, length: number): string {
    const field = block.subarray(offset, offset + length)
    const nul = field.indexOf(0)
    return field.subarray(0, nul < 0 ? length : nul).toString('utf8')
}

/** Octal number field, or GNU base-256 when the high bit of the first byte is set */
export function readNumber (block: Buffer, offset: number, length: number): number {
    const field = block.subarray(offset, offset + length)
    if (field[0] & 0x80) {
        let n = field[0] & 0x7f
        for (let i = 1; i < field.length; i++) {
            n = n * 256 + field[i]
        }
        return n
    }
    const s = field.toString('ascii').replace(/\0.*$/s, '').trim()
    if (!s) {
        return 0
    }
    if (!/^[0-7]+$/.test(s)) {
        throw new TarFormatError(`bad number field "${s}"`)
    }
    return parseInt(s, 8)
}

/** PAX records "<len> key=value\n" → map (lengths are in bytes) */
export function parsePax (body: Buffer): Map<string, string> {
    const out = new Map<string, string>()
    let pos = 0
    while (pos < body.length) {
        const space = body.indexOf(0x20, pos)
        if (space < 0) {
            break
        }
        const len = parseInt(body.subarray(pos, space).toString('ascii'), 10)
        if (!(len > 0) || pos + len > body.length) {
            throw new TarFormatError('bad PAX header')
        }
        const record = body.subarray(space + 1, pos + len - 1).toString('utf8')
        const eq = record.indexOf('=')
        if (eq > 0) {
            out.set(record.slice(0, eq), record.slice(eq + 1))
        }
        pos += len
    }
    return out
}

function entryType (flag: string, name: string): TarEntryType | 'pax' | 'paxGlobal' | 'longName' | 'longLink' {
    switch (flag) {
        case '0': case '\0': case '7': case '':
            return name.endsWith('/') ? 'directory' : 'file'
        case '1': return 'hardlink'
        case '2': return 'symlink'
        case '5': return 'directory'
        case 'x': return 'pax'
        case 'g': return 'paxGlobal'
        case 'L': return 'longName'
        case 'K': return 'longLink'
        default: return 'other'
    }
}

type ReaderState =
    | { kind: 'header' }
    | { kind: 'body', remaining: number, pad: number }
    | { kind: 'meta', what: 'pax' | 'paxGlobal' | 'longName' | 'longLink', remaining: number, pad: number, parts: Buffer[] }
    | { kind: 'skip', remaining: number }
    | { kind: 'done' }

/**
 * Streaming tar reader: `push()` chunks as they arrive (awaiting each call), then `end()`, which throws
 * when the archive stopped in the middle (a broken or cancelled transfer).
 */
export class TarReader {
    private state: ReaderState = { kind: 'header' }
    private readonly header = Buffer.alloc(BLOCK)
    private headerFill = 0
    private zeroBlocks = 0
    private pax = new Map<string, string>()
    private longName?: string
    private longLink?: string
    /** Entries handed to the sink */
    entries = 0

    constructor (private readonly sink: TarSink) { }

    async push (chunk: Buffer): Promise<void> {
        let off = 0
        while (off < chunk.length) {
            const st = this.state
            const left = chunk.length - off
            if (st.kind === 'done') {
                return // tar pads archives to whole records after the end marker
            }
            if (st.kind === 'skip') {
                const n = Math.min(st.remaining, left)
                st.remaining -= n
                off += n
                if (st.remaining === 0) {
                    this.state = { kind: 'header' }
                }
                continue
            }
            if (st.kind === 'body') {
                const n = Math.min(st.remaining, left)
                if (n > 0) {
                    await this.sink.data(chunk.subarray(off, off + n))
                }
                st.remaining -= n
                off += n
                if (st.remaining === 0) {
                    await this.sink.endEntry()
                    this.state = st.pad ? { kind: 'skip', remaining: st.pad } : { kind: 'header' }
                }
                continue
            }
            if (st.kind === 'meta') {
                const n = Math.min(st.remaining, left)
                st.parts.push(Buffer.from(chunk.subarray(off, off + n)))
                st.remaining -= n
                off += n
                if (st.remaining === 0) {
                    this.applyMeta(st.what, Buffer.concat(st.parts))
                    this.state = st.pad ? { kind: 'skip', remaining: st.pad } : { kind: 'header' }
                }
                continue
            }
            const n = Math.min(BLOCK - this.headerFill, left)
            chunk.copy(this.header, this.headerFill, off, off + n)
            this.headerFill += n
            off += n
            if (this.headerFill === BLOCK) {
                this.headerFill = 0
                await this.onHeader()
            }
        }
    }

    /** True once the end-of-archive marker was read */
    get complete (): boolean {
        return this.state.kind === 'done' || (this.state.kind === 'header' && this.headerFill === 0 && this.zeroBlocks > 0)
    }

    async end (): Promise<void> {
        if (!this.complete) {
            throw new TarFormatError(this.entries || this.state.kind !== 'header' || this.headerFill
                ? 'the archive ended early (the transfer was cut off)'
                : 'the archive is empty')
        }
    }

    private applyMeta (what: 'pax' | 'paxGlobal' | 'longName' | 'longLink', body: Buffer): void {
        if (what === 'pax') {
            for (const [k, v] of parsePax(body)) {
                this.pax.set(k, v)
            }
        } else if (what === 'longName') {
            this.longName = readString(body, 0, body.length)
        } else if (what === 'longLink') {
            this.longLink = readString(body, 0, body.length)
        }
        // global PAX headers (comments, charset) don't change paths: ignored
    }

    private async onHeader (): Promise<void> {
        const block = this.header
        if (block.every(b => b === 0)) {
            this.zeroBlocks++
            if (this.zeroBlocks >= 2) {
                this.state = { kind: 'done' }
            }
            return
        }
        this.zeroBlocks = 0
        const stored = readNumber(block, 148, 8)
        if (stored !== headerChecksum(block)) {
            throw new TarFormatError(this.entries ? 'damaged archive (bad header checksum)' : 'not a tar archive')
        }
        const magic = block.subarray(257, 263).toString('ascii')
        let name = readString(block, 0, 100)
        if (magic === 'ustar\0') {
            const prefix = readString(block, 345, 155)
            if (prefix) {
                name = `${prefix}/${name}`
            }
        }
        const flag = String.fromCharCode(block[156]).replace('\0', '')
        let size = readNumber(block, 124, 12)
        const kind = entryType(flag, name)
        if (kind === 'pax' || kind === 'paxGlobal' || kind === 'longName' || kind === 'longLink') {
            if (size > MAX_META) {
                throw new TarFormatError('extended header too large')
            }
            const pad = padding(size).length
            this.state = size ? { kind: 'meta', what: kind, remaining: size, pad, parts: [] } : { kind: 'header' }
            return
        }
        const pax = this.pax
        if (pax.has('size')) {
            // SEC-39: a negative, fractional or non-numeric size would move the reader backwards or stall it
            const text = pax.get('size') ?? ''
            size = Number(text)
            if (!/^\d+$/.test(text) || !Number.isSafeInteger(size)) {
                throw new TarFormatError(`bad size in an extended header: ${JSON.stringify(text.slice(0, 40))}`)
            }
        }
        const linkname = readString(block, 157, 100)
        const header: TarHeader = {
            path: pax.get('path') ?? this.longName ?? name,
            type: kind,
            mode: readNumber(block, 100, 8) & 0o7777,
            size,
            mtime: pax.has('mtime') ? Math.floor(Number(pax.get('mtime'))) : readNumber(block, 136, 12),
            linkname: pax.get('linkpath') ?? this.longLink ?? linkname,
        }
        this.pax = new Map()
        this.longName = undefined
        this.longLink = undefined
        // links and directories carry no data in archives we accept, whatever the size field says
        const dataSize = kind === 'file' || kind === 'other' ? size : 0
        this.entries++
        await this.sink.entry(header)
        if (dataSize === 0) {
            await this.sink.endEntry()
            return
        }
        this.state = { kind: 'body', remaining: dataSize, pad: padding(dataSize).length }
    }
}
