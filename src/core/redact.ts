/**
 * SEC-31: commands written to the log (and so to "Copy Diagnostics") with values that look like
 * secrets replaced by ***: password / token / secret / key options and variables, sshpass -p,
 * mysql -p…, and the password in user:password@ URLs. No `vscode` import (unit tested).
 */

const MASK = '***'
/** A value: "quoted", 'quoted' or up to the next space */
const VALUE = String.raw`("[^"]*"|'[^']*'|\S+)`
const SECRET_WORD = String.raw`(?:pass(?:word|wd|phrase)?|pwd|token|secret|api[_-]?key|private[_-]?key|credentials?)`

const RULES: [RegExp, string][] = [
    // --password=x, --service-token-secret x, -token x
    [new RegExp(String.raw`(--?[\w-]*${SECRET_WORD}[\w-]*)(=|\s+)${VALUE}`, 'gi'), `$1$2${MASK}`],
    // DB_PASSWORD=x, export API_KEY=x, AWS_SECRET_ACCESS_KEY=x
    [new RegExp(String.raw`\b([A-Za-z_]\w*(?:${SECRET_WORD}|_KEY)\w*)=${VALUE}`, 'gi'), `$1=${MASK}`],
    // sshpass -p x
    [new RegExp(String.raw`(\bsshpass\s+-p\s*)${VALUE}`, 'g'), `$1${MASK}`],
    // mysql -px, mysqldump -px
    [new RegExp(String.raw`(\bmysql(?:dump|admin)?\b[^\n]*?\s-p)(?=\S)${VALUE}`, 'g'), `$1${MASK}`],
    // Authorization: Bearer x
    [/(\bBearer\s+)(\S+)/gi, `$1${MASK}`],
    // scheme://user:password@host
    [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${MASK}@`],
]

export function redactSecrets (command: string): string {
    let out = command
    for (const [re, replacement] of RULES) {
        out = out.replace(re, replacement)
    }
    return out
}
