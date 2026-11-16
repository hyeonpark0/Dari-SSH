# Tabby 설정 → VS Code 형식 변환 정리

전제: ssh2 + Pseudoterminal(터미널) + FileSystemProvider(SFTP), 서버 설치 없음.
설정 키 접두어는 `dari.` 입니다 (0.3.0까지는 임시 접두어 `sshTool.`, 0.4.0에서 자동 이전).

---

## 0. 한눈에 보기 — 어디에 저장하나

| 데이터 | Tabby 저장 위치 | VS Code 저장 위치 |
|---|---|---|
| 호스트 프로필 목록 | `config.yaml`의 `profiles: []` | **`settings.json`의 `dari.hosts`** (scope: `application`) |
| 프로필 그룹 | `config.yaml`의 `groups: []` | 프로필의 `group` 문자열 (`"운영/웹서버"`처럼 `/`로 중첩) |
| `~/.ssh/config` 호스트 | 실행 시 임포트 (읽기 전용) | 동일하게 읽기 전용 임포트 |
| 비밀번호 / 키 암호 | keytar(OS 키체인) 또는 Vault(AES 암호화) | **`context.secrets`** (SecretStorage = OS 키체인) |
| 알려진 호스트키 | `config.yaml`의 `ssh.knownHosts` | **`~/.ssh/known_hosts`** (OpenSSH 호환) — 쓰기 불가 시 `globalState` |
| 최근 접속 목록 | 브라우저 `localStorage` | `context.globalState` |
| 전역 SSH 옵션 | `config.yaml`의 `ssh:` | `contributes.configuration` (`dari.*`) |
| 단축키 | `config.yaml`의 `hotkeys:` | `contributes.keybindings` |
| 터미널 모양 (폰트·색·커서 등) | `config.yaml`의 `terminal:` | **VS Code의 `terminal.integrated.*`를 그대로 사용 (이식 안 함)** |

### ⚠️ 보안상 중요: 호스트 설정은 반드시 `scope: "application"`
`proxyCommand`는 로컬에서 임의의 명령을 실행합니다. 호스트 설정을 워크스페이스 설정(`.vscode/settings.json`)에서도 읽게 두면,
악성 저장소를 여는 순간 명령이 실행될 수 있습니다. `dari.hosts`, `dari.agentPath` 등은
`"scope": "application"`(사용자 설정에서만 읽음)으로 선언해야 합니다.

---

## 1. 앱/코어 설정 (`tabby-core/src/configDefaults.yaml`)

| Tabby 키 | 내용 | VS Code 처리 |
|---|---|---|
| `appearance.*` (dock, frame, opacity, vibrancy, tabsLocation, theme, css…) | 창·탭 모양 | ❌ 삭제 — VS Code가 담당 |
| `accessibility.animations` | 애니메이션 | ❌ 삭제 |
| `terminal.showRecentProfiles` (3) | 최근 프로필 개수 | ✅ `dari.recentHostsCount` |
| `terminal.showBuiltinProfiles` | 기본 프로필 표시 | ✅ `dari.importSshConfig` (`~/.ssh/config` 호스트 표시 여부)로 대체 |
| `terminal.identification` | 터미널 식별 문자열 | ❌ 삭제 |
| `profiles`, `groups`, `profileDefaults.ssh` | 프로필, 그룹, 기본값 | ✅ `dari.hosts`, `dari.hostDefaults` |
| `defaultQuickConnectProvider` | 빠른 연결 기본 종류 | ❌ 삭제 (SSH만 지원) |
| `recoverTabs` | 재시작 시 탭 복구 | ⚠️ VS Code는 확장 터미널(Pseudoterminal)을 창 다시 로드 후 복원하지 않음 → `workspaceState`에 열린 호스트 기록 후 "다시 연결" 제안으로 대체 |
| `vault`, `encrypted` | 마스터 암호 Vault | ❌ 삭제 — SecretStorage가 OS 키체인 사용 |
| `language` | UI 언어 | ✅ `vscode.l10n` + `package.nls.ko.json` (VS Code 언어를 따름) |
| `enableAnalytics`, `enableAutomaticUpdates`, `enableWelcomeTab`, `electronFlags`, `hacks.*`, `hideTray`, `pluginBlacklist` 등 | 앱 동작 | ❌ 삭제 (업데이트는 Marketplace가 처리) |

## 2. 터미널 설정 (`tabby-terminal/src/config.ts`)

**전부 이식하지 않습니다.** VS Code 터미널이 xterm.js 자체라서 같은 기능을 `terminal.integrated.*`로 이미 제공합니다.

| Tabby `terminal.*` | 대응하는 VS Code 기본 설정 |
|---|---|
| `font`, `fontSize`, `fontWeight`, `fontWeightBold`, `ligatures`, `linePadding` | `terminal.integrated.fontFamily`, `fontSize`, `fontWeight`, `fontWeightBold`, `fontLigatures.enabled`, `lineHeight` |
| `cursor`, `cursorBlink` | `terminal.integrated.cursorStyle`, `cursorBlinking` |
| `scrollbackLines` | `terminal.integrated.scrollback` |
| `copyOnSelect`, `rightClick`, `pasteOnMiddleClick` | `terminal.integrated.copyOnSelection`, `rightClickBehavior`, `middleClickBehavior` |
| `bell` | `terminal.integrated.enableBell` / `accessibility.signals.terminalBell` |
| `altIsMeta` | `terminal.integrated.macOptionIsMeta` |
| `wordSeparator` | `terminal.integrated.wordSeparators` |
| `warnOnMultilinePaste` | `terminal.integrated.enableMultiLinePasteWarning` |
| `minimumContrastRatio`, `drawBoldTextInBrightColors` | 동일 이름의 `terminal.integrated.*` |
| `colorScheme`, `lightColorScheme`, `customColorSchemes` | `workbench.colorCustomizations`의 `terminal.ansi*` (전역에만 적용) |
| `frontend: xterm-webgl`, `sixel` | `terminal.integrated.gpuAcceleration`, `enableImages` |
| `searchOptions` | VS Code 터미널 찾기 (Ctrl+F) |
| `detectProgress`, `paletteGenerate`, `trimWhitespaceOnPaste` 등 | 없음 → 삭제 |

## 3. SSH 전역 설정 (`tabby-ssh/src/config.ts`, 설정 탭 `sshSettingsTab.component.pug`)

| Tabby `ssh.*` | 기본값 | VS Code 설정 | 비고 |
|---|---|---|---|
| `verifyHostKeys` | `true` | `dari.verifyHostKeys` (boolean) | |
| `warnOnClose` | `false` | `dari.warnOnClose` | ⚠️ VS Code API로는 터미널 닫기를 **취소할 수 없음**. 닫힘 감지 후 알림만 가능. 기능 축소 또는 삭제 권장 |
| `agentType` | `auto` | `dari.agent.type`: `auto` / `pageant` / `pipe` / `unixSocket` | ssh2: `agent: 'pageant'` 또는 경로 |
| `agentPath` | `null` | `dari.agent.path` | Windows 기본 `\\.\pipe\openssh-ssh-agent`, 그 외 `$SSH_AUTH_SOCK` |
| `x11Display` | `null` | `dari.x11Display` | 후순위 기능 |
| `knownHosts` | `[]` | (설정 아님) `~/.ssh/known_hosts` | Tabby는 SHA256 digest만 저장. OpenSSH 파일 형식을 쓰면 터미널의 `ssh` 명령과 호환됨 |
| `winSCPPath` | `null` | ❌ 삭제 | SFTP가 VS Code 탐색기로 대체됨 |

## 4. 호스트 프로필 필드 (`SSHProfile` = `Profile` + `SSHProfileOptions`)

### 4.1 공통 필드 (`tabby-core/src/api/profileProvider.ts`)

| Tabby | VS Code (`dari.hosts[]` 항목) | 사용처 |
|---|---|---|
| `id` | `id` (자동 생성 UUID) | 점프호스트 참조, 비밀번호 키 |
| `name` | `name` | 트리 항목 이름, 터미널 탭 제목 |
| `group` | `group` (`"운영/웹"` 중첩 표기) | TreeView 폴더 |
| `icon` (FontAwesome) | `icon` (codicon 이름, 예: `server`, `vm`) | `TreeItem.iconPath`, `TerminalOptions.iconPath` = `new ThemeIcon(icon)` |
| `color` (hex) | `color` (`terminal.ansiRed` 같은 ThemeColor id) | `TerminalOptions.color`, 트리 아이콘 색 |
| `weight` | `order` | 트리 정렬 |
| `disableDynamicTitle` | `dynamicTitle` (boolean) | `Pseudoterminal.onDidChangeName`으로 OSC 제목 반영 여부 |
| `behaviorOnSessionEnd` (`auto/keep/close/reconnect`) | `onSessionEnd` | 연결 끊김 시 pty 닫기 / 메시지 남기고 유지 / 자동 재연결 |
| `clearServiceMessagesOnConnect` | 삭제 | |
| `terminalColorScheme` (프로필별 색 테마) | ❌ **불가** | VS Code는 터미널별 색 테마를 지원하지 않음 → 탭 `color`/`icon`으로 구분 |
| `isBuiltin`, `isTemplate` | 내부 플래그 | `~/.ssh/config` 임포트 항목 구분용 |

### 4.2 SSH 옵션 (`tabby-ssh/src/api/interfaces.ts`, 기본값 `profiles.ts`)

ssh2 열 = ssh2 `Client.connect()` 옵션. Tabby는 원래 ssh2를 썼었기 때문에 **옵션 이름이 상당 부분 그대로 일치**합니다.

| Tabby 필드 | 기본값 | VS Code 필드 | ssh2 구현 |
|---|---|---|---|
| `host` | `''` | `host` | `host` |
| `port` | `22` | `port` | `port` |
| `user` | `root` | `user` (비우면 매번 질문) | `username` — 비었으면 `showInputBox` |
| `auth` | `null`(자동) | `auth`: `auto/password/publicKey/agent/keyboardInteractive` | `authHandler` 콜백으로 Tabby 인증 순서 재현 |
| `password` | `null` | ❌ **설정에 저장 금지** → SecretStorage | `password` |
| `privateKeys` | `[]` | `privateKeys` (경로 배열, `%h` `%r` `~` 치환) | `privateKey` + `passphrase` (여러 개면 `authHandler`로 순차 시도) |
| `keepaliveInterval` | `5000` ms | `keepaliveInterval` | `keepaliveInterval` (동일) |
| `keepaliveCountMax` | `10` | `keepaliveCountMax` | `keepaliveCountMax` (동일) |
| `readyTimeout` | `null` | `readyTimeout` | `readyTimeout` (동일, 기본 20000) |
| `x11` | `false` | `x11` | `shell({ x11: true })` + `'x11'` 이벤트 |
| `agentForward` | `false` | `agentForward` | `agentForward: true` |
| `skipBanner` | `false` | `skipBanner` | `'banner'` 이벤트 무시 |
| `jumpHost` | `null` (프로필 id) | `jumpHost` (호스트 `id` 또는 `name`) | 점프 연결의 `forwardOut()` 스트림을 `sock`으로 전달 |
| `proxyCommand` | `null` | `proxyCommand` | `child_process.spawn` 후 stdin/stdout 결합 스트림을 `sock`으로 |
| `socksProxyHost/Port` | `null` | `proxy: { type: "socks5", host, port }` | `socks` 패키지로 소켓 생성 → `sock` |
| `httpProxyHost/Port` | `null` | `proxy: { type: "http", host, port }` | `net` + `CONNECT` 요청 → `sock` |
| `algorithms.{kex,serverHostKey,cipher,hmac,compression}` | 목록 | `algorithms` (생략 시 ssh2 기본값) | `algorithms: { kex, serverHostKey, cipher, hmac, compress }` — ⚠️ 키 이름 `compression`→`compress`, 지원 알고리즘 목록은 russh와 다름 (예: `mlkem768x25519-sha256`은 ssh2 미지원 가능성 → 확인 필요) |
| `forwardedPorts[]` (`type, host, port, targetAddress, targetPort, description`) | `[]` | `forwards[]` 동일 구조 | Local: `net.createServer` + `forwardOut` / Remote: `forwardIn` + `'tcp connection'` / Dynamic: SOCKS 서버 |
| `reuseSession` | `true` | `reuseConnection` | ConnectionManager가 같은 연결에서 셸·SFTP 채널 공유 |
| `term` | `xterm-256color` | `term` | `shell({ term })` |
| `cwd` | `null` | `remotePath` | 접속 후 `cd` 전송 + SFTP 기본 폴더로도 사용 |
| `rememberCwd` | `false` | `rememberCwd` | OSC 7 파싱(`oscProcessing.ts` 이식) → `globalState` 저장 |
| `scripts[]` (`expect, send, isRegex, optional`) | `[]` | `loginScripts[]` 동일 구조 | `loginScriptProcessing.ts` 이식 (rxjs만 사용) |
| `input.backspace` | `backspace` | `backspace`: `backspace/ctrl-h/ctrl-?/delete` | `inputProcessing.ts` 이식 |
| `warnOnClose` | `null` | 삭제 (3장 참고) | |

### 4.3 `settings.json` 예시

```jsonc
{
  "dari.hosts": [
    {
      "id": "6f1c…",
      "name": "웹서버-1",
      "group": "운영/웹",
      "host": "10.0.0.11",
      "port": 22,
      "user": "deploy",
      "auth": "publicKey",
      "privateKeys": ["~/.ssh/id_ed25519"],
      "jumpHost": "bastion",
      "remotePath": "/var/www",
      "forwards": [
        { "type": "Local", "host": "127.0.0.1", "port": 15432,
          "targetAddress": "db.internal", "targetPort": 5432, "description": "Postgres" }
      ],
      "icon": "server",
      "color": "terminal.ansiGreen"
    }
  ],
  "dari.hostDefaults": { "keepaliveInterval": 5000, "term": "xterm-256color" },
  "dari.verifyHostKeys": true,
  "dari.importSshConfig": true
}
```

## 5. 비밀번호·키 암호 저장 (`passwordStorage.service.ts`)

| Tabby | VS Code |
|---|---|
| keytar 키 `ssh@{host}:{port}`, 계정 `{user}` | `context.secrets` 키 `dari:password:{user}@{host}:{port}` |
| keytar 키 `ssh-private-key:{sha512(키 내용)}` | `dari:passphrase:{sha512(키 내용)}` (Tabby 방식 유지: 키 파일 경로가 바뀌어도 재사용) |
| Vault (마스터 암호 + AES-256-CBC) | ❌ 삭제 |
| 인증 실패 시 저장된 비밀번호 삭제 | 동일하게 구현 |
| 프로필 삭제 시 비밀번호 삭제 | 동일하게 구현 |

## 6. 화면(UI) 변환

| Tabby Angular 컴포넌트 | VS Code 대체 | 비고 |
|---|---|---|
| 프로필 목록 ("Profiles & connections" 탭) | **Activity Bar 전용 아이콘 + TreeView** (그룹 → 호스트) | 항목 우클릭: 연결 / SFTP 열기 / 편집 / 복제 / 삭제 |
| 빠른 연결 (`user@host:port`) | 명령 `SSH: Connect…` → QuickPick (최근 접속 + 전체 호스트 + 입력값으로 바로 연결) | `profiles.ts`의 `quickConnect()` 파싱 로직 재사용 |
| `SSHProfileSettingsComponent` (General/Ports/Advanced/Ciphers/Colors/Login scripts/Input 탭) | **1단계:** QuickPick/InputBox 마법사(호스트·포트·사용자·인증·키) + "settings.json에서 편집"<br>**2단계:** Webview 폼 (탭 구성 그대로 이식 가능) | Colors 탭은 삭제, 나머지 탭 유지 |
| 개인키 추가 버튼 | `window.showOpenDialog` (기본 경로 `~/.ssh`) | |
| 비밀번호 설정/잊기 버튼 | 명령 `SSH: Set Password`, `SSH: Forget Password` (트리 우클릭 메뉴) | |
| `PromptModalComponent` (사용자명/비밀번호/패스프레이즈 + "기억" 체크박스) | `window.createInputBox({ password: true })` + 토글 버튼(`QuickInputButton`)으로 "기억하기" | InputBox에는 체크박스가 없음 |
| `HostKeyPromptModalComponent` | `showWarningMessage(지문, { modal: true }, '신뢰하고 연결', '이번만 연결')` | |
| `KeyboardInteractiveAuthComponent` (2FA/OTP) | 프롬프트마다 `showInputBox` (`echo=false`면 password 모드) | ssh2 `'keyboard-interactive'` 이벤트 |
| SSH 탭 (`sshTab.component`) | `window.createTerminal({ name, pty, iconPath, color })` | 탭 제목·아이콘·색 지정 가능 |
| "Connecting" 스피너 | `window.withProgress({ location: Notification })` | |
| 서비스 메시지 (`SSH` 접두어 줄, 배너) | 터미널에 직접 출력 + `OutputChannel` 로그 | Tabby와 같은 방식 |
| 오류 알림 (`NotificationsService`) | `window.showErrorMessage` | |
| SFTP 패널 | **VS Code 탐색기** (`sftp://` FileSystemProvider) | 삭제 확인·새 폴더·이름 변경은 탐색기 기본 기능이 처리 |
| `SFTPDeleteModal`, `SFTPCreateDirectoryModal` | ❌ 불필요 (탐색기 기본 기능) | |
| SFTP 우클릭 메뉴 (권한 변경 등, `sftpContextMenu.ts`) | `menus.explorer/context` + `when: resourceScheme == sftp` | chmod, 경로 복사, 여기서 터미널 열기 |
| 포트포워딩 모달 (`sshPortForwardingModal`) | TreeView 하위 노드 "포워딩" + 추가/중지 명령 | VS Code 기본 "포트" 뷰는 확장에 공개 API가 없어 사용 불가 |
| 설정 탭 (`sshSettingsTab`) | `contributes.configuration` → VS Code 설정 화면에 자동 표시 | |
| 탭 우클릭 메뉴 (재연결, SFTP 열기) | `menus.terminal/title/context`, `terminal/context` | |

## 7. 단축키 (`hotkeys`)

| Tabby 단축키 id | VS Code |
|---|---|
| `restart-ssh-session` | 명령 `dari.reconnect` (+ 기본 키 없음, 사용자가 지정) |
| `open-sftp` | 명령 `dari.openRemoteFolder` (현재 터미널의 원격 디렉터리를 탐색기에 열기) |
| `launch-winscp` | ❌ 삭제 |
| `home` / `end` (SSH 탭에서 `\x1bOH`, `\x1bOF` 전송) | VS Code 터미널이 키를 그대로 전달 → 불필요. 문제 시 `terminal.integrated.commandsToSkipShell` 또는 `sendSequence` keybinding |
| `profile.*`, `profile-selectors.*` (프로필별 단축키) | `contributes.keybindings`에서 `dari.connect` + `args: { host: "name" }` 형태로 사용자가 직접 지정 |
| copy/paste/zoom/search/scroll 등 터미널 단축키 | VS Code 기본 터미널 단축키 사용 → 이식 안 함 |

## 8. 마이그레이션 기능 (선택)

- **`SSH: Import from Tabby`** 명령: `%APPDATA%\tabby\config.yaml`(Windows) / `~/.config/tabby/config.yaml`(Linux) / `~/Library/Application Support/tabby/config.yaml`(macOS)에서
  `type: ssh` 프로필과 `groups`를 읽어 `dari.hosts`로 변환. 그룹은 id → 이름 경로로 바꿔야 함.
  - Tabby가 keytar에 저장한 비밀번호는 VS Code에서 읽을 수 없으므로 옮기지 않음 → 첫 접속 때 다시 입력.
  - Tabby가 Vault 암호화(`encrypted: true`)를 쓰는 경우 프로필이 암호화되어 있어 가져오기 불가 → 안내 메시지.
- **`~/.ssh/config` 임포트**: `tabby-electron/src/sshImporters.ts` 로직(HostName, User, Port, IdentityFile, ProxyJump, ProxyCommand, LocalForward/RemoteForward/DynamicForward, Include) 그대로 이식.
- **Ansible 인벤토리 / CSV 가져오기** (DATA-27): `config/inventoryImport.ts`. 인벤토리 호스트 이름→`name`, `ansible_host` (`ansible_ssh_host`)→`host` (없으면 이름), `ansible_port` (`ansible_ssh_port`, INI·YAML 의 `host:port`)→`port`, `ansible_user` (`ansible_ssh_user`·`ansible_remote_user`)→`user`, `ansible_ssh_private_key_file` (`ansible_private_key_file`)→`privateKeys`, `ansible_ssh_common_args`·`ansible_ssh_extra_args` 의 `-o ProxyJump=`/`-J`→`jumpHost`, `-o ProxyCommand=`→`proxyCommand`, `-i`/`-o IdentityFile`→`privateKeys`, `-p`/`-o Port`→`port`, `-l`/`-o User`→`user`, `-A`/`-o ForwardAgent=yes`→`agentForward` (전용 변수가 같은 옵션보다 이김). 그룹 중첩 (`children`) → `group` 경로 (첫 상위 그룹을 따라, 호스트가 여러 그룹이면 가장 깊은 그룹), 고른 그룹 아래. 저장하지 않음: `ansible_password`·`ansible_ssh_pass`·`ansible_become_pass` 등 비밀번호, vault 값 (`!vault`, `$ANSIBLE_VAULT;`), Jinja 템플릿, 다른 `ansible_*`·ssh 옵션, 플레이북 변수 → 요약에 이름만. CSV 열: `name`·`host`·`port`·`user`·`group`·`identityFile`·`jumpHost`·`proxyCommand` (+ 흔한 별칭), 그 밖의 열은 요약에 (이름에 password·secret·token 이 있으면 비밀 값으로)
- **`~/.ssh/config`로 내보내기** (DATA-26, 반대 방향): `config/sshConfigExport.ts`. `host`→HostName, `port`→Port, `user`→User (`$NAME`·빈 값은 주석), `privateKeys`→IdentityFile (`auth: publicKey` 면 IdentitiesOnly), `auth`→PreferredAuthentications, `jumpHost`→ProxyJump (내보낸 별칭), `proxyCommand`→ProxyCommand (점프 호스트가 있으면 주석 — 둘 다 점프 호스트가 이김), `proxy`→주석 + `# ProxyCommand nc -X 5|connect -x …`, `agentForward`→ForwardAgent, `x11`→ForwardX11, `forwards`→Local/Remote/DynamicForward (127.0.0.1 은 생략, 0.0.0.0 은 `*`), `keepaliveInterval`(ms)→ServerAliveInterval(초), `keepaliveCountMax`→ServerAliveCountMax, `readyTimeout`→ConnectTimeout, `algorithms`→KexAlgorithms·Ciphers·HostKeyAlgorithms·MACs·Compression, `remotePath`→주석 처리한 RequestTTY + RemoteCommand. `term`·`backspace`·`onSessionEnd`·`loginScripts` 등은 `# Dari: not in OpenSSH: …` 주석. 다시 가져오면 (가져오기 단위 테스트) 연결 설정이 같음

## 9. 정리: 이식 대상 요약

- **그대로 옮김:** SSH 전역 옵션 일부, 호스트 프로필 필드 대부분, 로그인 스크립트, Backspace 처리, 포트포워딩 구조, `~/.ssh/config` 임포트
- **형식만 바꿈:** YAML → `settings.json`, keytar/Vault → SecretStorage, Angular 모달 → InputBox/QuickPick/모달 메시지, SFTP 패널 → 탐색기
- **삭제:** 앱 모양·창·Vault·업데이트 설정, 터미널 모양 설정 전체(VS Code 기본 사용), WinSCP
- **불가/축소:** 프로필별 터미널 색 테마, 닫기 경고(`warnOnClose`), 창 다시 로드 후 탭 자동 복구
