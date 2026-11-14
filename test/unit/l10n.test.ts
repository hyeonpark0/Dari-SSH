/**
 * Localization coverage (DOC-01/02): every message in the code and the manifest has a Korean
 * translation, translations keep the same placeholders, and no Korean text is left in the code.
 */
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import { formatMessage, setTranslator, t } from '../../src/core/l10n'

const root = path.resolve(__dirname, '../../..')
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/

function sourceFiles (dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name)
        return e.isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : []
    })
}

const files = sourceFiles(path.join(root, 'src')).map(p => ({ rel: path.relative(root, p).replace(/\\/g, '/'), text: fs.readFileSync(p, 'utf8') }))

/** Calls of t( … ) — the function itself, not methods like foo.t( or words ending in t */
const CALL = /(?<![\w.$])t\(\s*/g
/** A single-quoted literal with escapes */
const LITERAL = /^'((?:[^'\\\n]|\\.)*)'/

function unescape (s: string): string {
    return JSON.parse(`"${s.replace(/\\'/g, '\'').replace(/"/g, '\\"')}"`) as string
}

function messagesInCode (): { messages: Map<string, string[]>, problems: string[] } {
    const messages = new Map<string, string[]>()
    const problems: string[] = []
    for (const f of files) {
        if (f.rel === 'src/core/l10n.ts') {
            continue
        }
        for (const m of f.text.matchAll(CALL)) {
            const rest = f.text.slice(m.index! + m[0].length)
            const lit = LITERAL.exec(rest)
            const line = f.text.slice(0, m.index).split('\n').length
            if (!lit) {
                problems.push(`${f.rel}:${line}: the first argument of t() must be a single-quoted string literal`)
                continue
            }
            const msg = unescape(lit[1])
            messages.set(msg, [...(messages.get(msg) ?? []), `${f.rel}:${line}`])
        }
    }
    return { messages, problems }
}

function placeholders (s: string): string[] {
    return [...new Set(s.match(/\{\d+\}/g) ?? [])].sort()
}

function readJson (rel: string): Record<string, string> {
    return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as Record<string, string>
}

describe('t()', () => {
    it('formats placeholders and stays English without a translator', () => {
        assert.equal(t('Connecting to {0} on port {1}…', 'web', 22), 'Connecting to web on port 22…')
        assert.equal(formatMessage('{1} {0} {2}', ['a', 'b']), 'b a {2}')
    })

    it('uses the installed translator', () => {
        setTranslator((m, ...a) => `[${formatMessage(m, a)}]`)
        try {
            assert.equal(t('Hello {0}', 'x'), '[Hello x]')
        } finally {
            setTranslator(undefined)
        }
    })
})

describe('Korean runtime bundle (l10n/bundle.l10n.ko.json)', () => {
    const { messages, problems } = messagesInCode()
    const ko = readJson('l10n/bundle.l10n.ko.json')

    it('every t() call uses a literal message', () => {
        assert.deepEqual(problems, [])
        assert.ok(messages.size > 100, `found only ${messages.size} messages`)
    })

    it('translates every message used in the code', () => {
        const missing = [...messages.keys()].filter(m => !(m in ko)).map(m => `${JSON.stringify(m)} (${messages.get(m)![0]})`)
        assert.deepEqual(missing, [])
    })

    it('has no translations that are no longer used', () => {
        assert.deepEqual(Object.keys(ko).filter(k => !messages.has(k)), [])
    })

    it('keeps the placeholders of every message', () => {
        const wrong = Object.entries(ko).filter(([en, k]) => JSON.stringify(placeholders(en)) !== JSON.stringify(placeholders(k)))
        assert.deepEqual(wrong, [])
    })

    it('leaves no Korean text in the code (comments included)', () => {
        const left = files.flatMap(f => f.text.split('\n').map((l, i) => [i + 1, l] as const)
            .filter(([, l]) => HANGUL.test(l)).map(([i, l]) => `${f.rel}:${i}: ${l.trim()}`))
        assert.deepEqual(left, [])
    })

    it('messages are English (no Korean keys)', () => {
        assert.deepEqual([...messages.keys()].filter(m => HANGUL.test(m)), [])
    })
})

describe('manifest localization (package.nls*.json)', () => {
    const pkgText = fs.readFileSync(path.join(root, 'package.json'), 'utf8')
    const en = readJson('package.nls.json')
    const ko = readJson('package.nls.ko.json')
    const used = new Set([...pkgText.matchAll(/"%([^%"]+)%"/g)].map(m => m[1]))

    it('package.json has no hard-coded Korean', () => {
        assert.equal(HANGUL.test(pkgText), false)
    })

    it('every %key% exists in English and Korean, and no key is unused', () => {
        assert.deepEqual([...used].filter(k => !(k in en)), [], 'missing in package.nls.json')
        assert.deepEqual([...used].filter(k => !(k in ko)), [], 'missing in package.nls.ko.json')
        assert.deepEqual(Object.keys(en).filter(k => !used.has(k)), [], 'unused English keys')
        assert.deepEqual(Object.keys(ko).filter(k => !used.has(k)), [], 'unused Korean keys')
    })

    it('English strings are English and Korean strings are translated', () => {
        assert.deepEqual(Object.entries(en).filter(([, v]) => HANGUL.test(v)).map(([k]) => k), [])
        // product words and placeholders-only strings may stay the same; everything else is translated
        const productName = (JSON.parse(pkgText) as { displayName: string }).displayName
        const same = Object.keys(en).filter(k => en[k] === ko[k] && en[k] !== productName && /[a-z]{3}/.test(en[k]))
        assert.deepEqual(same, [])
    })

    it('points VS Code at the runtime bundles', () => {
        const pkg = JSON.parse(pkgText) as { l10n?: string }
        assert.equal(pkg.l10n, './l10n')
    })
})
