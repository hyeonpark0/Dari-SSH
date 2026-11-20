/**
 * ZModem file transfer in SSH terminals (Tabby term/features/zmodem.ts), the subset lrzsz's `sz` / `rz`
 * use: hex and binary headers (CRC-16 and CRC-32), ZDLE escaping, data subpackets, ZRQINIT / ZRINIT /
 * ZSINIT / ZFILE / ZRPOS / ZDATA / ZEOF / ZSKIP / ZFIN and the CAN abort. No vscode imports: the pty
 * feeds channel bytes in, the UI layer answers the questions (where to save, what to send).
 *
 * Nothing is installed on the server: `sz` / `rz` (lrzsz) must already be there.
 */

export const ZPAD = 0x2a // '*'
export const ZDLE = 0x18 // also CAN
export const ZBIN = 0x41 // 'A' binary header, CRC-16
export const ZHEX = 0x42 // 'B' hex header, CRC-16
export const ZBIN32 = 0x43 // 'C' binary header, CRC-32

/** Frame types */
export const ZRQINIT = 0
export const ZRINIT = 1
export const ZSINIT = 2
export const ZACK = 3
export const ZFILE = 4
export const ZSKIP = 5
export const ZNAK = 6
export const ZABORT = 7
export const ZFIN = 8
export const ZRPOS = 9
export const ZDATA = 10
export const ZEOF = 11
export const ZFERR = 12
export const ZCRC = 13
export const ZCHALLENGE = 14
export const ZCOMPL = 15
export const ZCAN = 16
export const ZFREECNT = 17
export const ZCOMMAND = 18
export const ZSTDERR = 19

/** Data subpacket ends (after ZDLE) */
export const ZCRCE = 0x68 // 'h' end of frame, no reply
export const ZCRCG = 0x69 // 'i' more data follows, no reply
export const ZCRCQ = 0x6a // 'j' more data follows, ZACK expected
export const ZCRCW = 0x6b // 'k' end of frame, ZACK expected
const ZRUB0 = 0x6c // 'l' → 0x7f
const ZRUB1 = 0x6d // 'm' → 0xff

/** ZRINIT ZF0 capabilities */
export const CANFDX = 0x01
export const CANOVIO = 0x02
export const CANFC32 = 0x20
export const ESCCTL = 0x40
/** ZFILE ZF0: binary transfer */
export const ZCBIN = 1

const XON = 0x11
const XOFF = 0x13
const CAN = 0x18

/** Standard abort: eight CAN, then backspaces to wipe them from a shell that may read them */
export const ABORT_SEQUENCE = Buffer.from([...Array(8).fill(CAN), ...Array(10).fill(0x08)])

/** Subpacket size we send (lrzsz reads up to 8192; 1024 is what every receiver accepts) */
export const SUBPACKET_SIZE = 1024
/** A subpacket longer than this is garbage, not data */
const MAX_SUBPACKET = 64 * 1024

// ---- CRCs ----------------------------------------------------------------------------------

const CRC16_TABLE = (() => {
    const t = new Uint16Array(256)
    for (let i = 0; i < 256; i++) {
        let c = i << 8
        for (let k = 0; k < 8; k++) {
            c = c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1
        }
        t[i] = c & 0xffff
    }
    return t
})()

/** CRC-16/XMODEM (CCITT polynomial, initial 0), as ZModem headers and CRC-16 subpackets use it */
export function crc16 (data: ArrayLike<number>, crc = 0): number {
    for (let i = 0; i < data.length; i++) {
        crc = (CRC16_TABLE[((crc >> 8) ^ data[i]) & 0xff] ^ (crc << 8)) & 0xffff
    }
    return crc
}

const CRC32_TABLE = (() => {
    const t = new Int32Array(256)
    for (let i = 0; i < 256; i++) {
        let c = i
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
        }
        t[i] = c
    }
    return t
})()

/** CRC-32 (the zlib one); pass the previous result to continue over more data */
export function crc32 (data: ArrayLike<number>, previous = 0): number {
    let crc = ~previous
    for (let i = 0; i < data.length; i++) {
        crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
    }
    return ~crc >>> 0
}

// ---- encoding ------------------------------------------------------------------------------

/** Header bytes ZP0..ZP3 for a file position (little endian) */
export function positionBytes (pos: number): number[] {
    return [pos & 0xff, (pos >>> 8) & 0xff, (pos >>> 16) & 0xff, (pos >>> 24) & 0xff]
}

/** File position of header bytes ZP0..ZP3 */
export function headerPosition (bytes: ArrayLike<number>): number {
    return (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0
}

/** Header bytes for flags: ZF0 is the last byte, ZF3 the first */
export function flagBytes (zf0: number, zf1 = 0, zf2 = 0, zf3 = 0): number[] {
    return [zf3, zf2, zf1, zf0]
}

const HEX = '0123456789abcdef'

function hexPair (b: number): string {
    return HEX[(b >> 4) & 15] + HEX[b & 15]
}

/** Hex header (what lrzsz sends to start a session): `**` ZDLE `B`, hex digits, CR LF, XON */
export function hexHeader (type: number, bytes: number[]): Buffer {
    const crc = crc16([type, ...bytes])
    let s = '**\x18B' + hexPair(type)
    for (const b of bytes) {
        s += hexPair(b)
    }
    s += hexPair(crc >> 8) + hexPair(crc & 0xff)
    const tail = [0x0d, 0x8a]
    if (type !== ZFIN && type !== ZACK) {
        tail.push(XON)
    }
    return Buffer.concat([Buffer.from(s, 'latin1'), Buffer.from(tail)])
}

/**
 * ZDLE-escapes data: ZDLE, XON/XOFF, DLE (and their high-bit forms), CR after '@' (telnet's "@ CR"
 * trap — every CR is escaped here, which is allowed), and with `escapeControl` every control character.
 */
export function zdleEscape (data: ArrayLike<number>, escapeControl = false): Buffer {
    const out = Buffer.allocUnsafe(data.length * 2)
    let n = 0
    for (let i = 0; i < data.length; i++) {
        const c = data[i]
        let esc: boolean
        switch (c) {
            case ZDLE: case 0x10: case 0x90: case XON: case 0x91: case XOFF: case 0x93: case 0x0d: case 0x8d:
                esc = true
                break
            default:
                esc = escapeControl && (c & 0x60) === 0
        }
        if (c === 0x7f && escapeControl) {
            out[n++] = ZDLE
            out[n++] = ZRUB0
        } else if (c === 0xff && escapeControl) {
            out[n++] = ZDLE
            out[n++] = ZRUB1
        } else if (esc) {
            out[n++] = ZDLE
            out[n++] = c ^ 0x40
        } else {
            out[n++] = c
        }
    }
    return out.subarray(0, n)
}

function crcBytes (data: ArrayLike<number>, use32: boolean): number[] {
    if (use32) {
        const c = crc32(data)
        return [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff]
    }
    const c = crc16(data)
    return [c >> 8, c & 0xff]
}

function subpacketCrc (data: Uint8Array, end: number, use32: boolean): number[] {
    if (use32) {
        const c = crc32([end], crc32(data))
        return [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff]
    }
    const c = crc16([end], crc16(data))
    return [c >> 8, c & 0xff]
}

/** Binary header: `*` ZDLE `A` (CRC-16) or `C` (CRC-32), escaped type, bytes and CRC */
export function binaryHeader (type: number, bytes: number[], use32: boolean, escapeControl = false): Buffer {
    const raw = [type, ...bytes]
    return Buffer.concat([
        Buffer.from([ZPAD, ZDLE, use32 ? ZBIN32 : ZBIN]),
        zdleEscape([...raw, ...crcBytes(raw, use32)], escapeControl),
    ])
}

/** Data subpacket: escaped data, ZDLE + `end`, escaped CRC of data + end */
export function dataSubpacket (data: Uint8Array, end: number, use32: boolean, escapeControl = false): Buffer {
    const parts = [zdleEscape(data, escapeControl), Buffer.from([ZDLE, end]), zdleEscape(subpacketCrc(data, end, use32), escapeControl)]
    if (end === ZCRCW) {
        parts.push(Buffer.from([XON]))
    }
    return Buffer.concat(parts)
}

// ---- decoding ------------------------------------------------------------------------------

export interface ZHeader {
    type: number
    /** ZP0..ZP3 (ZF3..ZF0) */
    bytes: number[]
    /** The format it came in (ZHEX, ZBIN, ZBIN32): data after a ZBIN32 header carries CRC-32 */
    format: number
}

export type ZEvent =
    | { kind: 'header', header: ZHeader }
    /** A header whose CRC did not match */
    | { kind: 'badHeader' }
    | { kind: 'data', data: Buffer, end: number, crcOk: boolean }
    /** Five CAN in a row: the other side aborted */
    | { kind: 'cancel' }

/** Header types followed by a data subpacket */
const WITH_DATA = new Set([ZSINIT, ZFILE, ZDATA, ZCOMMAND])

function hexValue (c: number): number {
    if (c >= 0x30 && c <= 0x39) {
        return c - 0x30
    }
    const l = c | 0x20
    return l >= 0x61 && l <= 0x66 ? l - 0x61 + 10 : -1
}

/**
 * Incremental reader of what the other side sends: headers, data subpackets, aborts. Bytes outside
 * frames (CR, LF, XON, text) are skipped.
 */
export class ZReader {
    private mode: 'scan' | 'hex' | 'bin' | 'data' = 'scan'
    /** Scan: ZPADs seen, then ZDLE */
    private scanState = 0
    private escaped = false
    private cans = 0
    private hdr: number[] = []
    private hdrFormat = ZHEX
    private hex: number[] = []
    private data = Buffer.allocUnsafe(MAX_SUBPACKET)
    private dataLen = 0
    private dataEnd = -1
    private crc: number[] = []
    private use32 = false

    /** Back to looking for a header (drops a subpacket being read) */
    resync (): void {
        this.mode = 'scan'
        this.scanState = 0
        this.escaped = false
        this.dataLen = 0
        this.dataEnd = -1
        this.crc = []
    }

    /** Raw bytes received after the last complete frame (at most 16 KB): output of the shell once the transfer is over */
    get tail (): Buffer {
        return this.tailBuf
    }

    private tailBuf: Buffer = Buffer.alloc(0)

    /** The last abort came in the middle of a data subpacket (the tail starts with binary data) */
    cancelledInFrame = false

    feed (chunk: Uint8Array): ZEvent[] {
        const events: ZEvent[] = []
        let lastEvent = -1
        for (let i = 0; i < chunk.length; i++) {
            const c = chunk[i]
            if (c === CAN) {
                if (++this.cans >= 5) {
                    this.cans = 0
                    this.cancelledInFrame = this.mode === 'data'
                    this.resync()
                    // The tail keeps what came before (e.g. lrzsz's "Can't open any requested files.")
                    events.push({ kind: 'cancel' })
                    continue
                }
            } else {
                this.cans = 0
            }
            const ev = this.byte(c)
            if (ev) {
                events.push(ev)
                lastEvent = i
            }
        }
        const after = Buffer.from(chunk.subarray(lastEvent + 1))
        this.tailBuf = lastEvent >= 0 ? after : Buffer.concat([this.tailBuf, after])
        if (this.tailBuf.length > 16384) {
            this.tailBuf = this.tailBuf.subarray(this.tailBuf.length - 16384)
        }
        return events
    }

    private byte (c: number): ZEvent | undefined {
        switch (this.mode) {
            case 'scan':
                return this.scan(c)
            case 'hex':
                return this.hexByte(c)
            case 'bin':
                return this.binByte(c)
            case 'data':
                return this.dataByte(c)
        }
    }

    private scan (c: number): undefined {
        if (c === ZPAD) {
            this.scanState = 1
        } else if (c === ZDLE && this.scanState === 1) {
            this.scanState = 2
        } else if (this.scanState === 2 && (c === ZHEX || c === ZBIN || c === ZBIN32)) {
            this.hdrFormat = c
            this.mode = c === ZHEX ? 'hex' : 'bin'
            this.hex = []
            this.hdr = []
            this.escaped = false
            this.scanState = 0
        } else if (!(this.scanState === 2 && c === ZDLE)) {
            this.scanState = 0
        }
        return undefined
    }

    private hexByte (c: number): ZEvent | undefined {
        const v = hexValue(c)
        if (v < 0) {
            this.resync()
            return { kind: 'badHeader' }
        }
        this.hex.push(v)
        if (this.hex.length < 14) {
            return undefined
        }
        const b: number[] = []
        for (let i = 0; i < 14; i += 2) {
            b.push((this.hex[i] << 4) | this.hex[i + 1])
        }
        const raw = b.slice(0, 5)
        this.mode = 'scan'
        if (crc16(raw) !== ((b[5] << 8) | b[6])) {
            return { kind: 'badHeader' }
        }
        return this.headerDone(raw)
    }

    /** One byte after ZDLE decoding, or undefined when it was a ZDLE / ignored flow control byte */
    private unescape (c: number): number | undefined {
        if (this.escaped) {
            this.escaped = false
            if (c === ZRUB0) {
                return 0x7f
            }
            if (c === ZRUB1) {
                return 0xff
            }
            return c ^ 0x40
        }
        if (c === ZDLE) {
            this.escaped = true
            return undefined
        }
        if (c === XON || c === XOFF || c === 0x91 || c === 0x93) {
            return undefined
        }
        return c
    }

    private binByte (c: number): ZEvent | undefined {
        const b = this.unescape(c)
        if (b === undefined) {
            return undefined
        }
        this.hdr.push(b)
        const use32 = this.hdrFormat === ZBIN32
        if (this.hdr.length < 5 + (use32 ? 4 : 2)) {
            return undefined
        }
        const raw = this.hdr.slice(0, 5)
        const got = this.hdr.slice(5)
        this.mode = 'scan'
        if (crcBytes(raw, use32).some((x, i) => x !== got[i])) {
            return { kind: 'badHeader' }
        }
        return this.headerDone(raw)
    }

    private headerDone (raw: number[]): ZEvent {
        const header: ZHeader = { type: raw[0], bytes: raw.slice(1), format: this.hdrFormat }
        if (WITH_DATA.has(header.type) && this.hdrFormat !== ZHEX) {
            this.mode = 'data'
            this.use32 = this.hdrFormat === ZBIN32
            this.dataLen = 0
            this.dataEnd = -1
            this.crc = []
            this.escaped = false
        }
        return { kind: 'header', header }
    }

    private dataByte (c: number): ZEvent | undefined {
        if (this.dataEnd < 0) {
            if (this.escaped) {
                if (c >= ZCRCE && c <= ZCRCW) {
                    this.escaped = false
                    this.dataEnd = c
                    return undefined
                }
            }
            const b = this.unescape(c)
            if (b === undefined) {
                return undefined
            }
            if (this.dataLen >= MAX_SUBPACKET) {
                this.resync()
                return { kind: 'data', data: Buffer.alloc(0), end: ZCRCE, crcOk: false }
            }
            this.data[this.dataLen++] = b
            return undefined
        }
        const b = this.unescape(c)
        if (b === undefined) {
            return undefined
        }
        this.crc.push(b)
        if (this.crc.length < (this.use32 ? 4 : 2)) {
            return undefined
        }
        const data = Buffer.from(this.data.subarray(0, this.dataLen))
        const end = this.dataEnd
        const crcOk = subpacketCrc(data, end, this.use32).every((x, i) => x === this.crc[i])
        this.dataLen = 0
        this.crc = []
        this.dataEnd = -1
        if (end === ZCRCE || end === ZCRCW || !crcOk) {
            this.mode = 'scan'
            this.scanState = 0
        }
        return { kind: 'data', data, end, crcOk }
    }
}

// ---- detection in terminal output ----------------------------------------------------------

export type ZmodemStartKind = 'receive' | 'send'

export interface ZmodemStart {
    kind: ZmodemStartKind
    header: ZHeader
    /** The header as it came (to show it when no session is started) */
    raw: Buffer
    /** Bytes after the header: the start of the session */
    rest: Buffer
}

export interface DetectResult {
    /** Terminal output before the ZModem header (already safe to show) */
    before: Buffer
    /** Set when a session starts: `receive` = the server runs sz (ZRQINIT), `send` = rz (ZRINIT) */
    start?: ZmodemStart
}

const HEX_START = Buffer.from('**\x18B', 'latin1')
/** `**` ZDLE `B` + 14 hex digits */
const HEX_HEADER_LEN = HEX_START.length + 14

/**
 * Finds the hex header lrzsz sends when `sz` (ZRQINIT) or `rz` (ZRINIT) starts in a terminal's
 * output. Only a complete header with a valid CRC starts a session; bytes are held back only after
 * `**` ZDLE `B` (never seen in normal text) until the header is complete.
 */
export class ZmodemDetector {
    private held: Buffer = Buffer.alloc(0)
    /** How many of the held bytes were shown already (a start split over chunks) */
    private heldShown = 0
    /** How many bytes of `**` ZDLE `B` ended the previous chunk (shown already) */
    private partial = 0

    feed (data: Buffer): DetectResult {
        let buf = this.held.length ? Buffer.concat([this.held, data]) : data
        let shown = this.heldShown
        this.held = Buffer.alloc(0)
        this.heldShown = 0
        if (this.partial) {
            const need = HEX_START.subarray(this.partial)
            if (buf.length < need.length && need.subarray(0, buf.length).equals(buf)) {
                // Still incomplete (tiny chunks)
                this.partial += buf.length
                return { before: buf }
            }
            if (buf.subarray(0, need.length).equals(need)) {
                shown = this.partial
                buf = Buffer.concat([HEX_START.subarray(0, this.partial), buf])
            }
            this.partial = 0
        }
        let from = 0
        for (;;) {
            const at = buf.indexOf(HEX_START, from)
            if (at < 0) {
                break
            }
            if (buf.length - at < HEX_HEADER_LEN) {
                this.held = buf.subarray(at)
                this.heldShown = Math.max(0, shown - at)
                return { before: buf.subarray(Math.min(shown, at), at) }
            }
            const ev = new ZReader().feed(buf.subarray(at, at + HEX_HEADER_LEN))[0]
            if (ev?.kind === 'header' && (ev.header.type === ZRQINIT || ev.header.type === ZRINIT)) {
                return {
                    before: buf.subarray(Math.min(shown, at), at),
                    start: {
                        kind: ev.header.type === ZRQINIT ? 'receive' : 'send',
                        header: ev.header,
                        raw: buf.subarray(at, at + HEX_HEADER_LEN),
                        rest: buf.subarray(at + HEX_HEADER_LEN),
                    },
                }
            }
            from = at + 1
        }
        // Keep track of a start cut at the end of this chunk
        for (let n = Math.min(HEX_START.length - 1, buf.length); n > 0; n--) {
            if (buf.subarray(buf.length - n).equals(HEX_START.subarray(0, n))) {
                this.partial = n
                break
            }
        }
        return { before: buf.subarray(Math.min(shown, buf.length)) }
    }

    /** Held bytes not shown yet (when the terminal ends or detection is switched off) */
    flush (): Buffer {
        const b = this.held.subarray(this.heldShown)
        this.held = Buffer.alloc(0)
        this.heldShown = 0
        this.partial = 0
        return b
    }
}

// ---- file names ----------------------------------------------------------------------------

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

/**
 * SEC-25: the folder received files go to, and how many files the user's choice covers. A folder
 * picked for N announced files (or for one file in a save dialog) takes N files; for more, the user
 * is asked again, so a server can't drop extra files (.npmrc, .envrc …) there unasked.
 * A folder given with the command has no limit.
 */
export class ReceiveFolder {
    private approved: number | undefined
    private decided = 0

    constructor (private current?: string) { }

    get folder (): string | undefined {
        return this.current
    }

    /** The folder for the next file, or undefined when the user must be asked */
    next (): string | undefined {
        if (this.current && (this.approved === undefined || this.decided < this.approved)) {
            this.decided++
            return this.current
        }
        return undefined
    }

    /** The user picked `folder` for `count` files (this one included) */
    approve (folder: string, count: number): void {
        this.current = folder
        this.approved = Math.max(1, count)
        this.decided = 1
    }
}

/**
 * A file name from the server made safe for this PC: no folders (only the last part of a path), no
 * `.` / `..`, no control or Windows-reserved characters, no trailing dots or spaces, no device names.
 */
export function safeFileName (name: string, fallback = 'download'): string {
    let base = name.split(/[/\\]/).filter(Boolean).pop() ?? ''
    base = base
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/[<>:"|?*]/g, '_')
        .replace(/[. ]+$/, '')
        .trim()
    if (!base || base === '.' || base === '..') {
        return fallback
    }
    if (WINDOWS_RESERVED.test(base)) {
        base = '_' + base
    }
    return base.length > 200 ? base.slice(0, 200) : base
}

/** `name (1).ext`, `name (2).ext`, … — the first that `exists` says is free */
export function uniqueFileName (name: string, exists: (candidate: string) => boolean): string {
    if (!exists(name)) {
        return name
    }
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 1; ; i++) {
        const candidate = `${stem} (${i})${ext}`
        if (!exists(candidate)) {
            return candidate
        }
    }
}

// ---- ZFILE information ---------------------------------------------------------------------

export interface FileOffer {
    /** The name as the server sent it (may contain a path — use safeFileName) */
    name: string
    size?: number
    mtime?: Date
    /** Files still to come, this one included (lrzsz sends it) */
    filesLeft?: number
    /** Bytes still to come, this file included */
    bytesLeft?: number
}

/** Parses ZFILE subpacket data: `name\0length mtime(octal) mode(octal) serial filesleft bytesleft\0` */
export function parseFileInfo (data: Uint8Array): FileOffer {
    const buf = Buffer.from(data)
    const nul = buf.indexOf(0)
    const name = buf.subarray(0, nul < 0 ? buf.length : nul).toString('utf8')
    const rest = nul < 0 ? '' : buf.subarray(nul + 1).toString('latin1').split('\0')[0]
    const fields = rest.trim().split(/\s+/).filter(Boolean)
    const offer: FileOffer = { name }
    const num = (s: string | undefined, radix: number): number | undefined => {
        if (s === undefined || !/^[0-9a-fA-F]+$/.test(s)) {
            return undefined
        }
        const n = parseInt(s, radix)
        return Number.isFinite(n) ? n : undefined
    }
    offer.size = num(fields[0], 10)
    const mtime = num(fields[1], 8)
    if (mtime) {
        offer.mtime = new Date(mtime * 1000)
    }
    offer.filesLeft = num(fields[4], 10)
    offer.bytesLeft = num(fields[5], 10)
    return offer
}

/** ZFILE subpacket data for a file we send */
export function fileInfo (name: string, size: number, mtime: Date | undefined, filesLeft: number, bytesLeft: number): Buffer {
    const secs = mtime ? Math.floor(mtime.getTime() / 1000) : 0
    return Buffer.concat([
        Buffer.from(name, 'utf8'), Buffer.from([0]),
        Buffer.from(`${size} ${secs.toString(8)} 0 0 ${filesLeft} ${bytesLeft}`, 'latin1'), Buffer.from([0]),
    ])
}
