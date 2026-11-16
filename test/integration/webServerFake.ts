/**
 * The fake web servers of the test server: the report is the real script output captured from
 * Docker (Debian 12 with nginx and Apache, see test/fixtures/webserver), the root steps (config
 * test, reload, site links) are answered by a tiny model: the config can be "broken" (the test
 * fails), sudo can want a password.
 */
import * as fs from 'fs'
import * as path from 'path'

export interface FakeWeb {
    /** The config test fails */
    broken: boolean
    /** sudo -n wants a password for every step */
    password: boolean
}

const MARKER = '@@dari-webserver 1'
const ACTION_MARKER = '@@dari-webserver-action 1'

/** argv of `O=$(asroot 'a' 'b' 2>&1)` */
function stepArgv (line: string): string[] {
    return [...line.matchAll(/'((?:[^']|'\\'')*)'/g)].map(m => m[1].replace(/'\\''/g, "'"))
}

/** The answer to a web server script, or undefined when the script is not one */
export function fakeWebServer (script: string, web: FakeWeb, events: string[], uid: number): string | undefined {
    if (script.includes(`echo '${MARKER}'`)) {
        events.push('web:report')
        const text = fs.readFileSync(path.resolve(__dirname, '../../../test/fixtures/webserver/debian12-ops.txt'), 'utf8')
        return text.replace(/^@@uid \d+$/m, `@@uid ${uid}`)
    }
    if (!script.includes(`echo '${ACTION_MARKER}'`)) {
        return undefined
    }
    const log = /\[ -r '([^']+)' \]/.exec(script)
    if (log) {
        const p = log[1]
        events.push(`weblog:${p}`)
        return `${ACTION_MARKER}\n@@log ${p.includes('nope') ? 'missing' : p.startsWith('/var/log/apache2/') ? 'sudo' : 'read'}\n`
    }
    const out = [ACTION_MARKER]
    const lines = script.split('\n')
    for (let i = 0; i < lines.length; i++) {
        const step = /^echo '@@step (\w+)'$/.exec(lines[i])
        if (!step) {
            continue
        }
        const argv = stepArgv(lines[i + 1])
        events.push(`web:${step[1]}:${argv.join(' ')}`)
        out.push(`@@step ${step[1]}`)
        let code = 0
        if (web.password) {
            out.push('|sudo: a password is required')
            code = 1
        } else if (step[1] === 'test') {
            const nginx = argv[0].endsWith('/nginx')
            if (web.broken) {
                out.push(...(nginx
                    ? ['|2026/11/16 13:38:06 [emerg] 3169#3169: unknown directive "proxy_pas" in /etc/nginx/conf.d/broken.conf:4', '|nginx: configuration file /etc/nginx/nginx.conf test failed']
                    : ['|AH00526: Syntax error on line 24 of /etc/apache2/sites-enabled/default-ssl.conf:', "|Invalid command 'SSLEngine', perhaps misspelled or defined by a module not included in the server configuration", "|Action 'configtest' failed."]))
                code = 1
            } else {
                out.push(...(nginx
                    ? ['|nginx: the configuration file /etc/nginx/nginx.conf syntax is ok', '|nginx: configuration file /etc/nginx/nginx.conf test is successful']
                    : ['|Syntax OK']))
            }
        } else {
            out.push('|')
        }
        out.push(`@@exit ${code}`)
        if (code !== 0) {
            break
        }
    }
    if (out[out.length - 1] === '@@exit 0') {
        out.push('@@end')
    }
    return `${out.join('\n')}\n`
}
