# Security policy

Dari SSH handles SSH connections, passwords, keys and remote files, so security reports are welcome and taken seriously.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately on GitHub: the repository's **Security** tab → **Report a vulnerability**. Include:

- what an attacker can do (for example: run a command on the client, read a saved password, write a file outside a folder),
- who the attacker is (a malicious server, another user on the same computer or server, a repository opened in VS Code, another extension),
- steps or a proof of concept, and the Dari SSH and VS Code versions.

You can write in English or Korean. You will get an answer within a week. Fixes are released as soon as possible and credited in the CHANGELOG unless you ask otherwise.

## Supported versions

Only the latest release gets security fixes. Update through the Marketplace / Open VSX or the repository's Releases page.

## Scope

In scope: the extension in this repository — its SSH, SFTP and FTP code, terminals, webviews, settings handling, commands and the API it exports.

Out of scope: vulnerabilities in VS Code itself, in OpenSSH or other servers, and attacks that need full control of the user's computer already.

The last full review is in [docs/security-review-2026-11.md](docs/security-review-2026-11.md) (Korean).

---

## 보안 취약점 신고 (한국어)

보안 문제는 **공개 이슈로 올리지 말고**, 저장소의 **Security** 탭 → **Report a vulnerability** 로 비공개 신고해 주세요. 공격자가 무엇을 할 수 있는지, 공격자가 누구인지 (악성 서버, 같은 PC·서버의 다른 사용자, VS Code 로 연 저장소, 다른 확장), 재현 방법과 버전을 적어 주시면 됩니다. 일주일 안에 답하고, 고친 뒤 CHANGELOG 에 기여를 밝힙니다 (원하지 않으면 생략). 보안 수정은 최신 버전에만 합니다.
