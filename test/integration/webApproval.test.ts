/**
 * DARI-05 against the in-process SSH server: GMTerminal's browser approval over keyboard-interactive.
 * The links found are what the VS Code UI turns into "Open in Browser" buttons.
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { nullLogger } from '../../src/core/log'
import { HostProfile, PROFILE_DEFAULTS } from '../../src/config/profile'
import { MemorySecretStore } from '../../src/config/secrets'
import { ConnectionDeps, ConnectionUi, KeyboardInteractivePrompt, SshConnection } from '../../src/ssh/connection'
import { findWebLinks } from '../../src/ssh/webLinks'
import { KnownHostsStore } from '../../src/ssh/knownHosts'
import { startTestServer, TestServer, WEB_APPROVAL_URL } from './testServer'

let server: TestServer
let tmp: string

/** What the keyboard-interactive UI was shown, and the answers it gives */
interface KiRound { instructions: string, prompts: KeyboardInteractivePrompt[], links: string[] }

function makeUi (answers: string[], rounds: KiRound[] = []): ConnectionUi {
    return {
        askUsername: async () => undefined,
        askPassword: async () => ({ value: 'secret', remember: false }),
        askPassphrase: async () => undefined,
        askKeyboardInteractive: async (_p, name, instructions, prompts) => {
            // What the VS Code UI turns into "Open in Browser" buttons
            rounds.push({ instructions, prompts, links: findWebLinks([name, instructions, ...prompts.map(p => p.prompt)].join('\n')) })
            const answer = answers.shift()
            return answer === undefined ? undefined : prompts.map(() => answer)
        },
        confirmHostKey: async () => 'once',
        offerToSave: async () => false,
        confirmProxyCommand: async () => true,
        showError: () => undefined,
    }
}

function profile (over: Partial<HostProfile>): HostProfile {
    return {
        ...PROFILE_DEFAULTS, id: 'gmt', name: 'gmt', host: '127.0.0.1', port: server.port, user: 'pw',
        auth: 'password', privateKeys: [], readyTimeout: 5000, source: 'settings', unsupported: [], ...over,
    } as HostProfile
}

function deps (ui: ConnectionUi, over: Partial<ConnectionDeps> = {}): ConnectionDeps {
    return {
        ui, secrets: new MemorySecretStore(), knownHosts: new KnownHostsStore(path.join(tmp, `kh_${Math.random()}`)), logger: nullLogger,
        verifyHostKeys: () => true, homedir: tmp, env: {}, platform: 'linux', agentPath: () => undefined, ...over,
    }
}

before(async () => {
    server = await startTestServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-gmt-'))
})

after(async () => {
    await server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
    server.events.length = 0
})

describe('browser approval links in keyboard-interactive (DARI-05)', () => {
    it('finds the approval link in each round; Enter after approving signs in', async () => {
        const rounds: KiRound[] = []
        // Enter before approving (the server says "not approved yet"), then Enter again
        const conn = new SshConnection(profile({ user: 'web', auth: 'keyboardInteractive' }), deps(makeUi(['', ''], rounds)))
        await conn.connect()
        try {
            assert.equal(conn.state, 'connected')
            assert.deepEqual(server.events.filter(e => e.startsWith('web:round')), ['web:round:1', 'web:round:2'])
            assert.equal(rounds.length, 2)
            // English instructions, and the Korean "pending" text where Hangul follows the link directly
            assert.deepEqual(rounds.map(r => r.links), [[WEB_APPROVAL_URL], [WEB_APPROVAL_URL]])
            assert.equal(rounds[0].prompts[0].echo, true)
        } finally {
            conn.dispose()
        }
    })

    it('still takes a typed code', async () => {
        const rounds: KiRound[] = []
        const conn = new SshConnection(profile({ user: 'web', auth: 'keyboardInteractive' }), deps(makeUi(['123456'], rounds)))
        await conn.connect()
        try {
            assert.equal(rounds.length, 1)
            assert.equal(conn.state, 'connected')
        } finally {
            conn.dispose()
        }
    })

    it('offers no link for a prompt without one', async () => {
        const rounds: KiRound[] = []
        const conn = new SshConnection(profile({ user: 'ki', auth: 'keyboardInteractive' }), deps(makeUi(['123456'], rounds)))
        await conn.connect()
        try {
            assert.deepEqual(rounds.map(r => r.links), [[]])
        } finally {
            conn.dispose()
        }
    })
})
