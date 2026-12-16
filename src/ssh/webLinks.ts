/**
 * DARI-05: web links in what a server shows during login (keyboard-interactive instructions and
 * prompts), e.g. a bastion's "approve this sign-in in your browser" page. Only http and https.
 */

/** Links offered at most per prompt */
export const MAX_WEB_LINKS = 3

/**
 * ASCII characters a URL may contain (RFC 3986), so a link stops at spaces, quotes, angle
 * brackets, control characters (terminal colours) and text in other scripts that follows it
 * directly (the Korean "{url}\uC5D0\uC11C", "at {url}")
 */
const URL_RE = /\bhttps?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi

/** Terminal escape sequences (colours): taken out as a space, so they neither hide nor extend a link */
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)/g

/** Punctuation that ends a sentence rather than the link */
const TRAILING = /[.,;:!?'*]+$/

/** Drops a closing bracket at the end that has no opening one inside the link: "(see https://x/a)" */
function trimUnbalanced (url: string): string {
    for (const [open, close] of [['(', ')'], ['[', ']']] as const) {
        while (url.endsWith(close) && url.split(open).length < url.split(close).length) {
            url = url.slice(0, -1).replace(TRAILING, '')
        }
    }
    return url
}

/** The http(s) links in `text`, in order, without duplicates, at most `MAX_WEB_LINKS` */
export function findWebLinks (text: string): string[] {
    const links: string[] = []
    for (const m of text.replace(ESCAPES, ' ').matchAll(URL_RE)) {
        const url = trimUnbalanced(m[0].replace(TRAILING, ''))
        let parsed: URL
        try {
            parsed = new URL(url)
        } catch {
            continue
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || links.includes(url)) {
            continue
        }
        links.push(url)
        if (links.length === MAX_WEB_LINKS) {
            break
        }
    }
    return links
}

/** The host a link opens, as the browser will see it (shown before opening; "user@" parts are not the host) */
export function linkHost (url: string): string {
    return new URL(url).host
}
