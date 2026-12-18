import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import {
    ABORT_SEQUENCE, binaryHeader, CANFC32, CANFDX, CANOVIO, crc16, crc32, dataSubpacket, ESCCTL, fileInfo, flagBytes,
    headerPosition, hexHeader, parseFileInfo, positionBytes, ReceiveFolder, safeFileName, uniqueFileName, ZABORT, ZBIN, ZBIN32, ZCOMMAND,
    ZCRCE, ZCRCG, ZCRCW, ZDATA, ZEOF, ZEvent, ZFILE, ZFIN, ZHEX, ZmodemDetector, ZReader, ZRINIT, ZRPOS, ZRQINIT,
} from '../../src/terminal/zmodem'
import {
    FileSink, FileSource, limitUndecided, SessionOptions, shellOutputAfter, TransferProgress, TransferResult, ZmodemReceiver, ZmodemSender,
} from '../../src/terminal/zmodemSession'

/** Recorded with lrzsz 0.12.21rc (Debian 12): `sz lines.txt ctl.bin` (seq 1 700, and control bytes) */
const FIXTURES = path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'zmodem')
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name))
/** What `sz` sent */
const SZ_STREAM = fixture('sz-lines-ctl.bin')
/** What we answered in that recording */
const SZ_REPLIES = fixture('sz-lines-ctl.replies.bin')
/** What `rz` answered when we sent three files (ZRINIT, then ZRPOS / ZRINIT per file, ZFIN) */
const RZ_REPLIES = fixture('rz-three-files.bin')

const LINES = Array.from({ length: 700 }, (_, i) => `${i + 1}\n`).join('')

function memorySink (files: Map<string, Buffer[]>, name: string, log?: string[]): FileSink {
    const chunks: Buffer[] = []
    files.set(name, chunks)
    return {
        write: c => void chunks.push(Buffer.from(c)),
        close: async () => void log?.push(`close:${name}`),
        abort: async () => void log?.push(`abort:${name}`),
    }
}

function memorySource (name: string, data: Buffer): FileSource {
    return { name, size: data.length, mtime: new Date(1700000000000), read: async (o, l) => data.subarray(o, o + l) }
}

interface Harness {
    written: Buffer[]
    opts: SessionOptions
    ended: Promise<{ result: TransferResult, rest: Buffer }>
    progress: TransferProgress[]
}

function harness (extra: Partial<SessionOptions> = {}, onWrite?: (d: Buffer) => void): Harness {
    const written: Buffer[] = []
    const progress: TransferProgress[] = []
    let resolve!: (v: { result: TransferResult, rest: Buffer }) => void
    const ended = new Promise<{ result: TransferResult, rest: Buffer }>(r => (resolve = r))
    const opts: SessionOptions = {
        io: {
            write: d => {
                written.push(Buffer.from(d))
                onWrite?.(Buffer.from(d))
                return true
            },
            whenWritable: async () => undefined,
        },
        onEnd: (result, rest) => resolve({ result, rest }),
        progress: p => void progress.push(p),
        ...extra,
    }
    return { written, opts, ended, progress }
}

function headers (bytes: Buffer): string[] {
    return new ZReader().feed(bytes).map(e => e.kind === 'header' ? `${e.header.type}:${headerPosition(e.header.bytes)}` : e.kind)
}

/** Splits a recording into chunks: each ends after a CR LF of a hex header (one answer of rz) */
function hexFrames (bytes: Buffer): Buffer[] {
    const out: Buffer[] = []
    let start = 0
    for (let i = bytes.indexOf('**\x18B', 1, 'latin1'); i > 0; i = bytes.indexOf('**\x18B', i + 1, 'latin1')) {
        out.push(bytes.subarray(start, i))
        start = i
    }
    out.push(bytes.subarray(start))
    return out
}

describe('ZModem framing', () => {
    it('computes CRC-16/XMODEM and CRC-32 like lrzsz', () => {
        assert.equal(crc16(Buffer.from('123456789')), 0x31c3)
        assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
        assert.equal(crc32(Buffer.from('6789'), crc32(Buffer.from('12345'))), 0xcbf43926, 'continues over chunks')
    })

    it('writes the hex headers lrzsz writes, byte for byte', () => {
        assert.equal(hexHeader(ZRINIT, flagBytes(CANFDX | CANOVIO | CANFC32)).toString('latin1'), '**\x18B0100000023be50\r\x8a\x11')
        assert.equal(hexHeader(ZRQINIT, [0, 0, 0, 0]).toString('latin1'), '**\x18B00000000000000\r\x8a\x11')
        assert.equal(hexHeader(ZRPOS, positionBytes(0)).toString('latin1'), '**\x18B0900000000a87c\r\x8a\x11')
        assert.equal(hexHeader(ZFIN, [0, 0, 0, 0]).toString('latin1'), '**\x18B0800000000022d\r\x8a', 'no XON after ZFIN')
        // Our answers in the recorded session are exactly these headers
        assert.ok(SZ_REPLIES.toString('latin1').startsWith('**\x18B0100000023be50\r\x8a\x11**\x18B0900000000a87c\r\x8a\x11'))
    })

    it('positions are little endian, flags count from the end', () => {
        assert.deepEqual(positionBytes(0x12345678), [0x78, 0x56, 0x34, 0x12])
        assert.equal(headerPosition([0x78, 0x56, 0x34, 0x12]), 0x12345678)
        assert.equal(headerPosition(positionBytes(0xfffffff0)), 0xfffffff0)
        assert.deepEqual(flagBytes(1, 2, 3, 4), [4, 3, 2, 1])
    })

    for (const [name, use32, escapeControl] of [['CRC-16', false, false], ['CRC-32', true, false], ['CRC-32, all control characters escaped', true, true]] as const) {
        it(`every byte value survives a header and a data subpacket (${name})`, () => {
            const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
            const wire = Buffer.concat([
                Buffer.from('noise\r\n'),
                binaryHeader(ZDATA, positionBytes(0x1018), use32, escapeControl),
                dataSubpacket(all, ZCRCG, use32, escapeControl),
                dataSubpacket(all.subarray(0, 10), ZCRCE, use32, escapeControl),
                binaryHeader(ZEOF, positionBytes(266), use32, escapeControl),
            ])
            for (const forbidden of [0x11, 0x13, 0x91, 0x93, 0x10, 0x90]) {
                assert.ok(!wire.includes(forbidden), `no raw 0x${forbidden.toString(16)}`)
            }
            if (escapeControl) {
                assert.ok(![...wire.subarray(7)].some(c => c < 0x20 && c !== 0x18), 'no raw control characters')
            }
            // At once and byte by byte: the same events
            for (const chunks of [[wire], [...wire].map(b => Buffer.from([b]))]) {
                const r = new ZReader()
                const events: ZEvent[] = chunks.flatMap(c => r.feed(c))
                assert.deepEqual(events.map(e => e.kind), ['header', 'data', 'data', 'header'])
                const [h, d1, d2, eof] = events
                assert.ok(h.kind === 'header' && d1.kind === 'data' && d2.kind === 'data' && eof.kind === 'header')
                assert.deepEqual([h.header.type, headerPosition(h.header.bytes), h.header.format], [ZDATA, 0x1018, use32 ? ZBIN32 : ZBIN])
                assert.ok(d1.crcOk && d1.data.equals(all) && d1.end === ZCRCG)
                assert.ok(d2.crcOk && d2.data.equals(all.subarray(0, 10)) && d2.end === ZCRCE)
                assert.deepEqual([eof.header.type, headerPosition(eof.header.bytes)], [ZEOF, 266])
            }
        })
    }

    it('reports damaged headers and subpackets', () => {
        const hdr = hexHeader(ZRPOS, positionBytes(5))
        hdr[10] = 0x31 // a different digit: CRC fails
        assert.deepEqual(new ZReader().feed(hdr).map(e => e.kind), ['badHeader'])
        const packet = Buffer.concat([binaryHeader(ZDATA, positionBytes(0), true), dataSubpacket(Buffer.from('hello'), ZCRCE, true)])
        packet[packet.indexOf('hello') + 1] ^= 1
        const events = new ZReader().feed(packet)
        assert.ok(events[1].kind === 'data' && !events[1].crcOk)
    })

    it('sees five CAN as an abort, and keeps what follows the last frame', () => {
        const r = new ZReader()
        assert.deepEqual(r.feed(Buffer.concat([hexHeader(ZFIN, [0, 0, 0, 0]), Buffer.from('OOdone\r\n$ ')])).map(e => e.kind), ['header'])
        assert.equal(r.tail.toString('latin1'), '\r\x8aOOdone\r\n$ ')
        assert.equal(shellOutputAfter(r.tail).toString(), 'done\r\n$ ')
        assert.deepEqual(new ZReader().feed(ABORT_SEQUENCE).map(e => e.kind), ['cancel'])
    })

    it('reads the real sz stream: ZRQINIT, two ZFILEs with data, ZFIN', () => {
        const events = new ZReader().feed(SZ_STREAM)
        const summary = events.map(e => e.kind === 'header' ? `H${e.header.type}` : e.kind === 'data' ? (e.crcOk ? 'D' : 'BAD') : e.kind)
        assert.ok(!summary.includes('BAD') && !summary.includes('badHeader'), summary.join(' '))
        assert.equal(summary[0], `H${ZRQINIT}`)
        assert.deepEqual(summary.filter(s => s === `H${ZFILE}`).length, 2)
        assert.equal(summary.at(-1), `H${ZFIN}`)
        const file = events.find(e => e.kind === 'data')
        assert.ok(file?.kind === 'data')
        assert.deepEqual(parseFileInfo(file.data), { name: 'lines.txt', size: 2692, mtime: new Date(1700000000000), filesLeft: 2, bytesLeft: 2706 })
    })
})

describe('ZModem start detection in terminal output', () => {
    const start = Buffer.concat([Buffer.from('rz\r'), hexHeader(ZRQINIT, [0, 0, 0, 0])])

    it('finds sz (ZRQINIT) and rz (ZRINIT), with the text before it', () => {
        const d = new ZmodemDetector()
        assert.deepEqual(d.feed(Buffer.from('$ ls\r\n')).before.toString(), '$ ls\r\n')
        const r = d.feed(SZ_STREAM)
        assert.equal(r.before.toString(), 'rz\r')
        assert.equal(r.start?.kind, 'receive')
        assert.ok(r.start?.rest.equals(SZ_STREAM.subarray(3 + 18)))
        const rz = new ZmodemDetector().feed(Buffer.concat([Buffer.from('rz waiting to receive.'), RZ_REPLIES]))
        assert.equal(rz.before.toString(), 'rz waiting to receive.')
        assert.equal(rz.start?.kind, 'send')
        assert.equal(rz.start?.header.bytes[3], CANFDX | CANOVIO | CANFC32)
    })

    it('finds a start split at any point, showing every other byte exactly once', () => {
        const stream = Buffer.concat([Buffer.from('hello '), start, Buffer.from('REST')])
        for (let a = 0; a < stream.length; a++) {
            for (const b of [a + 1, a + 2, Math.min(stream.length, a + 7)]) {
                const d = new ZmodemDetector()
                const parts = [stream.subarray(0, a), stream.subarray(a, b), stream.subarray(b)]
                let shown = ''
                let rest: Buffer | undefined
                for (const p of parts) {
                    if (rest) {
                        rest = Buffer.concat([rest, p])
                        continue
                    }
                    const r = d.feed(p)
                    shown += r.before.toString('latin1')
                    rest = r.start?.rest
                }
                assert.ok(rest, `split ${a}/${b}`)
                // Bytes of the header shown before it was recognized are harmless (`*` and CAN)
                assert.ok(['hello rz\r', 'hello rz\r*', 'hello rz\r**', 'hello rz\r**\x18'].includes(shown), `split ${a}/${b}: ${JSON.stringify(shown)}`)
                assert.equal(rest.toString('latin1'), '\r\x8a\x11REST')
            }
        }
    })

    it('lets everything else through: damaged headers, other frame types, plain text', () => {
        const bad = hexHeader(ZRQINIT, [0, 0, 0, 0])
        bad[8] = 0x31
        const fileHeader = hexHeader(ZFILE, [0, 0, 0, 0])
        for (const text of [bad, fileHeader, Buffer.from('a ** b ** \x18 c *\x18B00'), crypto.randomBytes(4096)]) {
            const d = new ZmodemDetector()
            let shown = Buffer.alloc(0)
            for (let i = 0; i < text.length; i += 7) {
                const r = d.feed(text.subarray(i, i + 7))
                assert.equal(r.start, undefined)
                shown = Buffer.concat([shown, r.before])
            }
            shown = Buffer.concat([shown, d.flush()])
            assert.ok(shown.equals(text))
        }
    })
})

describe('ZModem receiving (the server runs sz)', () => {
    it('receives the recorded sz session and answers exactly like the recording', async () => {
        const h = harness()
        const files = new Map<string, Buffer[]>()
        const log: string[] = []
        const offers: unknown[] = []
        const r = new ZmodemReceiver(h.opts, {
            open: async (offer, index) => {
                offers.push({ ...offer, index })
                return memorySink(files, offer.name, log)
            },
        })
        r.start()
        const detected = new ZmodemDetector().feed(SZ_STREAM).start!
        // In odd chunks, as an SSH channel would deliver it
        for (let i = 0; i < detected.rest.length; i += 333) {
            r.feed(detected.rest.subarray(i, i + 333))
            await new Promise(res => setImmediate(res))
        }
        const { result, rest } = await h.ended
        assert.equal(result.status, 'done')
        assert.deepEqual(result.files.map(f => [f.name, f.bytes, f.status]), [['lines.txt', 2692, 'done'], ['ctl.bin', 14, 'done']])
        assert.equal(result.bytes, 2706)
        assert.equal(Buffer.concat(files.get('lines.txt')!).toString(), LINES)
        assert.equal(Buffer.concat(files.get('ctl.bin')!).length, 14)
        assert.ok(Buffer.concat(files.get('ctl.bin')!).subarray(0, 8).equals(Buffer.from('ctl:\x18\x11\x13\r', 'latin1')))
        assert.deepEqual(log, ['close:lines.txt', 'close:ctl.bin'])
        assert.deepEqual(offers.map(o => (o as { index: number }).index), [1, 2])
        assert.ok(Buffer.concat(h.written).equals(SZ_REPLIES), 'same answers as in the recording')
        assert.equal(rest.length, 0, 'the "OO" is not shell output')
        assert.ok(h.progress.some(p => p.file === 'lines.txt' && p.fileBytes === 2692 && p.count === 2))
    })

    it('gives the shell output after the session back, and skips a file the user declined', async () => {
        const h = harness()
        const files = new Map<string, Buffer[]>()
        const r = new ZmodemReceiver(h.opts, { open: async offer => offer.name === 'lines.txt' ? undefined : memorySink(files, offer.name) })
        r.start()
        // sz would skip the data after ZSKIP; the recording still contains it, which the receiver ignores
        const rest = new ZmodemDetector().feed(SZ_STREAM).start!.rest
        r.feed(Buffer.concat([rest, Buffer.from('\r\n$ ')]))
        const { result, rest: after } = await h.ended
        assert.deepEqual(result.files.map(f => f.status), ['skipped', 'done'])
        assert.equal(after.toString(), '\r\n$ ')
        assert.ok(headers(Buffer.concat(h.written)).includes(`5:0`), 'ZSKIP sent')
    })

    it('stops on CAN from the server and removes the partial file', async () => {
        const h = harness()
        const log: string[] = []
        const r = new ZmodemReceiver(h.opts, { open: async offer => memorySink(new Map(), offer.name, log) })
        r.start()
        const rest = new ZmodemDetector().feed(SZ_STREAM).start!.rest
        r.feed(rest.subarray(0, 600))
        await new Promise(res => setImmediate(res))
        const written = h.written.length
        r.feed(Buffer.concat([ABORT_SEQUENCE, Buffer.from('\r\nsz: cancelled\r\n')]))
        const { result, rest: after } = await h.ended
        assert.equal(h.written.length, written, 'nothing written after the server cancelled')
        assert.equal(result.status, 'failed')
        assert.match(result.error ?? '', /cancelled by the server/)
        assert.deepEqual(log, ['abort:lines.txt'])
        assert.equal(result.files[0].status, 'failed')
        assert.match(after.toString(), /sz: cancelled/)
    })

    it('cancel() sends the abort sequence, keeps data still on its way out of the terminal; a quiet server times out', async () => {
        const h = harness({ drainMs: 30 })
        const log: string[] = []
        const r = new ZmodemReceiver(h.opts, { open: async offer => memorySink(new Map(), offer.name, log) })
        r.start()
        const rest = new ZmodemDetector().feed(SZ_STREAM).start!.rest
        r.feed(rest.subarray(0, 700))
        await new Promise(res => setImmediate(res))
        r.cancel()
        assert.ok(h.written.at(-1)!.equals(ABORT_SEQUENCE))
        // sz still had (binary) data on its way, then stops and the shell prints its prompt
        r.feed(Buffer.concat([rest.subarray(700, 900), crypto.randomBytes(300), Buffer.from([0x18, 0x4d])]))
        r.feed(Buffer.from('\r\nTransfer incomplete\r\n$ '))
        const ended = await h.ended
        assert.equal(ended.result.status, 'cancelled')
        assert.equal(ended.result.error, undefined)
        assert.equal(ended.rest.toString(), 'Transfer incomplete\r\n$ ')
        assert.deepEqual(log, ['abort:lines.txt'], 'the partial file is removed')
        assert.equal(h.written.filter(w => w.equals(ABORT_SEQUENCE)).length, 1)

        const q = harness({ idleMs: 50 })
        new ZmodemReceiver(q.opts, { open: async () => undefined }).start()
        const quiet = await q.ended
        assert.deepEqual([quiet.result.status, quiet.result.error], ['failed', 'no answer from the server for 0 seconds'])
    })

    it('sz that cannot open its file sends ZRQINIT and its abort together: no ZRINIT goes to the shell', async () => {
        // Recorded from lrzsz: `sz -- no-such-file`
        const h = harness()
        const r = new ZmodemReceiver(h.opts, { open: async () => undefined })
        r.start()
        r.feed(Buffer.concat([Buffer.from('\b'.repeat(10) + '\r\nCan\'t open any requested files.\r\n'), ABORT_SEQUENCE, Buffer.from('$ ')]))
        const { result, rest } = await h.ended
        assert.deepEqual([result.status, result.files], ['failed', []])
        assert.deepEqual(h.written, [], 'nothing typed into the shell')
        assert.equal(rest.toString(), 'Can\'t open any requested files.\r\n$ ', 'lrzsz\'s message stays, its abort bytes go')
    })

    it('refuses ZCOMMAND (sz -c): never runs anything on this PC', async () => {
        const h = harness()
        const r = new ZmodemReceiver(h.opts, { open: async () => undefined })
        r.start()
        r.feed(Buffer.concat([binaryHeader(ZCOMMAND, [0, 0, 0, 0], true), dataSubpacket(Buffer.from('rm -rf /\0'), ZCRCW, true)]))
        const { result } = await h.ended
        assert.equal(result.status, 'failed')
        assert.match(result.error ?? '', /command/)
        assert.ok(h.written.at(-1)!.equals(ABORT_SEQUENCE))
    })
})

describe('ZModem sending (the server runs rz)', () => {
    it('sends three files to the recorded rz answers', async () => {
        const frames = hexFrames(RZ_REPLIES)
        const zrinit = new ZmodemDetector().feed(frames.shift()!).start!
        assert.equal(zrinit.kind, 'send')
        const peer: { s?: ZmodemSender } = {}
        const sent: Buffer[] = []
        // rz answers each ZFILE (ZRPOS), each ZEOF (ZRINIT) and ZFIN (ZFIN)
        const h = harness({}, d => {
            sent.push(d)
            const types = headers(d).map(x => +x.split(':')[0])
            if (types.includes(ZFILE) || types.includes(ZEOF) || types.includes(ZFIN)) {
                const answer = frames.shift()
                if (answer) {
                    setImmediate(() => peer.s!.feed(answer))
                }
            }
        })
        const s = peer.s = new ZmodemSender(h.opts, zrinit.header)
        const data = [crypto.randomBytes(5000), Buffer.from('line\r\n\x18\x11\x13\x7f\xff end', 'latin1'), Buffer.alloc(0)]
        await s.run([memorySource('up1.bin', data[0]), memorySource('up2.txt', data[1]), memorySource('up3.empty', data[2])])
        const { result } = await h.ended
        assert.equal(result.status, 'done')
        assert.deepEqual(result.files.map(f => [f.name, f.bytes, f.status]), [['up1.bin', 5000, 'done'], ['up2.txt', 15, 'done'], ['up3.empty', 0, 'done']])
        assert.equal(result.bytes, 5015)
        assert.ok(sent.at(-1)!.equals(Buffer.from('OO')), 'over and out')
        // What we sent decodes to the files
        const events = new ZReader().feed(Buffer.concat(sent))
        const infos = events.filter((e, i) => e.kind === 'data' && events[i - 1]?.kind === 'header' && (events[i - 1] as { header: { type: number } }).header.type === ZFILE)
        assert.deepEqual(infos.map(e => e.kind === 'data' && parseFileInfo(e.data).name), ['up1.bin', 'up2.txt', 'up3.empty'])
        assert.deepEqual(infos.map(e => e.kind === 'data' && parseFileInfo(e.data).filesLeft), [3, 2, 1])
        const payload = Buffer.concat(events.filter(e => e.kind === 'data' && !infos.includes(e)).map(e => (e as { data: Buffer }).data))
        assert.ok(payload.equals(Buffer.concat(data)))
        assert.equal(events.filter(e => e.kind === 'header' && e.header.type === ZDATA).length, 2, 'no ZDATA for the empty file')
    })

    it('waits for the next ZRINIT when the last one is old, and sends nothing when rz is gone', async () => {
        const h = harness({ freshMs: 0, rzRepeatMs: 50 })
        const s = new ZmodemSender(h.opts, { type: ZRINIT, bytes: flagBytes(CANFDX | CANOVIO | CANFC32), format: ZHEX })
        await s.run([memorySource('a.txt', Buffer.from('a'))])
        const { result } = await h.ended
        assert.deepEqual([result.status, result.error], ['failed', 'rz is no longer waiting'])
        assert.deepEqual(h.written, [ABORT_SEQUENCE], 'no ZFILE typed into a shell')
    })

    it('rz cancelling while a ZCRCW frame waits for its ZACK ends the transfer at once', async () => {
        const peer: { s?: ZmodemSender } = {}
        const fromSender = new ZReader()
        let inData = false
        let answered = false
        // rz with a 1 KB buffer: takes the file from 0, then gives up (ZABORT) instead of acknowledging
        const h = harness({ replyMs: 2000 }, d => {
            for (const ev of fromSender.feed(d)) {
                let answer: Buffer | undefined
                if (ev.kind === 'header' && ev.header.type === ZFILE) {
                    answer = hexHeader(ZRPOS, positionBytes(0))
                } else if (ev.kind === 'header' && ev.header.type === ZDATA) {
                    inData = true
                } else if (ev.kind === 'data' && ev.end === ZCRCW && inData && !answered) {
                    answered = true
                    answer = hexHeader(ZABORT, [0, 0, 0, 0])
                }
                if (answer) {
                    const a = answer
                    setImmediate(() => peer.s!.feed(a))
                }
            }
        })
        const s = peer.s = new ZmodemSender(h.opts, { type: ZRINIT, bytes: [0, 4, 0, CANFDX | CANOVIO | CANFC32], format: ZHEX })
        const started = Date.now()
        await s.run([memorySource('big.bin', crypto.randomBytes(5000))])
        const { result } = await h.ended
        assert.ok(answered, 'a ZCRCW frame was sent')
        assert.deepEqual([result.status, result.error], ['failed', 'cancelled by the server'])
        assert.ok(Date.now() - started < 1500, 'no wait for the reply timeout')
    })

    it('skipAll() (file picker cancelled) stops rz', async () => {
        const h = harness()
        const s = new ZmodemSender(h.opts, { type: ZRINIT, bytes: flagBytes(CANFDX | CANOVIO | CANFC32), format: ZHEX })
        s.skipAll()
        assert.equal((await h.ended).result.status, 'cancelled')
        assert.deepEqual(h.written, [ABORT_SEQUENCE])
    })
})

/** Our sender and receiver talking to each other, through an optional line that may damage bytes */
async function loopback (zrinitFlags: number, files: [string, Buffer][], damage?: (toReceiver: Buffer, n: number) => Buffer, bufferSize = 0) {
    const peer: { receiver?: ZmodemReceiver, sender?: ZmodemSender } = {}
    let n = 0
    const got = new Map<string, Buffer[]>()
    const toSender: Buffer[] = []
    const r = harness({}, d => {
        if (peer.sender) {
            setImmediate(() => peer.sender!.feed(d))
        } else {
            toSender.push(d)
        }
    })
    // Our ZRINIT, with the flags under test
    const s = harness({}, d => {
        const out = damage ? damage(d, n++) : d
        setImmediate(() => peer.receiver!.feed(out))
    })
    const receiver = peer.receiver = new ZmodemReceiver(r.opts, { open: async offer => memorySink(got, offer.name) }, zrinitFlags)
    receiver.start()
    toSender.length = 0
    const zrinit = { type: ZRINIT, bytes: [bufferSize & 0xff, bufferSize >> 8, 0, zrinitFlags], format: ZHEX }
    const sender = peer.sender = new ZmodemSender(s.opts, zrinit)
    await sender.run(files.map(([name, data]) => memorySource(name, data)))
    const [sent, received] = await Promise.all([s.ended, r.ended])
    for (const [name, data] of files) {
        assert.ok(Buffer.concat(got.get(name) ?? []).equals(data), name)
    }
    return { sent: sent.result, received: received.result, wire: Buffer.concat(s.written) }
}

describe('ZModem sender ↔ receiver', () => {
    const files: [string, Buffer][] = [['random.bin', crypto.randomBytes(70000)], ['every-byte', Buffer.from(Array.from({ length: 2048 }, (_, i) => i & 255))], ['empty', Buffer.alloc(0)]]

    it('CRC-32, streaming', async () => {
        const { sent, received, wire } = await loopback(CANFDX | CANOVIO | CANFC32, files)
        assert.equal(sent.status, 'done')
        assert.equal(received.status, 'done')
        assert.equal(received.bytes, 72048)
        assert.ok(wire.includes(Buffer.from([0x2a, 0x18, ZBIN32])))
    })

    it('CRC-16 when the receiver cannot do CRC-32, every control character escaped (ESCCTL)', async () => {
        const { sent, wire } = await loopback(CANFDX | CANOVIO | ESCCTL, files)
        assert.equal(sent.status, 'done')
        assert.deepEqual([...new Set(new ZReader().feed(wire).map(e => e.kind === 'header' && e.header.format))].filter(Boolean), [ZBIN, ZHEX])
        // Only ZDLE, and CR / XON ending hex headers and ZCRCW subpackets
        assert.ok(![...wire].some(c => c < 0x20 && ![0x18, 0x0d, 0x11].includes(c)), 'no raw control characters')
    })

    it('a receiver with a 4 KB buffer gets ZCRCW frames and acknowledges each', async () => {
        const { sent, wire } = await loopback(CANFDX | CANOVIO | CANFC32, [files[0]], undefined, 4096)
        assert.equal(sent.status, 'done')
        const ends = new ZReader().feed(wire).filter(e => e.kind === 'data').map(e => e.kind === 'data' && e.end)
        assert.ok(ends.filter(e => e === ZCRCW).length >= 70000 / 4096 - 1)
    })

    it('a damaged byte makes the receiver ask again from its position (ZRPOS)', async () => {
        let damaged = false
        const { sent, received } = await loopback(CANFDX | CANOVIO | CANFC32, [files[0]], (d, n) => {
            if (n === 20 && d.length > 100) {
                damaged = true
                const copy = Buffer.from(d)
                copy[50] ^= 0x01
                return copy
            }
            return d
        })
        assert.ok(damaged)
        assert.equal(sent.status, 'done')
        assert.equal(received.files[0].bytes, 70000)
    })
})

describe('ZModem data waiting for the save dialog (SEC-40)', () => {
    const memorySink = () => {
        const got: Buffer[] = []
        return { got, sink: { write: (c: Buffer) => void got.push(c), close: async () => undefined, abort: async () => undefined } }
    }

    it('cancels once the undecided data passes the shared limit, and drops the rest', () => {
        const budget = { used: 0, limit: 10 }
        let overflows = 0
        const a = memorySink()
        const b = memorySink()
        const sa = limitUndecided(a.sink, budget, () => true, () => overflows++)
        const sb = limitUndecided(b.sink, budget, () => true, () => overflows++)
        sa.write(Buffer.alloc(6))
        sb.write(Buffer.alloc(4))
        assert.equal(overflows, 0)
        sb.write(Buffer.alloc(1)) // 11 > 10, counted over both files
        sb.write(Buffer.alloc(1))
        assert.equal(overflows, 1)
        assert.equal(b.got.length, 1, 'data after the limit is dropped')
    })

    it('stops counting a file once its destination is chosen', async () => {
        const budget = { used: 0, limit: 10 }
        let decided = false
        let overflows = 0
        const m = memorySink()
        const s = limitUndecided(m.sink, budget, () => !decided, () => overflows++)
        s.write(Buffer.alloc(8))
        decided = true
        s.write(Buffer.alloc(100))
        assert.equal(budget.used, 0)
        assert.equal(overflows, 0)
        assert.equal(m.got.length, 2)
        await s.close()
        assert.equal(budget.used, 0)
    })
})

describe('ZModem receive folder (SEC-25)', () => {
    it('takes only as many files as the user agreed to, then asks again', () => {
        const one = new ReceiveFolder()
        assert.equal(one.next(), undefined) // nothing picked yet: ask
        one.approve('/dl', 1) // a save dialog for the one announced file
        assert.equal(one.next(), undefined) // an extra file the server did not announce: ask
        const three = new ReceiveFolder()
        three.approve('/dl', 3) // a folder for 3 announced files (the first one is this decision)
        assert.equal(three.next(), '/dl')
        assert.equal(three.next(), '/dl')
        assert.equal(three.next(), undefined)
        assert.equal(three.folder, '/dl')
    })

    it('a folder given with the command has no limit', () => {
        const given = new ReceiveFolder('/dl')
        for (let i = 0; i < 10; i++) {
            assert.equal(given.next(), '/dl')
        }
    })
})

describe('ZModem file names and ZFILE info', () => {
    it('keeps only a safe last path part', () => {
        assert.equal(safeFileName('report.pdf'), 'report.pdf')
        assert.equal(safeFileName('/etc/passwd'), 'passwd')
        assert.equal(safeFileName('../../.ssh/authorized_keys'), 'authorized_keys')
        assert.equal(safeFileName('..\\..\\Windows\\win.ini'), 'win.ini')
        assert.equal(safeFileName('..'), 'download')
        assert.equal(safeFileName('../'), 'download')
        assert.equal(safeFileName(''), 'download')
        assert.equal(safeFileName('a:b*c?.txt'), 'a_b_c_.txt')
        assert.equal(safeFileName('bell\x07.txt'), 'bell.txt')
        assert.equal(safeFileName('trailing. . '), 'trailing')
        assert.equal(safeFileName('CON'), '_CON')
        assert.equal(safeFileName('nul.txt'), '_nul.txt')
        assert.equal(safeFileName('x'.repeat(300)).length, 200)
        assert.equal(safeFileName('한글 파일.txt'), '한글 파일.txt')
    })

    it('picks a free name for "keep both"', () => {
        const taken = new Set(['a.txt', 'a (1).txt', 'README'])
        assert.equal(uniqueFileName('a.txt', n => taken.has(n)), 'a (2).txt')
        assert.equal(uniqueFileName('README', n => taken.has(n)), 'README (1)')
        assert.equal(uniqueFileName('.bashrc', n => n === '.bashrc'), '.bashrc (1)')
        assert.equal(uniqueFileName('new.txt', n => taken.has(n)), 'new.txt')
    })

    it('ZFILE info round trip, and lenient parsing', () => {
        const info = fileInfo('데이터.csv', 1234, new Date(1700000000000), 2, 5000)
        assert.equal(info.toString('latin1').split('\0')[1], '1234 14524770400 0 0 2 5000')
        assert.deepEqual(parseFileInfo(info), { name: '데이터.csv', size: 1234, mtime: new Date(1700000000000), filesLeft: 2, bytesLeft: 5000 })
        assert.deepEqual(parseFileInfo(Buffer.from('only-name\0')), { name: 'only-name', size: undefined, filesLeft: undefined, bytesLeft: undefined })
        assert.deepEqual(parseFileInfo(Buffer.from('x\x0010\0')), { name: 'x', size: 10, filesLeft: undefined, bytesLeft: undefined })
    })
})

