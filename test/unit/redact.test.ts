import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { redactSecrets } from '../../src/core/redact'

describe('secrets in logged commands (SEC-31)', () => {
    const cases: [string, string][] = [
        ['sshpass -p hunter2 ssh -W %h:%p bastion', 'sshpass -p *** ssh -W %h:%p bastion'],
        ['cloudflared access ssh --hostname h --service-token-id abc --service-token-secret s3cr3t', 'cloudflared access ssh --hostname h --service-token-id *** --service-token-secret ***'],
        ['tool --password="two words" --user me', 'tool --password=*** --user me'],
        ['mysql -u root -pS3cret db', 'mysql -u root -p*** db'],
        ['DB_PASSWORD=abc ./run.sh', 'DB_PASSWORD=*** ./run.sh'],
        ['export AWS_SECRET_ACCESS_KEY=AKIA123', 'export AWS_SECRET_ACCESS_KEY=***'],
        ['curl -H "Authorization: Bearer eyJabc" https://x', 'curl -H "Authorization: Bearer *** https://x'],
        ['git clone https://me:tok123@github.com/a/b', 'git clone https://me:***@github.com/a/b'],
    ]
    for (const [input, expected] of cases) {
        it(`masks ${JSON.stringify(input)}`, () => assert.equal(redactSecrets(input), expected))
    }

    it('leaves ordinary commands alone', () => {
        for (const cmd of ['df -h /', 'ssh -W %h:%p bastion', 'systemctl status nginx', 'ls -la /var/log', 'nc -X 5 -x proxy:1080 %h %p']) {
            assert.equal(redactSecrets(cmd), cmd)
        }
    })
})
