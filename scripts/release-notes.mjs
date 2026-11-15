#!/usr/bin/env node
/**
 * Prints the CHANGELOG.md section of one version (release notes for PKG-06) and checks that a
 * release tag matches package.json.
 *
 *   node scripts/release-notes.mjs v0.14.0        # notes of that version; fails if the tag ≠ package.json
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** The body of "## <version>" up to the next "## " heading, trimmed; undefined when missing. */
export function changelogSection (changelog, version) {
    const lines = changelog.replace(/\r\n/g, '\n').split('\n')
    const start = lines.findIndex(l => l.trim() === `## ${version}` || l.trim().startsWith(`## ${version} `))
    if (start < 0) {
        return undefined
    }
    const rest = lines.slice(start + 1)
    const end = rest.findIndex(l => l.startsWith('## '))
    const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim()
    return body || undefined
}

function main (argv) {
    const tag = argv[0]
    if (!tag || !/^v\d+\.\d+\.\d+/.test(tag)) {
        console.error('usage: release-notes.mjs vX.Y.Z')
        return 2
    }
    const version = tag.slice(1)
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
    if (pkg.version !== version) {
        console.error(`tag ${tag} does not match package.json version ${pkg.version}`)
        return 1
    }
    const notes = changelogSection(readFileSync('CHANGELOG.md', 'utf8'), version)
    if (!notes) {
        console.error(`CHANGELOG.md has no section "## ${version}"`)
        return 1
    }
    console.log(notes)
    return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exit(main(process.argv.slice(2)))
}
