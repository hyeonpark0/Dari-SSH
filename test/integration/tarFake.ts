/**
 * A fake server-side tar for the in-process test server: answers the archive transfer probe and
 * really packs / unpacks the served folder (in Node), like `tar -C … -czf - -- name` and
 * `mkdir -p -- dir && tar -C dir -xpzf -` would on a real server.
 */
import * as fs from 'fs'
import * as path from 'path'
import { Readable, Writable } from 'stream'
import { pipeline } from 'stream/promises'
import * as zlib from 'zlib'
import type { ServerChannel } from 'ssh2'
import { TarReader } from '../../src/sftp/tarFormat'
import { LocalExtractor, packFolder } from '../../src/sftp/tarLocal'

export interface FakeTar {
    /** tar on the PATH (false: the probe finds none and tar commands fail with 127) */
    available: boolean
    gzip: boolean
    /** Bytes the fake "disk" takes in an upload before it reports No space left on device (0: no limit) */
    diskLimit: number
}

/** Words of a command line built with shellQuote ('…' with '\'' for quotes) */
export function shellWords (command: string): string[] {
    const words: string[] = []
    let cur = ''
    let inWord = false
    for (let i = 0; i < command.length; i++) {
        const c = command[i]
        if (c === "'") {
            const end = command.indexOf("'", i + 1)
            cur += command.slice(i + 1, end)
            i = end
            inWord = true
        } else if (c === '\\') {
            cur += command[++i]
            inWord = true
        } else if (c === ' ') {
            if (inWord) {
                words.push(cur)
            }
            cur = ''
            inWord = false
        } else {
            cur += c
            inWord = true
        }
    }
    if (inWord) {
        words.push(cur)
    }
    return words
}

/** Handles the command when it is one of ours; returns false otherwise */
export function handleTarExec (command: string, stream: ServerChannel, toFsPath: (remote: string) => string, fake: FakeTar, events: string[]): boolean {
    const finish = (code: number, stderr = ''): void => {
        if (stderr) {
            stream.stderr.write(stderr)
        }
        stream.exit(code)
        stream.end()
    }
    if (command.startsWith('echo @@dari-tar;')) {
        stream.write(['@@dari-tar', ...(fake.available ? ['tar=1'] : []), ...(fake.gzip ? ['gzip=1'] : []),
            fake.available ? 'tar (GNU tar) 1.34' : 'sh: tar: not found', ''].join('\n'))
        finish(0)
        return true
    }
    const words = shellWords(command)
    const tarAt = words.indexOf('tar')
    if (tarAt < 0 || !/^(tar |mkdir -p -- )/.test(command)) {
        return false
    }
    if (!fake.available) {
        finish(127, 'sh: tar: not found\n')
        return true
    }
    const args = words.slice(tarAt + 1)
    const dir = args[args.indexOf('-C') + 1]
    const mode = args[args.indexOf('-C') + 2]
    if (/^-c/.test(mode)) {
        const gzip = mode.includes('z')
        const exclude = args.filter(a => a.startsWith('--exclude=')).map(a => a.slice('--exclude='.length))
        const name = args[args.length - 1]
        const abs = path.join(toFsPath(dir), name)
        events.push(`tar:create:${dir}:${name}:${gzip ? 'gz' : 'raw'}:${exclude.join(',')}`)
        if (!fs.existsSync(abs)) {
            const end = gzip ? zlib.gzipSync(Buffer.alloc(10240)) : Buffer.alloc(10240)
            stream.write(end)
            finish(2, `tar: ${name}: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n`)
            return true
        }
        const source = Readable.from(packFolder(abs, { exclude, platform: 'linux' }))
        const out = gzip ? source.pipe(zlib.createGzip()) : source
        // keep the channel open after the data: exit status first, then end
        pipeline(out, stream, { end: false })
            .then(() => finish(0), (e: unknown) => finish(2, `tar: ${String(e)}\n`))
        return true
    }
    if (/^-x/.test(mode)) {
        const gzip = mode.includes('z')
        const dest = toFsPath(dir)
        events.push(`tar:extract:${dir}:${gzip ? 'gz' : 'raw'}`)
        fs.mkdirSync(dest, { recursive: true })
        const extractor = new LocalExtractor({ dest, platform: 'linux' })
        const reader = new TarReader(extractor)
        let written = 0
        const sink = new Writable({
            write (chunk: Buffer, _enc, cb) {
                written += chunk.length
                if (fake.diskLimit && written > fake.diskLimit) {
                    cb(new Error('No space left on device'))
                    return
                }
                reader.push(chunk).then(() => cb(), cb)
            },
            final (cb) {
                reader.end().then(() => extractor.finish()).then(() => cb(), cb)
            },
        })
        // not pipeline(): it would destroy the channel on an error before tar's message goes out
        let failed = false
        const fail = (e: Error): void => {
            if (failed) {
                return
            }
            failed = true
            // close the file the extractor was writing, like the real download path does
            void extractor.abort()
            stream.unpipe()
            stream.resume()
            finish(2, /No space/.test(e.message) ? 'tar: proj/file: Cannot write: No space left on device\ntar: Exiting with failure status due to previous errors\n' : `tar: ${e.message}\n`)
        }
        sink.on('error', fail)
        sink.on('finish', () => finish(0))
        if (gzip) {
            const gunzip = zlib.createGunzip()
            gunzip.on('error', fail)
            stream.pipe(gunzip).pipe(sink)
        } else {
            stream.pipe(sink)
        }
        return true
    }
    finish(2, `tar: unexpected command ${command}\n`)
    return true
}
