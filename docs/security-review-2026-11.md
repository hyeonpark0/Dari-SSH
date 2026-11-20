# 보안 점검 보고서 (2026-11, v0.44.0 → 마켓플레이스 공개 전)

- 대상: `main` (v0.44.0, `9d28d82`) — `src/`, `media/*.js`, `package.json` 기여 항목, `.vscodeignore`, 의존성, 패키징된 VSIX
- 관점: 공격자 (악성/침해된 SSH·FTP 서버, 공유 서버의 다른 사용자, 신뢰할 수 없는 작업 영역, 다른 확장, 가져오기 파일을 건네는 사람)
- 결과: High 2건, Medium 4건, Low 5건을 수정해 커밋 11개로 `main`에 넣었습니다(푸시 안 함). 제품 결정이 필요한 항목은 아래 "남은 항목"에 권고와 함께 정리했습니다.
- 후속: 남은 항목 중 O-01·O-02(Medium)와 O-04·O-10(Low)도 따로 고쳐 `main`에 합쳤습니다(SEC-26~29). 아래 표의 각 행에 커밋이 있습니다. 이어서 O-03·O-06·O-07·O-08·O-11과 I-10도 고쳤습니다(SEC-30~35). 마지막으로 O-05·O-09·O-12도 고쳐 Low 항목이 모두 끝났습니다(SEC-36~38). 이어서 Info 중 I-01·I-04·I-05·I-06·I-07도 고쳤습니다(SEC-39~43). 남은 Info 5건(I-02, I-03, I-08, I-09, I-11)은 설계상 그렇거나 할 일이 없는 것입니다.
- 확인: `npm test`, `npm run lint`, `npm run typecheck`, `npm run test:e2e` 통과 (아래 "검증" 참고)

## 요약

| 심각도 | 수정 | 남음 |
|---|---|---|
| Critical | 0 | 0 |
| High | 2 | 0 |
| Medium | 6 | 0 |
| Low | 15 | 0 |
| Info | 6 | 5 |

가장 위험했던 두 가지:

1. **폴더 다운로드/동기화의 경로 이탈 (High)** — `..\..\AppData\...\Startup\x.bat` 은 리눅스에서는 평범한 파일 이름입니다. Windows에서 그 폴더를 내려받거나 동기화하면 파일이 시작 프로그램 폴더 같은 곳에 써졌습니다.
2. **서버 이름의 제어 문자가 셸에 입력됨 (High)** — "여기서 터미널 열기"나 마지막 폴더 기억이 `cd -- '<경로>'`를 터미널에 입력합니다. 경로에 Ctrl-C(`\x03`)나 Ctrl-U가 들어 있으면 따옴표가 소용없고, 뒤에 붙은 명령이 사용자 권한으로 실행됐습니다.

## 발견 사항

### 수정함

| ID | 심각도 | 내용 | 위치 | 커밋 |
|---|---|---|---|---|
| S-01 | High | 원격 폴더 다운로드(VS Code 복사)와 동기화 다운로드가 서버가 정한 이름으로 대상 폴더 밖에 파일을 씀 | `src/sftp/sftpFileSystem.ts` readDirectory, `src/ui/sync.ts` transfer | `ed06ccc` |
| S-02 | High | 서버가 정한 폴더/파일 이름의 제어 문자가 터미널에 입력되어 명령 실행 | `src/terminal/sshPty.ts` (시작 `cd`), `src/terminal/osc.ts` (OSC 7/1337), `src/ui/terminalSuggest.ts` (Ctrl+Space 파일 후보) | `9e99ec5` |
| S-03 | Medium | ssh_config 내보내기에서 포워드 대상·바인드 주소·알고리즘 목록·term의 줄바꿈이 새 지시어(예: `ProxyCommand`)를 만듦 | `src/config/sshConfigExport.ts` hostBlock | `07e0125` |
| S-04 | Medium | known_hosts에 있는 것과 다른 종류의 호스트 키를 보내면 평범한 "처음 연결" 질문만 나옴 (중간자 공격 우회) | `src/ssh/knownHosts.ts`, `src/ssh/connection.ts`, `src/ui/prompts.ts` | `96dcc5a` |
| S-05 | Medium | tar 압축 다운로드에서 `\\서버\공유` 를 가리키는 심볼릭 링크를 `stat()` 함 → Windows에서 NTLM 해시 유출 | `src/sftp/tarLocal.ts` finish | `4f50534` |
| S-06 | Medium | 공개 API `terminalOutput`으로 다른 확장이 SSH 터미널 출력 전체를 읽을 수 있었음 (VS Code는 일부러 막는 기능) | `src/extension.ts` | `2f73335` |
| S-07 | Low | 호스트 이름 `real.example,*` 이 known_hosts에 모든 호스트와 맞는 줄로 기록됨, 줄바꿈이 HTTP 프록시 CONNECT 요청에 들어감 | `src/config/quickConnect.ts`, `src/config/profile.ts`, `src/ssh/knownHosts.ts`, `src/ssh/proxy.ts` | `14ac5be` |
| S-08 | Low | ZModem 수신에서 사용자가 파일 하나를 저장한 뒤, 서버가 더 보내는 파일(`.npmrc`, `.envrc` 등)은 묻지 않고 같은 폴더에 저장됨 | `src/ui/zmodem.ts`, `src/terminal/zmodem.ts` | `c5200ff` |
| S-09 | Low | 터미널 세션 로그가 0755 폴더 / 0644 파일로 만들어져 같은 PC의 다른 사용자가 읽을 수 있음 (Linux/macOS) | `src/ui/terminalLogging.ts` | `70d67f6` |
| S-10 | Low | `dari-crontab:` URI의 `?user=` 값이 쓰기 경로에서는 검사·인용 없이 원격 명령에 들어감 | `src/ui/crontab.ts` target | `a648a9e` |
| S-11 | Low | 툴팁/호버의 Markdown에 호스트 이름, 스니펫 이름, 서버 crontab의 사용자 열이 그대로 들어감 → 원격 이미지 로드(추적) | `src/ui/hostTree.ts`, `src/ui/snippetView.ts`, `src/ui/crontab.ts` | `d91cdcb` |

### 수정 내용 (커밋별)

- **`2f73335` fix(core): keep terminal output hooks out of the public API** — `terminalOutput`, `trackedFolders`, `hostTreeGroups`는 `hostEditorMessage`처럼 `ExtensionMode.Test`에서만 API 객체에 넣습니다. `openTerminal`, `hostTreeItem`은 그대로 공개입니다. (SEC-15)
- **`9e99ec5` fix(terminal): never type server names with control characters** — `hasControlChars` / `typedCdLine`(`src/core/util.ts`)을 추가했습니다. 제어 문자(C0, DEL, C1)가 있는 시작 폴더는 입력하지 않고 홈 폴더에서 시작한다고 알립니다. OSC 7/1337 cwd 중 제어 문자가 있는 것은 무시합니다. Ctrl+Space 파일 후보에서도 뺍니다. 단위 테스트가 있습니다. (SEC-16)
- **`07e0125` fix(config): keep every exported ssh_config value on one line** — 블록의 모든 줄을 마지막에 한 번 더 `oneLine()`으로 거릅니다. 단위 테스트가 있습니다. (SEC-17)
- **`ed06ccc` fix(sftp): never download a remote name outside the target folder** — 목록에서 `/`·NUL이 든 이름(정상적인 POSIX 서버에는 없음)과, Windows에서는 `\`가 든 이름을 뺍니다(`src/sftp/safeNames.ts`). 동기화는 각 파일이 연결된 폴더 안에 있는지 다시 확인합니다. VS Code의 폴더 복사(`doCopyFolder`)가 자식 이름을 그대로 `joinPath`하는 것을 설치된 VS Code 코드에서 확인했습니다. 단위 테스트가 있습니다. (SEC-18)
  - 동작 변화: Windows에서는 이름에 `\`가 든 원격 파일이 탐색기에 보이지 않습니다(출력 채널에 경고). 리눅스에서도 매우 드문 이름입니다.
- **`4f50534` fix(sftp): skip tar symlinks to network shares on Windows** — `\\`·`//`로 시작하는 링크 대상은 만들지 않습니다("만들지 못한 링크"로 보고). 파일/폴더 링크 종류를 정하려고 하는 `stat()`도 다운로드 폴더 안의 대상에만 합니다. 단위 테스트가 있습니다. (SEC-19)
- **`96dcc5a` fix(ssh): warn when a server presents an unstored host key type** — OpenSSH처럼 저장된 키 종류를 먼저 요청합니다(호스트에 `serverHostKey` 설정이 없을 때). 그래도 다른 종류가 오면 저장된 종류를 밝히는 빨간 경고를 띄웁니다. 통합 테스트가 있습니다. (SEC-20)
- **`14ac5be` fix(ssh): refuse host names with spaces, line breaks or patterns** — `isPlainHostName`으로 공백, 제어 문자, `, * ? ! #`를 거부합니다. 적용 위치는 호스트 설정, 빠른 연결, known_hosts 쓰기, HTTP 프록시입니다. 단위 테스트가 있습니다. (SEC-21)
  - 동작 변화: 그런 host 값이 있는 호스트는 설정 오류로 표시됩니다.
- **`70d67f6` fix(terminal): create session logs readable by the user only** — 새 폴더는 0700, 새 로그는 0600으로 만듭니다. (SEC-22)
  - 이미 있는 폴더의 권한은 바꾸지 않습니다.
  - Windows는 폴더 ACL을 따릅니다.
  - 테스트가 없습니다: vscode 의존 코드이고, Windows에서는 의미가 없습니다.
- **`a648a9e` fix(ui): check and quote the crontab user on every path** — 모든 작업에서 사용자 이름을 검사하고 `shellQuote`합니다. (SEC-23)
- **`d91cdcb` fix(ui): escape names shown as Markdown in tooltips and hovers** — 공통 `escapeMarkdown`을 쓰고, 상태 표시줄 툴팁도 같은 함수를 씁니다. 단위 테스트가 있습니다. (SEC-24)
- **`c5200ff` fix(terminal): ask again for ZModem files beyond those agreed to** — 폴더 선택은 질문할 때 서버가 알린 파일 수만큼만 적용됩니다. 저장 대화상자로 고른 경우는 1개입니다. 그 이상은 다시 묻습니다. 명령 인자로 폴더를 준 경우는 제한이 없습니다. 단위 테스트가 있습니다. (SEC-25)

### 남은 항목 (권고)

제품 동작을 바꾸거나 설계 판단이 필요한 것들입니다. 코드는 바꾸지 않았습니다.

| ID | 심각도 | 내용 | 위치 | 권고 |
|---|---|---|---|---|
| O-01 | Medium | 명령 인자만으로 확인 창을 건너뛰는 자동화 경로가 많음 (아래 목록) | `src/ui/*` | **수정함** `c26065f` (SEC-26) — 아래 참고 |
| O-02 | Medium | **해결 (`a0d83f4`, SEC-27)** — 붙여넣은 텍스트가 이 PC에 있는 경로이면 "드롭"으로 보고 바로 업로드함 (현재 폴더를 알면 묻지 않음). 기본값을 `ask`로 바꾸고, 직접 설정한 `upload`도 항목 수·이름·대상 폴더를 보여 주는 확인을 한 번 거칩니다. 단위·E2E 테스트가 있습니다. | `src/terminal/dropUpload.ts:36`, `src/ui/terminalDrop.ts:62` | 기본값 `dari.terminal.dropUpload`를 `ask`로 바꾸거나, `upload` 모드에서도 항목 수와 대상 폴더를 한 번 확인 |
| O-03 | Low | **수정함** (`d9110f2`, SEC-35): 제안 문구가 중첩 ssh·컨테이너·로그일 수 있다고 알리고, 인증 프로필 공유 비밀번호면 그 프로필을 밝힘 — 가짜 `[sudo] password for …:` 출력으로 저장된 비밀번호 입력 제안을 띄울 수 있음 (클릭 필요) | `src/terminal/sudoPrompt.ts:19`, `src/ui/terminalSession.ts` | 알림에 "중첩 ssh/컨테이너일 수 있음" 표시, 인증 프로필 공유 비밀번호는 제안하지 않기 |
| O-04 | Low | **수정함 (`6f13845`, SEC-28)** — sudo로 파일 저장 시 `cat > "$P"`가 심볼릭 링크를 따라 root로 씀 | `src/sftp/sudoFs.ts` `sudoScripts.write` | 심볼릭 링크면 저장을 거부하고 오류에 링크와 대상을 알림 (sudoedit 기본 동작). GNU dd는 `oflag=nofollow`로 검사 뒤 바뀐 링크도 거부, BusyBox는 쓰기 바로 전에 검사. 임시 파일은 서버 난수 이름에 `set -C`로 새로 만들 때만 쓰고, 기존 파일 사본은 sticky `/tmp`에 둠. 단위 테스트(실제 sh)·E2E·Docker(Debian·Alpine) |
| O-05 | Low | **수정함** (`a92bd65`, SEC-37): 내려받은 폴더 밖(절대 경로, `../..`, 네트워크 공유)을 가리키는 링크는 만들지 않고 경고로 알림. 하드 링크 원본 경로의 심볼릭 링크 폴더도 거부 — tar 추출이 절대 경로·폴더 밖을 가리키는 심볼릭 링크를 그대로 만들고, 하드 링크 원본 경로의 상위 링크는 검사하지 않음 | `src/sftp/tarLocal.ts:522`, `:390` | 폴더 밖 대상 링크는 만들지 않고 보고 (실제 서버 아카이브에 절대 링크가 흔해 동작 변화가 큼) |
| O-06 | Low | **수정함** (`da752d6`, SEC-31): ProxyCommand와 여러 호스트 실행 명령은 비밀처럼 보이는 값을 `***`로 가려서 기록하고, 자리표시자 값은 기록하지 않음 — 비밀이 로그와 "진단 정보 복사"에 들어갈 수 있음: 펼친 ProxyCommand, 여러 호스트 실행의 채운 명령 | `src/ssh/connection.ts:437`, `src/ui/multiRun.ts:102` | 템플릿만 기록하거나 값 마스킹, 진단 안내문에 "명령이 포함될 수 있음" 추가 |
| O-07 | Low | **수정함** (`bd45e13`, SEC-33): 프로필 목록에 "로그인 스크립트 있음" 표시, 가져오기 전에 포함할지 모달로 물음 — Tabby 가져오기가 로그인 스크립트(`send`에 비밀번호가 흔함)를 settings.json에 평문으로 넣음 (Settings Sync로 올라감) | `src/config/tabbyImport.ts:183` | 가져오기 전에 경고, 또는 비밀번호처럼 보이는 send는 제외 |
| O-08 | Low | **수정함** (`57452ae`, SEC-34): 지우기 전에 알림으로 묻고, 공유 비밀번호면 그렇다고 밝힘. 답이 없으면 유지 — 인증 실패 한 번에 저장된 비밀번호를 지움. 인증 프로필 비밀번호면 그 프로필을 쓰는 모든 호스트에 영향 | `src/ssh/connection.ts:518` | 지우기 전에 묻거나, 비밀번호 단계 자체가 거부된 경우에만 삭제 |
| O-09 | Low | **수정함** (`59528e9`, SEC-38): 삭제·평문 이전은 연결이 쓰는 키(해석한 사용자 이름)를 쓰고, 호스트 편집기에서 주소가 바뀌면 비밀번호가 따라가거나(새 대상에 없을 때) 지워짐. 다른 호스트가 쓰는 것과 인증 프로필 비밀번호는 건드리지 않음 — 호스트 삭제/수정 후 키체인에 비밀번호가 남음 (환경 변수 사용자, user@host:port 변경) | `src/config/profileStore.ts` 삭제부, `src/ui/hostEditor.ts` 저장부 | 해석된 사용자 이름으로 지우고, 주소 변경 시 옛 키 정리 여부를 묻기 |
| O-10 | Low | ~~FTPS 인증서가 바뀌면 모달 한 번에 "새 인증서 신뢰" 가능~~ **수정함** (`c3199a6`, SEC-29): 바뀐 인증서는 연결을 거부하고 신뢰 버튼이 없음. **신뢰한 FTPS 인증서 교체…** 명령이 로그인 없이 인증서를 다시 받아 옛 지문·새 지문을 보여 주고 한 번 더 확인한 뒤 교체. `dari.ftp.trustedCertificates` 설정의 지문은 설정에서만 바꿈 | `src/ftp/ftpConnections.ts`, `src/ftp/ftpTrust.ts`, `src/ui/ftpCertificates.ts` | SSH처럼 연결 거부 후 관리 화면에서만 교체 |
| O-11 | Low | **수정함** (`ce844c6`, SEC-32): 로그 가리기 규칙과 `docker login -p`, `htpasswd -b`, `| sudo -S`, `-U user%pass`를 추가 — 명령 기록의 비밀 필터가 `export AWS_SECRET_ACCESS_KEY=…`, `docker login -p`, `Authorization: Bearer` 등을 놓침 (globalState, 동기화 안 됨) | `src/terminal/suggest.ts:25` | 패턴 보강 (`_KEY=`, `-p `, `Bearer `, `htpasswd -b`) |
| O-12 | Low | **수정함** (`8dca384`, SEC-36): 템플릿을 먼저 인자로 나눈 뒤 각 인자 안에서 `%h %p %r`을 바꿈. 확인 창에는 실제 실행할 argv를 보여 줌 — ProxyCommand의 `%r`(사용자)가 인자 분리 전에 치환됨. `%h`는 S-07로 공백이 막힘 | `src/ssh/transport.ts:58`, `src/ssh/connection.ts:432` | 먼저 분리하고 각 인자 안에서 치환 (현재도 실행 전 모달 확인 SEC-08 있음) |

**O-01 상세 (명령 인자 경로).** 호스트는 저장된 것만 고를 수 있습니다(`resolveHost`는 저장소 조회, `profileFromArg`는 `HostNode` 인스턴스만 받음). 하지만 아래 명령은 인자만 주면 확인 없이 동작합니다.

- `dari.authorizedKeys {action:'add', key}`: 저장된 로그인으로 공격자 키를 추가합니다(`authorizedKeys.ts:610`). `remove`/`force`도 같습니다.
- `dari.useSudo {interactive:false}`: 저장된 비밀번호로 sudo 파일 모드를 켭니다. `{password}`로 비밀번호를 맞혀 보는 용도로도 쓸 수 있습니다(`sudoFiles.ts:108`).
- `dari.setupKeyAuth {keyPath}`: 임의의 키를 설치하고 호스트 설정을 바꿉니다(`keySetup.ts:93`).
- `dari.manageHostKeys {action:'replace'|'forget'}`: 지금 보이는 키로 조용히 교체합니다(`hostKeys.ts`).
- `dari.importInventory {text, duplicates:'update'}`: 미리보기 없이 기존 호스트의 ProxyCommand·점프 호스트·에이전트 전달을 덮어씁니다(`importInventory.ts:135`).
- `dari.keyManager {action:'delete', path, trash:false}`: 키가 아닌 파일도 영구 삭제합니다(`keyManager.ts:280`). `exportPublicKey {to}`는 임의 파일을 덮어씁니다.
- 터미널에 입력하거나 실행하는 명령: `dari.terminalPasteSlowly {text}`, `dari.terminalSendFile {path}`, `dari.runSnippet {broadcast:true}`, `dari.terminalBroadcast {confirm:false}`.
- 서버를 바꾸는 명령: `dari.services`/`timers`/`dockerContainers`/`dockerCompose`/`processes`/`webServer`의 `confirm:false` 또는 `interactive:false`.
- 파일 전송: `dari.downloadArchive`/`uploadArchive {merge:true}`, `dari.zmodemSend {files}` / `zmodemReceive {folder, onExists:'replace'}`.
- 설정 변경: `dari.authProfiles {action:'update', agentForward:true}`, `setPassword`.
- 터널: `dari.serverPorts {host, port}`는 서버의 로컬 전용 포트로 가는 터널을 열고, 로컬 포트를 돌려줍니다.

영향 판단: VS Code 확장은 샌드박스가 없습니다. 악성 확장은 이미 `dari.hosts` 설정과 `~/.ssh/known_hosts`를 직접 고칠 수 있고, 그러면 저장된 비밀번호를 가로채는 연결도 만들 수 있습니다. 그래서 위 경로가 새 권한을 주는 것은 아니고, **심층 방어** 문제입니다. 명령 링크(`command:` URI)는 신뢰되지 않은 Markdown에서 막혀 있고, 이 확장은 URI 핸들러를 등록하지 않습니다.

권고: E2E가 쓰는 "확인 생략" 옵션(`confirm:false`, `interactive:false`, `force`, `merge`, `text`/`file` 가져오기, `keyPath`, `action:'replace'`)은 `CommandContext`에 `testMode` 플래그를 두고 `ExtensionMode.Test`에서만 존중하는 방식이 좋습니다(SEC-14와 같은 방식). 호스트 미리 선택 같은 무해한 인자는 그대로 둡니다. 키바인딩 인자로 쓰는 `terminalBroadcast {confirm:false}`(코드 주석에 언급)는 유지 여부를 정해야 합니다.

**수정 (`c26065f` fix(ui): honour confirmation-skipping arguments only in test mode, SEC-26).** `CommandContext.testMode`를 두고 `src/extension.ts`에서 `ExtensionMode.Test`일 때만 켭니다. 판단은 `src/core/unattended.ts`(`mustConfirm`, `runsUnattended`, `harmlessArgs`, `testOnly`)에 모았고 단위 테스트(`unattended.test.ts`)가 있습니다. 테스트 모드에서는 동작이 그대로라 E2E는 바꾸지 않았습니다.

- 테스트 모드 밖에서는 위 목록의 인자가 명령 팔레트와 같은 확인·선택·미리보기로 돌아갑니다. `authorizedKeys` add/remove는 확인 창(`force` 무시), `manageHostKeys` forget/replace는 "호스트 키 잊기"/"다시 확인" 창, `importInventory {text|file}`는 미리보기와 질문, `manageKeys`는 `list`·`copyPublicKey` 밖이면 그 키의 동작 메뉴(또는 생성·가져오기 단계), `manageAuthProfiles`는 프로필 메뉴, `setupKeyAuth`는 키 선택, `useSudo`는 `password`·`interactive`를 무시합니다.
- 서버를 바꾸는 `services`/`timers`/`dockerContainers`/`dockerCompose`/`webServer` 동작은 그 항목의 동작 메뉴를 엽니다(읽기 전용 동작은 그대로). `processes {pid}`와 호스트를 인자로 준 `forgetPassword`는 확인 창을 띄웁니다. `serverPorts {port}`는 포트 목록을 엽니다.
- 터미널 입력: `terminalPasteSlowly {text}`·`terminalSendFile {path}`는 입력할 내용의 앞부분을 보여 주고 확인합니다. `runSnippet {broadcast:true}`는 어디서 실행할지 묻습니다(`false`는 그대로).
- 파일: `downloadArchive`/`uploadArchive`는 `host`만 따르고 대상·`exclude`·`merge`는 창으로 묻습니다. `zmodemSend {files}`·`zmodemReceive {folder, onExists}`도 창으로 묻습니다(`terminal`, `paths`는 그대로). `exportSshConfig {destination:'file'}`은 대상 선택을 보여 줍니다. `renameGroup {to}`·`newGroup {name}`은 이름 칸에 채워 주기만 하고, `deleteGroup {confirm:false}`는 확인합니다.
- `terminalBroadcast {confirm:false}`: VS Code는 사용자가 만든 키 바인딩과 다른 확장의 `executeCommand`를 구분할 방법을 주지 않으므로 테스트 모드에서만 따릅니다. 확인 없이 시작하는 길은 "여러 터미널 동시 입력 켜기/끄기"(Ctrl+Alt+Shift+B)가 이미 있습니다. CHANGELOG와 README에 적었습니다.
- 키 관리자의 "키로 로그인하도록 설정"·"authorized_keys에 추가"는 명령을 거치지 않고 함수를 바로 부릅니다(사용자가 키와 호스트를 고른 뒤라 그대로 동작).

### Info (참고)

| ID | 내용 | 위치 |
|---|---|---|
| I-01 | **수정함** (`7dd8098`, SEC-40): 저장할 곳을 정하지 않은 파일의 데이터는 합쳐서 1 GiB까지만 받고, 넘으면 전송을 취소하고 알림 — ZModem 수신 데이터는 저장 위치를 정하기 전에 임시 폴더에 크기 제한 없이 쌓임 (디스크 채우기 가능) | `src/ui/zmodem.ts:220` |
| I-02 | 방화벽 규칙 삭제 명령을 서버 출력(존/체인 이름 등)으로 인용 없이 만듦. 터미널에 입력만 하고 실행은 사용자가 함 | `src/ssh/firewall.ts`, `src/ui/firewall.ts` |
| I-03 | 호스트 편집기 비밀번호 보기(`revealPassword`)는 웹뷰 쪽 클릭 확인에만 의존. CSP(nonce 스크립트만, `default-src 'none'`)와 innerHTML 미사용으로 실제 도달 경로는 없음 | `src/ui/hostEditor.ts:338` |
| I-04 | **수정함** (`2e24762`, SEC-42): 연결할 때마다 터미널에도 경고 한 줄 — `dari.verifyHostKeys=false`이면 출력 채널 경고만 있고 터미널에는 표시 없음 (application 범위라 작업 영역은 못 바꿈) | `src/ssh/connection.ts:620` |
| I-05 | **수정함** (`a91f635`, SEC-41): 미리보기에 에이전트 전달과 ProxyCommand 값을 표시하고, 기존 호스트 갱신 질문에 에이전트 전달도 바뀐다고 밝힘 — 인벤토리 가져오기는 `agentForward`를 켤 수 있는데 미리보기에 표시되지 않음 | `src/ui/importInventory.ts` |
| I-06 | **수정함** (`3fe36f3`, SEC-39): 0 이상 정수만 받고, 그 밖의 값이면 오류로 멈춤 — PAX `size`를 검증하지 않음 (음수/NaN → 파싱 혼란, 멈춤). 영향은 DoS뿐 | `src/sftp/tarFormat.ts:347` |
| I-07 | **수정함** (`dd82e9b`, SEC-43): 서버 이름이 들어가는 라벨(원격 파일·경로·프로세스·키 주석·로그·인증서 등)은 `$(`를 아이콘으로 해석하지 않게 바꿈 — 서버 파일 이름의 `$(아이콘)` 텍스트가 QuickPick 라벨에서 아이콘으로 렌더링됨 (위장만 가능) | `src/ui/hostDiff.ts` 등 |
| I-08 | 입력 브로드캐스트는 비밀번호 프롬프트에 입력한 것도 모든 대상 터미널로 보냄 (설계상) | `src/ui/broadcast.ts` |
| I-09 | `openTerminal`, `hostTreeItem` API와 `dari.terminalSuggest {history}`(비밀처럼 보이는 줄은 제외된 기록 반환)는 다른 확장에 공개 | `src/extension.ts`, `src/ui/terminalSuggest.ts:365` |
| I-10 | **수정함** (`9899634`, SEC-30): 번들된 9개 패키지의 버전·라이선스·전문을 스크립트(`scripts/third-party-notices.mjs`)로 생성하고, 파일이 맞지 않으면 테스트가 실패 — `THIRD_PARTY_NOTICES.md` 첫 표에 `tweetnacl`(Unlicense)·`safer-buffer`(MIT)가 없고, 아래 문단에 `js-yaml`이 없음. `argparse`(Python-2.0)는 번들에 들어가지 않음을 확인 | `THIRD_PARTY_NOTICES.md` |
| I-11 | 단위/통합 테스트 한 번 실행에서 실패 1건이 보였으나 이후 4회 반복에서는 재현되지 않음 (타이밍 의존 테스트로 보임, 기준 실행에서도 789/791) | – |

## 확인하고 문제없다고 본 것

- **작업 영역 설정:** 보안에 영향이 있는 `dari.*` 설정은 모두 `"scope": "application"`이어서 저장소의 `.vscode/settings.json`으로 바꿀 수 없습니다.
  - 해당 설정: hosts, hostGroups, authProfiles, hostDefaults, verifyHostKeys, sshConfigPath, agentPath, x11Display, ftp.trustedCertificates, terminal.triggers, highlight.rules, snippets, sync, sudoPassword, dropUpload, zmodem, logDirectory.
  - window 범위는 `sftp.watchInterval`, `sftp.largeFileWarningMB`, `statusBar.*`, `hostList.showStatus`뿐이고 무해합니다.
  - 코드는 `workspaceValue`를 읽지 않습니다. `verifyHostKeys`·`agentPath`·`x11Display`는 `globalValue`만 읽습니다.
  - 옛 `sshTool.*` 설정 이전도 `globalValue`만 씁니다.
  - `untrustedWorkspaces: supported`, `virtualWorkspaces: true`는 이 조건에서 안전합니다.
- **URI 핸들러 / 명령 링크:** `registerUriHandler` 없음. `enableCommandUris` 없음. 신뢰된 MarkdownString 없음(`isTrusted` 쓰는 곳은 `false`로 설정).
- **웹뷰:** 호스트 편집기, 서버 상태, 스니펫 편집기를 확인했습니다.
  - CSP는 `default-src 'none'; style-src <cspSource>; script-src 'nonce-…'`입니다.
  - nonce는 `crypto.randomBytes(16)`, `localResourceRoots`는 `media`뿐입니다.
  - `media/*.js`에 `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`이 없고, 모든 값을 텍스트 노드, `.value`, 고정 속성 키로 넣습니다.
  - 확장 쪽 메시지 처리는 고정된 타입으로 분기합니다. `hostEditorMessage` 외에 다른 테스트 훅은 없습니다.
- **비밀 저장:** 비밀번호와 암호는 `context.secrets`(OS 키체인)에만 있습니다.
  - settings의 평문 `password`는 로그인에 쓰지 않고, 키체인으로 옮기자고 제안합니다.
  - 암호(passphrase)는 키 파일 해시로 키를 만듭니다.
  - ssh_config 내보내기와 인벤토리/Tabby 가져오기는 비밀번호를 다루지 않습니다.
  - 개인 키 버퍼는 인증 후 0으로 지웁니다.
  - 키보드 대화형 응답은 에코가 꺼져 있으면 가리고, 기록하지 않습니다.
- **진단 정보 복사:** 설정은 허용 목록으로 걸러서 넣습니다. `agentPath`·`x11Display`는 "(set)"으로만 표시하고, `hostDefaults`는 키 이름만 넣습니다. 호스트 목록은 익명화합니다.
- **sudo 파일 모드:**
  - 비밀번호는 표준 입력으로만 전달합니다(`sudo -k -S -p ''`). 명령 줄이나 환경 변수에는 들어가지 않습니다.
  - 헤더 줄 검사로 비밀번호가 파일 내용에 섞이지 않게 합니다.
  - 줄바꿈이 있는 비밀번호는 거부합니다.
  - 비밀번호는 메모리에만 있고, 명시적으로 연결을 끊을 때까지 유지됩니다.
- **명령 기록 / 세션 로그:**
  - 셸이 에코한 줄만 기록하므로, 프롬프트에서 입력한 비밀번호는 기록되지 않습니다. 공백으로 시작하는 줄도 제외합니다.
  - sudo 비밀번호 자동 입력은 기록을 거치지 않습니다.
  - 세션 로그는 출력만 담습니다.
  - `setKeysForSync`가 없으므로 기록은 동기화되지 않습니다.
- **호스트 키:**
  - 바뀐 키나 폐기된 키는 UI가 무엇을 돌려주든 거부합니다(CONN-13).
  - 키 교체는 관리 화면에서 재확인과 두 번째 모달 확인을 거칩니다.
  - 해시 항목, `!` 부정, `@revoked`, `[host]:port`를 처리합니다.
  - 점프 호스트는 각각 검증합니다.
  - known_hosts 재작성은 임시 파일과 rename(0600)으로 하고 `.old` 백업을 남깁니다.
- **ProxyCommand:** 셸 없이 `spawn`합니다. 셸 연산자는 거부합니다. 펼친 명령마다 모달 확인을 받습니다(SEC-08).
- **FTP/FTPS:** 로그인 전에 인증서를 검사합니다(호스트 이름/IP 확인 포함). 지문 고정을 지원합니다. 평문 FTP에는 모달 경고를 띄웁니다. TLS가 실패해도 평문으로 넘어가지 않습니다.
- **에이전트 / X11 전달:** 기본으로 꺼져 있고 호스트별로 켭니다.
  - 요청하지 않은 에이전트 채널은 ssh2가 거부합니다.
  - X11은 가짜 쿠키를 진짜로 바꿔 끼우고, 설정하지 않은 X11 채널은 거부합니다.
- **포트 포워딩:** SOCKS, 감지된 포트, Listening Ports를 포함해 기본 바인드는 127.0.0.1입니다.
  - 원격 포워드도 서버 쪽 127.0.0.1에 바인드합니다.
  - 0.0.0.0은 경고와 함께 사용자가 명시적으로 골라야 합니다. 명령 인자로는 0.0.0.0 포워드를 만들 수 없습니다(`addForward`는 항상 물음).
  - 요청하지 않은 원격 연결은 거부합니다.
- **SOCKS/HTTP 프록시:** 자격 증명을 지원하지 않습니다. 이름은 프록시에서 해석합니다(SOCKS5 도메인 타입). 응답 길이와 헤더 크기 제한을 둡니다.
- **원격 명령 조립:** `shellQuote`는 올바릅니다(`'\''` 이스케이프). 경로는 `--` 뒤에 오거나 절대 경로입니다. 아래 값들도 검증하거나 인용합니다.
  - 정규식으로 검증: docker id(`^[0-9a-f]{12,64}$`), systemd 유닛, PID(정수, ≥2)와 시그널, 패키지 이름, 웹 서버 사이트 이름.
  - 인용: userAccounts, compose, remoteSearch, keySetup, authorizedKeys, tlsCertificates, network.
  - 그 밖에: recentErrors는 값을 숫자로 바꾸고, diskUsage 삭제는 `canDelete`로 막고, hostDiff는 무작위 here-doc 구분자를 씁니다.
- **tar 추출 경로:** 절대 경로, 드라이브 문자, `\`, `..`, NUL, (Windows의) `:`를 거부합니다.
  - 최상위 폴더 이름을 강제합니다.
  - 상위 폴더가 심볼릭 링크나 정션이면 거부합니다.
  - 파일은 O_EXCL로 만들고, 링크는 마지막에 만듭니다.
  - PAX/GNU 긴 이름도 같은 검사를 거치고, 확장 헤더는 1 MiB로 제한합니다.
- **ZModem 파일 이름:** `safeFileName`은 마지막 경로 부분만 남기고, 제어 문자와 `<>:"|?*`, 끝의 점·공백을 없애고, 장치 이름 앞에 접두사를 붙입니다.
  - 받은 파일은 `mkdtemp` 임시 파일에 쓴 다음 rename합니다.
  - ZCOMMAND는 무시합니다. 파일 보내기는 항상 사용자가 직접 고릅니다.
- **트리거:** 같은 규칙은 쿨다운이 있고, 터미널당 10초에 5번까지만 보냅니다(넘으면 끕니다). 대체 화면에서는 매칭하지 않습니다. 보내는 텍스트는 설정에서만 오므로 저장된 비밀번호를 보낼 수 없습니다.
- **로컬 파일:**
  - 생성한 키 파일은 `wx`·0600(`.pub`는 0644), 폴더는 0700입니다. Windows ACL은 `~/.ssh`를 상속합니다.
  - 암호 변경은 무작위 임시 파일과 rename으로 합니다.
  - `~/.ssh/config` 관리 블록은 표식 검사를 하고 백업을 남깁니다.
- **의존성:** `npm audit --omit=dev` 결과 취약점 0건입니다.
  - 런타임 의존성: ssh2 1.17.0, basic-ftp 6.2.6, ssh-config 5.3.0, shell-quote 1.12.0, js-yaml 4.3.2(안전한 `load`), bcrypt-pbkdf 1.0.2.
  - 네이티브 모듈(`cpu-features`, `sshcrypto.node`)은 번들에 넣지 않고 순수 JS로 대체합니다.
- **VSIX 내용:** `vsce package`로 다시 패키징해 19개 파일을 확인했습니다.
  - 포함된 것: `dist/extension.js`, `media/*`, `syntaxes/*`, `l10n` 번들, README 2개, CHANGELOG, LICENSE, THIRD_PARTY_NOTICES, package.json과 nls 파일.
  - 소스 맵, 테스트 키, `.env`, 테스트 코드는 없습니다(`.vscodeignore`가 허용 목록 방식).
  - 번들 안의 `BEGIN OPENSSH PRIVATE KEY`는 ssh2와 키 관리자의 파싱용 정규식뿐입니다.
  - `DARI_TEST_*` 환경 변수는 로컬 환경 변수로만 동작합니다.

## 검증

- `npm test`: 803개 중 801개 통과, 실패 0 (나머지 2개는 건너뜀). 새 테스트: `safeNames.test.ts`, `ssh.test.ts`(SEC-16/24), `features.test.ts`(OSC), `sshConfigExport.test.ts`(SEC-17), `tarTransfer.test.ts`(SEC-19), `config.test.ts`(SEC-21), `zmodem.test.ts`(SEC-25), `integration/connection.test.ts`(SEC-20)
- `npm run lint`, `npm run typecheck`: 통과
- `npm run test:e2e`: 통과 (로컬 VS Code, 가짜 SSH 서버)

## 다음에 결정할 것

1. ~~**O-01** — 확인을 건너뛰는 명령 인자를 테스트 모드에서만 받을지 정하기 (권장: 예, 중앙 플래그 하나로).~~ 수정함: `c26065f` (SEC-26).
2. ~~**O-02** — 붙여넣기 업로드 기본값 정하기 (권장: `ask`로 바꾸거나 항상 한 번 확인).~~ 해결: 기본값 `ask`, `upload`도 한 번 확인 (`a0d83f4`).
3. ~~**O-04, O-10** — 관리자 권한과 신뢰에 관한 두 항목 정하기 (권장: 둘 다 막는 쪽).~~ 둘 다 막음.
   - O-04: sudo 저장 대상이 심볼릭 링크이면 거부 (`6f13845`, SEC-28).
   - O-10: 바뀐 FTPS 인증서는 연결 거부, 교체는 별도 명령에서 두 번 확인 (`c3199a6`, SEC-29).
4. ~~**O-06, O-07, O-11** — 비밀이 로그, settings.json, 명령 기록으로 새는 경로 보강하기 (작은 변경).~~ 수정함 (`da752d6`, `bd45e13`, `ce844c6`). O-03·O-08·I-10도 함께 수정.
