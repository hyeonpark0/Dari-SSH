/**
 * `sz` / `rz` for the fake shell of testServer.ts (E2E). The shell's current folder is /home.
 *   - `sz lines.txt ctl.bin` plays the stream recorded from lrzsz 0.12.21rc (test/fixtures/zmodem), after
 *     the client's ZRINIT, and says "OO" after the client's ZFIN
 *   - `sz <files>` sends served files with the extension's own ZModem sender; `slow.bin` trickles (for
 *     cancelling)
 *   - `rz` receives into /home with the extension's own receiver; a file that exists is refused
 *     (ZSKIP), like lrzsz without -y
 */
import * as fs from 'fs'
import * as path from 'path'
import { hexHeader, ZFIN, ZReader, ZRINIT, ZRQINIT } from '../../src/terminal/zmodem'
import { FileSource, SessionOptions, ZmodemReceiver, ZmodemSender } from '../../src/terminal/zmodemSession'

const FIXTURES = path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'zmodem')

interface Shell {
    write (data: Buffer | string): boolean
    once (event: 'drain', fn: () => void): unknown
}

export interface FakeZmodem {
    feed (data: Buffer): void
}

/** The sz / rz command at the end of what was typed (ends with Enter), or undefined */
export function zmodemCommand (typed: string): { kind: 'sz', files: string[] } | { kind: 'rz' } | undefined {
    const m = /(?:^|[\r\n])[ ]*(rz|sz[ ][^\r\n]*)\r$/.exec(typed)
    if (!m) {
        return undefined
    }
    if (m[1] === 'rz') {
        return { kind: 'rz' }
    }
    // Words, with shellQuote's quoting removed; "--" ends the options
    const words = [...m[1].slice(3).matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map(w => w[1] !== undefined ? w[1].replace(/'\\''/g, '\'') : w[2])
    return { kind: 'sz', files: words.filter(w => w !== '--') }
}

/** Starts sz / rz on the fake shell; `done` when it is over (the shell takes input again) */
export function startFakeZmodem (cmd: NonNullable<ReturnType<typeof zmodemCommand>>, shell: Shell, home: string, events: string[], done: () => void): FakeZmodem {
    const finish = (): void => {
        shell.write('\r\n$ ')
        done()
    }
    const inner = cmd.kind === 'rz'
        ? fakeRz(shell, home, events, finish)
        : cmd.files.join(' ') === 'lines.txt ctl.bin' ? recordedSz(shell, events, finish) : fakeSz(cmd.files, shell, home, events, finish)
    return {
        feed: data => {
            // What the user types while a transfer runs must not reach the server
            if (data.includes('typed-during')) {
                events.push('zmodem:typing-leaked')
            }
            inner.feed(data)
        },
    }
}

function recordedSz (shell: Shell, events: string[], finish: () => void): FakeZmodem {
    const stream = fs.readFileSync(path.join(FIXTURES, 'sz-lines-ctl.bin'))
    const start = stream.indexOf(hexHeader(ZRQINIT, [0, 0, 0, 0])) + hexHeader(ZRQINIT, [0, 0, 0, 0]).length
    const oo = stream.lastIndexOf('OO')
    events.push('zmodem:sz:start')
    shell.write(stream.subarray(0, start))
    const reader = new ZReader()
    let state: 'init' | 'data' | 'over' = 'init'
    return {
        feed: data => {
            for (const ev of reader.feed(data)) {
                if (ev.kind !== 'header') {
                    continue
                }
                events.push(`zmodem:sz:got:${ev.header.type}`)
                if (state === 'init' && ev.header.type === ZRINIT) {
                    state = 'data'
                    // As an SSH channel would deliver it: in pieces
                    const body = stream.subarray(start, oo)
                    for (let i = 0; i < body.length; i += 500) {
                        shell.write(body.subarray(i, i + 500))
                    }
                } else if (state === 'data' && ev.header.type === ZFIN) {
                    state = 'over'
                    shell.write('OO')
                    events.push('zmodem:sz:done')
                    finish()
                }
            }
        },
    }
}

function fakeSz (files: string[], shell: Shell, home: string, events: string[], finish: () => void): FakeZmodem {
    events.push('zmodem:sz:start')
    shell.write('rz\r')
    shell.write(hexHeader(ZRQINIT, [0, 0, 0, 0]))
    const slow = files.includes('slow.bin')
    const opts: SessionOptions = {
        io: {
            write: d => shell.write(d) && !slow,
            whenWritable: () => new Promise<void>(resolve => setTimeout(resolve, slow ? 5 : 0)),
        },
        onEnd: result => {
            events.push(`zmodem:sz:${result.status}`)
            finish()
        },
    }
    const reader = new ZReader()
    let sender: ZmodemSender | undefined
    return {
        feed: data => {
            if (sender) {
                sender.feed(data)
                return
            }
            const zrinit = reader.feed(data).find(e => e.kind === 'header' && e.header.type === ZRINIT)
            if (zrinit?.kind === 'header') {
                sender = new ZmodemSender(opts, zrinit.header)
                const sources: FileSource[] = files.map(name => {
                    const data = fs.readFileSync(path.join(home, name))
                    return { name, size: data.length, read: async (o, l) => data.subarray(o, o + l) }
                })
                void sender.run(sources)
            }
        },
    }
}

function fakeRz (shell: Shell, home: string, events: string[], finish: () => void): FakeZmodem {
    events.push('zmodem:rz:start')
    shell.write('rz waiting to receive.')
    const receiver = new ZmodemReceiver({
        io: { write: d => shell.write(d), whenWritable: async () => undefined },
        onEnd: result => {
            events.push(`zmodem:rz:${result.status}:${result.files.map(f => `${f.name}=${f.status}`).join(',')}`)
            finish()
        },
    }, {
        open: async offer => {
            const file = path.join(home, path.basename(offer.name))
            if (fs.existsSync(file)) {
                return undefined
            }
            const chunks: Buffer[] = []
            return {
                write: c => void chunks.push(Buffer.from(c)),
                close: async () => fs.writeFileSync(file, Buffer.concat(chunks)),
                abort: async () => undefined,
            }
        },
    })
    receiver.start()
    return receiver
}
