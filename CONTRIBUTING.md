# Contributing to Dari SSH

## Setup

```bash
npm install
npm run hooks:install   # enables the commit-msg check and the commit template
npm run build
npm test                # unit + integration tests (in-process SSH/SFTP server, no Docker needed)
npm run test:e2e        # runs the extension inside VS Code
npm run test:docker     # real OpenSSH servers, see test/docker/README.md
```

Press F5 in VS Code ("Run Extension") to start a development host.

Before pushing, make sure these pass (CI runs the same):

```bash
npm run lint && npm run typecheck && npm test && npm run commitlint
```

## Branches

- `main` is always releasable. Do not push broken builds to it.
- Work on short-lived branches named `<type>/<short-description>`,
  e.g. `feat/x11-forwarding`, `fix/jump-host-timeout`, `docs/contributing`.
- Merge with a pull request once CI is green. Prefer **rebase** or **squash** merges to keep
  history linear; a squash commit title must follow the commit convention below.

## Commit messages

All commit messages are written in **English** and follow
[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).
`scripts/check-commit-msg.mjs` enforces the rules locally (commit-msg hook) and in CI.

```
<type>(<scope>)!: <subject>

<body>

<footer>
```

### Header

- **type** (required) — one of:

  | type | use for | release |
  |---|---|---|
  | `feat` | a new user-facing feature | minor |
  | `fix` | a bug fix | patch |
  | `perf` | a performance improvement | patch |
  | `refactor` | code change that neither fixes a bug nor adds a feature | — |
  | `docs` | documentation only (README, docs/, comments) | — |
  | `test` | adding or fixing tests only | — |
  | `build` | build system, packaging, dependencies (`esbuild`, `package.json`, `.vscodeignore`) | — |
  | `ci` | CI configuration (`.github/`) | — |
  | `chore` | maintenance that fits nothing else (repo files, releases) | — |
  | `style` | formatting only, no code change | — |
  | `revert` | reverts a previous commit | — |

- **scope** (optional, lowercase, comma-separated for several) — the area touched:

  | scope | area |
  |---|---|
  | `core` | `src/core` — events, logging, async utilities |
  | `config` | `src/config` — host profiles, settings, `~/.ssh/config` import, secrets |
  | `ssh` | `src/ssh` — connection lifecycle, connection manager |
  | `auth` | authentication, host key verification, `known_hosts` |
  | `transport` | jump hosts, ProxyCommand, SOCKS/HTTP proxies |
  | `forward` | `src/forward` — port forwarding |
  | `terminal` | `src/terminal` — pseudoterminal, login scripts, reconnect |
  | `sftp` | `src/sftp` — file system provider and SFTP operations |
  | `ui` | `src/ui` — sidebar, commands, prompts, menus |
  | `e2e` / `docker` | the VS Code E2E suite / the Docker OpenSSH test environment |
  | `deps` | dependency updates |
  | `release` | version bumps and release notes |
  | `repo` | repository meta files (`.gitignore`, `.editorconfig`, hooks) |

- **`!`** after the type/scope marks a breaking change (also add a `BREAKING CHANGE:` footer).
  Renamed settings or command ids, and dropped features, are breaking.
- **subject** — imperative mood ("add", not "added"/"adds"), starts lowercase, no trailing period.
- The whole header is at most **72 characters**.

### Body (optional)

- Separated from the header by one blank line; wrap at 72 characters (hard limit 100).
- Explain **what** changed and **why**, not how. Mention user-visible behaviour and trade-offs.

### Footer (optional)

- `BREAKING CHANGE: <description and migration path>`
- `Refs: #12`, `Closes: #34`
- `Co-Authored-By: Name <email>`

### Examples

```
feat(transport): connect through SOCKS5 and HTTP CONNECT proxies

The proxy resolves the target host name, so hosts that are only
resolvable on the proxy side work as well.
```

```
fix(transport): pause the proxy socket before handing it to ssh2

The SSH banner arrived while the socket was flowing and was lost,
which made every proxied connection hang until readyTimeout.
```

```
refactor!: rename extension to Dari SSH

BREAKING CHANGE: settings moved from sshTool.* to dari.*. User
settings are copied automatically on first start; saved passwords
must be entered again because the extension id changed.
```

### One logical change per commit

- Keep refactors, formatting and behaviour changes in separate commits.
- Tests belong in the same commit as the code they cover, unless the commit only adds tests.
- Every commit on `main` should build and pass the tests.

## Localization

The UI is English by default and Korean when VS Code's display language is Korean.

- **Messages in code:** write them in English with `t()` from `src/core/l10n.ts`:
  `t('Connecting to {0}…', name)`. The first argument must be a single-quoted literal on one line;
  values go in as `{0}`, `{1}` — never build a message with `+` or a template literal. Do not call
  `t()` at module load time. Plain log lines (`logger.*`) stay English without `t()`.
- **Korean:** add the English message as a key to `l10n/bundle.l10n.ko.json` with its Korean text.
- **Manifest** (command titles, setting descriptions, welcome view): use `%key%` in `package.json` and
  add the key to both `package.nls.json` (English) and `package.nls.ko.json` (Korean).
- `test/unit/l10n.test.ts` fails when a message has no Korean translation, a translation is unused,
  placeholders differ, or Korean text is left in the code.
- To run the E2E suite in Korean: `DARI_E2E_LOCALE=ko npm run test:e2e` (the Korean language pack must
  be installed in that VS Code).

## Versioning and releases

- [Semantic Versioning](https://semver.org/). While the version is `0.x`, breaking changes bump the
  minor version and everything else bumps the patch version.
- Release steps:
  1. Update `version` in `package.json` and add a section to `CHANGELOG.md`.
  2. Commit as `chore(release): vX.Y.Z`.
  3. Tag `vX.Y.Z` (annotated) and push the tag. CI checks that the tag matches `package.json`, builds the `.vsix` and
     creates a GitHub Release with it; the release notes are that version's `CHANGELOG.md` section
     (`node scripts/release-notes.mjs vX.Y.Z` shows them locally).

## Code style

- TypeScript strict mode; `npm run lint` must pass. Indent with 4 spaces (2 in JSON/YAML).
- Code, comments, identifiers, commit messages and CONTRIBUTING are English.
- See [Localization](#localization) for user-facing text.
- Never log or persist secrets in plain text. Store them only through `SecretStorage`.
- Nothing may be installed on the remote server. Features must work with plain SSH + SFTP.
