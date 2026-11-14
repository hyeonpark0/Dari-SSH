# Tabby 코드 분석 — VS Code SSH 확장 이식 관점

대상: `tabby/` (커밋 `467ce8eb`, 2026-10-06, MIT 라이선스)

## 1. 전체 구조

Tabby는 **Electron + Angular 15 + webpack** 기반이며, 기능 대부분이 `tabby-*` 플러그인 패키지(Angular NgModule)로 나뉘어 있습니다.
플러그인끼리는 Angular DI(`ConfigProvider`, `ProfileProvider`, `TabContextMenuItemProvider` 등 multi-provider)로 연결됩니다.

| 패키지 | TS 파일 / 라인 | 역할 | VS Code 이식 관련도 |
|---|---|---|---|
| `tabby-core` | 74 / 8,830 | DI, 설정(YAML), 프로필, 탭, Vault(암호화 저장소), 알림 | 낮음 (VS Code API로 대체) |
| `tabby-terminal` | 41 / 5,156 | `BaseSession`, 미들웨어 스택, xterm.js 프론트엔드, ZModem | 중간 (세션/미들웨어만) |
| **`tabby-ssh`** | 34 / 3,617 | SSH 세션, 인증, SFTP, 포트포워딩, 점프호스트, X11 | **핵심** |
| `tabby-electron` | 35 / 3,374 | Electron 플랫폼, `~/.ssh/config` 임포터 | 임포터만 |
| `tabby-local` | 20 / 1,501 | 로컬 셸(node-pty) | 불필요 (VS Code 내장) |
| `tabby-settings` | 21 / 2,066 | 설정 UI | 불필요 |
| `tabby-serial`, `tabby-telnet` | ~600씩 | 시리얼/텔넷 | 선택 사항 |
| 기타 | — | 링크화, 플러그인 매니저, 웹 버전, 색상 테마 | 불필요 |

## 2. SSH 스택 계층

```
SSHTabComponent (Angular UI, tabby-ssh/src/components/sshTab.component.ts)
 ├─ SSHMultiplexerService  — host:port:user:proxy 키로 연결 재사용
 ├─ SSHSession             — 연결·인증·포워딩 (tabby-ssh/src/session/ssh.ts, 1,014줄)
 │    └─ russh (npm 0.1.38, Rust russh의 napi-rs 바인딩)
 ├─ SSHShellSession extends BaseSession — 셸 채널 I/O (session/shell.ts)
 │    └─ SessionMiddlewareStack: OSC → LoginScript → UTF8Splitter → InputProcessor
 └─ XTermFrontend          — xterm.js 6 렌더링 (tabby-terminal/src/frontends/xtermFrontend.ts)
```

**중요:** SSH 프로토콜 자체는 Tabby에 구현되어 있지 않습니다. 전부 `russh` 패키지(Rust 네이티브 모듈)가 처리하고,
Tabby 코드는 그 위에서 *인증 순서, 프롬프트 UI, 비밀번호 저장, 포워딩 소켓 연결*을 담당합니다.

## 3. 연결 흐름 (`SSHSession.start()`)

1. `init()` — 프로필 기준으로 인증 방법 목록 구성
   `none → agent(공개키 지정) → agent(전체) → publickey(파일 or 자동탐색) → saved-password → keyboard-interactive → prompt-password → hostbased`
2. 트랜스포트 선택 (우선순위): `proxyCommand` → 점프호스트 채널 → SOCKS 프록시 → HTTP 프록시 → 직접 TCP
3. `russh.SSHClient.connect(transport, hostKeyCallback, {알고리즘, keepalive, timeout})`
4. 호스트키 검증 — SHA256 digest를 Tabby 자체 설정(`config.ssh.knownHosts`)과 비교, 불일치 시 모달 (`~/.ssh/known_hosts`는 **사용 안 함**)
5. 사용자명 없으면 프롬프트, `$ENV` 형태면 환경변수 치환
6. `_handleAuth()` — 서버가 알려주는 `remainingMethods`와 교집합으로 다음 방법 선택 (`authMethodSelection.ts`, 순수 함수)
   - 개인키 패스프레이즈: 키 SHA512 해시로 저장된 패스프레이즈 먼저 시도 → 실패 시 프롬프트
7. 인증 성공 → 비밀번호 저장(keytar 또는 Vault), 프로필의 포트포워딩 자동 시작
8. 원격 포워드 / X11 / 에이전트 포워딩 채널 수신 핸들러 등록

셸 열기: `openSessionChannel → requestPTY(term, 80x24) → (X11) → (agent fwd) → requestShell`

## 4. 주요 모듈 상세

### 4.1 SSHSession이 의존하는 Tabby/Angular 서비스 → VS Code 대체안

| Tabby 의존성 | 용도 | VS Code 대체 |
|---|---|---|
| `NgbModal` + `PromptModalComponent` | 사용자명/비밀번호/패스프레이즈 입력 | `vscode.window.showInputBox({ password: true })` |
| `HostKeyPromptModalComponent` | 호스트키 확인 | `showWarningMessage(..., { modal: true }, '신뢰', '취소')` |
| `KeyboardInteractiveAuthComponent` | 2FA/OTP 등 | `showInputBox` 반복 (prompt별) |
| `PasswordStorageService` (keytar / Vault) | 비밀번호·패스프레이즈 저장 | `context.secrets` (SecretStorage) — keytar 불필요 |
| `ConfigService` (YAML) | 프로필, knownHosts | `workspace.getConfiguration` + `globalState`, 또는 `~/.ssh/known_hosts` |
| `NotificationsService` | 오류 알림 | `window.showErrorMessage` |
| `LogService` | 로깅 | `window.createOutputChannel('SSH', { log: true })` |
| `FileProvidersService` | 키 파일 읽기 | `fs/promises` |
| `TranslateService` | i18n | `vscode.l10n` 또는 생략 |

→ `SSHSession`은 생성자에서 `injector.get(...)`으로만 의존성을 받으므로, **인터페이스(UI 콜백·스토리지)를 주입받도록 바꾸면 로직 대부분을 그대로 재사용** 가능.

### 4.2 터미널: xterm 프론트엔드는 버리고 VS Code Pseudoterminal 사용

VS Code 터미널 자체가 xterm.js이므로 `XTermFrontend`(909줄)·테마·검색·폰트 설정은 **전부 불필요**합니다.
`vscode.window.createTerminal({ name, pty })`에 `Pseudoterminal`을 넘기면 됩니다.

| `Pseudoterminal` | ↔ Tabby |
|---|---|
| `onDidWrite: Event<string>` | `shell.data$` → UTF-8 디코드 후 emit (**문자열만 가능** → `TextDecoder({stream:true})` 필요, Tabby의 `UTF8SplitterMiddleware`와 같은 문제) |
| `handleInput(data: string)` | `shell.write()` (+ `InputProcessor`의 backspace 변환) |
| `setDimensions({columns, rows})` | `shell.resizePTY()` |
| `open(initialDimensions)` | 연결 시작 + 초기 PTY 크기 |
| `close()` / `onDidClose` | `SSHSession.unref()` / 채널 종료 |

`BaseSession`의 미들웨어 스택(`api/middleware.ts`)은 rxjs만 쓰는 순수 코드라 그대로 가져올 수 있지만,
MVP에선 OSC(현재 디렉토리 추적)·로그인 스크립트 정도만 필요합니다.

### 4.3 SFTP → `FileSystemProvider`로 승격 가능

`session/sftp.ts`(168줄)는 russh SFTP를 얇게 감싼 것으로, `readdir/stat/open/mkdir/rmdir/rename/unlink/chmod`가 이미 있습니다.
이를 `vscode.FileSystemProvider`(`sftp://host/path` 스킴)로 구현하면 **원격 파일을 VS Code 에디터에서 직접 열고 저장**할 수 있습니다.
Tabby의 SFTP 패널(Angular)보다 VS Code에서 훨씬 자연스러운 형태입니다. 업로드는 `.tabby-upload` 임시파일 후 rename하는 안전한 패턴 유지 권장.

### 4.4 그대로 재사용 가능한 코드

- `session/forwards.ts` — Local/Dynamic(SOCKS5) 포워딩, Node `net`만 사용
- `session/authMethodSelection.ts` — 순수 함수
- `session/shellChannel.ts` — PTY 요청 헬퍼
- `session/x11.ts` — X11 소켓
- `services/sshMultiplexer.service.ts` — Angular 데코레이터만 제거
- `algorithms.ts` — russh 지원 알고리즘 목록
- `tabby-electron/src/sshImporters.ts` — `~/.ssh/config` 파싱(`ssh-config` 패키지, Include 재귀 처리)
- `profiles.ts`의 `quickConnect()` — `user@host:port` 파싱, 기본값(`configDefaults`)

### 4.5 이식하지 않을 것

Angular 컴포넌트 전부(pug/scss 템플릿), 설정 UI, 색상 테마, xterm 프론트엔드, ZModem, WinSCP 연동(`ssh.service.ts`), 탭 복구, 플러그인 매니저, Electron 플랫폼 코드.

## 5. 제안 아키텍처 (VS Code 확장)

```
extension.ts (activate)
 ├─ ProfileStore          — settings.json + ~/.ssh/config 임포트, SecretStorage
 ├─ HostTreeProvider      — 사이드바 TreeView: 호스트 목록, 연결/편집/삭제
 ├─ ConnectionManager     — SSHSession 풀 (multiplexer), 점프호스트 체인
 │    └─ SSHSession (Tabby 로직 이식, UI는 콜백 인터페이스로 분리)
 ├─ SshPseudoterminal     — 셸 채널 ↔ VS Code 터미널
 ├─ SftpFileSystemProvider — sftp:// 스킴
 └─ PortForwardView       — 포워딩 목록/추가/중지
```

### MVP 범위 제안
1. 프로필 관리 (settings + `~/.ssh/config` 가져오기) + 사이드바 트리
2. 비밀번호 / 개인키(패스프레이즈) / 에이전트 인증, 호스트키 확인
3. Pseudoterminal 기반 SSH 터미널 (리사이즈, UTF-8)
4. SFTP FileSystemProvider (탐색기에 원격 폴더 열기)
5. 이후: 점프호스트, 포트포워딩, keyboard-interactive, 프록시, 연결 재사용

## 6. 리스크 / 결정 필요 사항

1. **SSH 라이브러리 선택 (가장 큰 결정)**
   - `russh` (Tabby와 동일): Tabby 로직을 거의 그대로 옮길 수 있음. 단 **네이티브 모듈**이라 OS/아키텍처별 바이너리가 필요하고,
     VSIX를 플랫폼별(`vsce package --target win32-x64` 등)로 빌드해야 함. `app/yarn.lock`상 russh 의존성은 `@napi-rs/cli`뿐이라
     prebuilt 바이너리 배포 방식(패키지 내장 vs 설치 시 Rust 빌드)은 실제 설치해서 확인 필요.
   - `ssh2` (순수 JS): 단일 VSIX로 전 플랫폼 지원, 레퍼런스 풍부. 대신 SSHSession의 russh 호출부(연결·인증·채널·SFTP)를 ssh2 API로 다시 작성해야 함.
     인증 순서·프롬프트·저장 로직 같은 "Tabby다운" 부분은 그대로 차용 가능.
2. 기존 **Remote-SSH**(MS)와의 차별점: Remote-SSH는 원격에 VS Code Server를 설치함. 이 확장은 서버 설치 없이 Tabby처럼
   "호스트 관리 + 터미널 + SFTP + 포워딩"을 제공하는 경량 도구로 포지셔닝.
3. 웹 VS Code(vscode.dev)에서는 TCP 소켓이 없어 동작 불가 — 데스크톱 전용.
4. MIT 라이선스: 코드를 차용할 경우 Tabby 저작권 고지(LICENSE) 포함 필요.
5. 이 저장소에는 `node_modules`가 없어 빌드/실행 검증은 하지 않았음 (정적 분석만).
