## What and why

<!-- What does this change and why? Link the issue: "Fixes #123". English or Korean is fine. -->

## Checklist

- [ ] Nothing is installed on the server (only SSH, SFTP/FTP and commands that are already there).
- [ ] Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) in English (`npm run hooks:install` checks them).
- [ ] `npm run lint`, `npm run typecheck` and `npm test` pass; `npm run test:e2e` for UI changes.
- [ ] New UI strings use `t('…')` with a Korean translation in `l10n/bundle.l10n.ko.json` (and `package.nls*.json` for commands and settings).
- [ ] README.md / README.ko.md and CHANGELOG.md (`## Unreleased`) updated for user-visible changes.
- [ ] No passwords, keys or private host names in code, tests or screenshots.
