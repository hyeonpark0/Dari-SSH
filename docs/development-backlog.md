# VS Code SSH 확장 — 개발 목록 (Backlog)

참고 문서: [tabby-analysis.md](tabby-analysis.md), [settings-mapping.md](settings-mapping.md)

## 범례

- **우선순위**
  - **P0** = MVP (첫 동작 버전에 반드시 포함)
  - **P1** = 정식 1.0 전에 포함
  - **P2** = 1.0 이후 개선
  - **P3** = 검토 후 결정
- **출처**: 기능의 Tabby 원본 위치. `ssh/`는 `tabby/tabby-ssh/src/`, `term/`은 `tabby/tabby-terminal/src/`, `electron/`은 `tabby/tabby-electron/src/`
- **ID 규칙**: `영역-번호` (예: `CONN-12`). 문서와 커밋에서 이 ID로 참조
- **원칙**: 서버에는 아무것도 설치하지 않음 (SSH + SFTP 표준 기능만 사용)

## 요약

| 영역 | ID | 항목 수 | P0 |
|---|---|---|---|
| 0. 프로젝트 기반 | BASE | 12 | 9 |
| 1. 데이터 모델·설정·저장소 | DATA | 26 | 13 |
| 2. SSH 연결 코어 | CONN | 35 | 19 |
| 3. 터미널 | TERM | 32 | 11 |
| 4. SFTP 파일 시스템 | SFTP | 36 | 14 |
| 5. 포트 포워딩 | FWD | 13 | 0 |
| 6. UI (사이드바·명령·입력창) | UI | 42 | 24 |
| 7. 보안 | SEC | 14 | 7 |
| 8. 다국어·문서 | DOC | 9 | 3 |
| 9. 테스트 | TEST | 18 | 8 |
| 10. 빌드·패키징·배포 | PKG | 12 | 3 |
| 10-1. AI 에이전트 연동 | AI | 10 | 0 |
| 10-2. GMTerminal 연동 | DARI | 5 | 0 |
| **합계** | | **264** | **111** |

마지막에 **11. 제외 목록**(옮기지 않는 Tabby 기능과 이유)과 **12. 검증 필요 항목**이 있습니다.

---

## 0. 프로젝트 기반 (BASE)

| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| BASE-01 | 확장 이름, 표시 이름, publisher id, 설정 접두어 확정 → **Dari SSH** (`hyeonpark0.dari-ssh`, 접두어 `dari.`, 0.4.0) | P0 | 이후 모든 키·명령 id에 영향 → 가장 먼저 결정 |
| BASE-02 | 프로젝트 생성: TypeScript + `package.json` + `engines.vscode` 최소 버전 결정 | P0 | 사용 API(SecretStorage, Pseudoterminal, FileSystemProvider 등) 기준 |
| BASE-03 | 번들러 설정 (esbuild) — `ssh2`, `socks`, `ssh-config` 포함 단일 `dist/extension.js` | P0 | ssh2의 선택 의존성 `cpu-features`(네이티브)는 제외 처리 |
| BASE-04 | ESLint + Prettier, `tsconfig` strict 모드 | P0 | |
| BASE-05 | 폴더 구조 정의 (`src/core`, `src/ssh`, `src/terminal`, `src/sftp`, `src/forward`, `src/ui`, `src/config`) | P0 | |
| BASE-06 | 활성화 이벤트 정의 (`onView`, `onCommand`, `onFileSystem:sftp`) | P0 | `sftp://` 파일이 열린 상태로 창을 다시 열 때도 활성화돼야 함 |
| BASE-07 | 로거: `window.createOutputChannel('SSH', { log: true })`, 호스트별 로그 접두어 | P0 | 원본: `LogService` |
| BASE-08 | 공통 오류 처리 유틸 (사용자 메시지 / 로그 메시지 분리, 비밀번호 마스킹) | P0 | |
| BASE-09 | `Disposable` 관리 규칙 (연결·리스너·타이머 정리) | P0 | 확장 비활성화 시 모든 연결 종료 |
| BASE-10 | 디버그 실행 구성 (`.vscode/launch.json`, Extension Development Host) | P1 | |
| BASE-11 | Tabby 코드 차용 시 MIT 고지 파일 (`THIRD_PARTY_NOTICES.md`) | P1 | |
| BASE-12 | 확장 아이콘, Activity Bar 아이콘(SVG) 제작 | P1 | |

## 1. 데이터 모델·설정·저장소 (DATA)

### 1.1 호스트 프로필
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| DATA-01 | `HostProfile` 타입 정의: id, name, group, host, port, user, auth, privateKeys, jumpHost, proxyCommand, proxy, forwards, keepalive*, readyTimeout, x11, agentForward, skipBanner, reuseConnection, term, remotePath, rememberCwd, loginScripts, backspace, algorithms, icon, color, order, dynamicTitle, onSessionEnd | P0 | `ssh/api/interfaces.ts`, core `Profile` |
| DATA-02 | `contributes.configuration`에 `dari.hosts` JSON 스키마 정의 (필드별 설명·enum·기본값) | P0 | settings.json 자동완성·검증 |
| DATA-03 | `dari.hosts`를 **`scope: "application"`**으로 선언 | P0 | SEC-01 참고 |
| DATA-04 | `dari.hostDefaults` — 모든 호스트에 적용할 기본값 | P1 | 원본: `profileDefaults` |
| DATA-05 | 기본값 병합: 내장 기본값 ← `hostDefaults` ← 호스트 설정 | P0 | `ssh/profiles.ts` `configDefaults` |
| DATA-06 | ProfileStore: 읽기 / 추가 / 수정 / 삭제 / 복제, 설정 변경 이벤트(`onDidChangeConfiguration`) 반영 | P0 | |
| DATA-07 | id 자동 생성 (UUID), 이름 중복 검사 | P0 | |
| DATA-08 | 프로필 유효성 검사 (host 필수, 포트 범위, 점프호스트 순환 참조, 존재하지 않는 jumpHost) | P1 | |
| DATA-09 | 그룹: `group` 문자열을 `/`로 나눠 트리 구성 | P1 | 원본: `groups[]` + `parentGroupId` |
| DATA-10 | 경로 치환: `~`, `%h`(호스트), `%r`(사용자), `$ENV` 사용자명 | P0 | `ssh/session/ssh.ts` init(), start() |

### 1.2 전역 설정
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| DATA-11 | `dari.verifyHostKeys` (기본 true) | P0 | |
| DATA-12 | `dari.agent.type` (auto/pageant/pipe/unixSocket), `dari.agent.path` | P1 | `ssh/config.ts` |
| DATA-13 | `dari.importSshConfig` (기본 true), `dari.sshConfigPath` (기본 `~/.ssh/config`) | P0 | |
| DATA-14 | `dari.recentHostsCount` (기본 5) | P1 | |
| DATA-15 | `dari.x11Display` | P2 | |
| DATA-16 | `dari.sftp.*`: 캐시 시간, 파일 감시 주기, 최대 열기 크기, 숨김 파일 표시 | P1 | SFTP 영역 참고 |
| DATA-17 | `dari.logLevel` | P2 | |

### 1.3 비밀 저장소 (SecretStorage)
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| DATA-18 | SecretStore 래퍼: 비밀번호 키 `dari:password:{user}@{host}:{port}` | P0 | `ssh/services/passwordStorage.service.ts` |
| DATA-19 | 키 암호 키 `dari:passphrase:{sha512(키 내용)}` | P0 | 키 파일 경로가 바뀌어도 재사용 |
| DATA-20 | 인증 실패 시 저장된 비밀번호 자동 삭제 | P0 | ssh.ts 491행 |
| DATA-21 | 프로필 삭제 시 관련 비밀번호 삭제 | P1 | `profiles.ts` deleteProfile |

### 1.4 가져오기
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| DATA-22 | `~/.ssh/config` 파서: Host, HostName, User, Port, IdentityFile, ProxyJump, ProxyCommand, ForwardAgent, ForwardX11, ServerAliveInterval, ServerAliveCountMax, ConnectTimeout, Local/Remote/DynamicForward | P0 | `electron/sshImporters.ts` (`ssh-config` 패키지) |
| DATA-23 | `Include` 재귀 처리 + 순환 방지 + 와일드카드 Host(`*`) 제외 + 파일 변경 시 다시 읽기 | P1 | 원본은 mtime 캐시 |
| DATA-24 | `~/.ssh/config` 호스트는 읽기 전용 표시, "내 호스트로 복사" 기능 | P1 | 원본: `isBuiltin` |
| DATA-25 | 명령 `Import from Tabby`: Tabby `config.yaml`의 `type: ssh` 프로필과 그룹 변환. 암호화된 설정(`encrypted: true`)이면 안내 | P2 | 경로: Windows `%APPDATA%\tabby`, macOS `~/Library/Application Support/tabby`, Linux `~/.config/tabby` |
| DATA-27 | 명령 `Import Hosts from Ansible Inventory / CSV`: Ansible INI·YAML 인벤토리와 CSV 에서 호스트 여러 개를 그룹 구조째 가져오기 (비밀 값은 저장 안 함) | P2 | 목록 밖 추가 기능 (Tabby 에 없음), 부록 참고 |
| DATA-26 | 명령 `Export Hosts to SSH Config`: 내 호스트를 OpenSSH `Host` 블록으로 (클립보드·새 문서·`~/.ssh/config` 의 관리 블록) | P2 | 목록 밖 추가 기능 (Tabby 에 없음), 부록 참고 |
| DATA-28 | 인증 프로필: 사용자·인증 방식·개인 키·에이전트 포워딩·저장된 비밀번호를 이름 붙여 여러 호스트가 함께 사용 (`dari.authProfiles`, 호스트의 `authProfile`) | P2 | Xshell 사용자 인증 프로필. 부록 참고 |

## 2. SSH 연결 코어 (CONN)

### 2.1 연결 경로 (Transport)
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| CONN-01 | 직접 TCP 연결 (IPv4/IPv6, `[::1]:22` 표기) | P0 | ssh.ts 418행 |
| CONN-02 | 점프호스트: 점프 연결의 `forwardOut()` 스트림을 대상 연결의 `sock`으로. 다단 점프(A→B→C) 지원 | P1 | `sshTab.component.ts` setupOneSession |
| CONN-03 | 점프 연결 참조 카운트: 대상 연결이 끊기면 점프 연결 해제, 점프 연결이 끊기면 대상도 종료 | P1 | 같은 곳 |
| CONN-04 | ProxyCommand: `child_process.spawn`, stdin/stdout을 Duplex 스트림으로 결합. 셸 연산자(`&&`, `|`) 거부. `%h` `%p` 치환 | P1 | ssh.ts 387행 (`shell-quote`) |
| CONN-05 | SOCKS5 프록시 경유 | P2 | ssh.ts 401행 |
| CONN-06 | HTTP CONNECT 프록시 경유 | P2 | ssh.ts 409행 |
| CONN-07 | 연결 시간 제한 (`readyTimeout`) | P0 | |
| CONN-08 | keepalive (`keepaliveInterval`, `keepaliveCountMax`) | P0 | |
| CONN-09 | 알고리즘 지정 (kex/serverHostKey/cipher/hmac/compress), 지원하지 않는 이름은 걸러냄 | P2 | `ssh/algorithms.ts` |

### 2.2 호스트키 검증
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| CONN-10 | `hostVerifier` 콜백에서 SHA256 지문 계산·표시 | P0 | ssh.ts verifyHostKey |
| CONN-11 | `~/.ssh/known_hosts` 읽기 (평문, 해시된 `|1|` 항목, `[host]:port` 형식) | P0 | |
| CONN-12 | 처음 보는 호스트 → 확인창 (신뢰하고 저장 / 이번만 / 취소) | P0 | UI-30 |
| CONN-13 | **키가 바뀐 호스트 → 강한 경고**, 기본은 연결 거부 | P0 | 중간자 공격 방지 |
| CONN-14 | known_hosts 쓰기 (추가·교체). 쓰기 실패 시 `globalState`에 대신 저장 | P0 | 원본: `ssh/services/sshKnownHosts.service.ts` (Tabby는 자체 설정에 저장) |
| CONN-15 | `verifyHostKeys: false`면 확인 생략 (경고 로그) | P1 | |

### 2.3 인증 (Tabby의 순서 그대로)
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| CONN-16 | 인증 방법 목록 구성: none → agent(지정 공개키) → agent(전체) → publickey → 저장된 비밀번호 → keyboard-interactive → 비밀번호 입력 → hostbased | P0 | ssh.ts init() |
| CONN-17 | 서버가 알려주는 허용 방법과 교집합으로 다음 방법 선택, partial success(2단계 인증) 처리 | P0 | `ssh/session/authMethodSelection.ts` (그대로 이식) |
| CONN-18 | ssh2 `authHandler` 콜백으로 위 흐름 구현 | P0 | |
| CONN-19 | 사용자명 비어 있으면 입력창, `$USER` 같은 환경변수 사용자명 치환 | P0 | ssh.ts 463~482행 |
| CONN-20 | 비밀번호 인증 + "기억하기" 선택 시 인증 성공 후 저장 | P0 | |
| CONN-21 | 개인키 인증: 파일 읽기, `.pub` 파일을 잘못 넣은 경우 경고 후 건너뜀 | P0 | ssh.ts 225행 |
| CONN-22 | 키 암호: 저장된 암호 먼저 시도 → 실패 시 입력창 → "기억하기" | P0 | ssh.ts loadPrivateKeyWithPassphraseMaybe |
| CONN-23 | 키 형식: OpenSSH, PEM(RSA/EC), PPK(PuTTY) — ssh2 지원 범위 확인 | P1 | 검증 필요 V-03 |
| CONN-24 | 개인키 자동 탐색 (`privateKeys`가 비었을 때 `~/.ssh/id_ed25519`, `id_ecdsa`, `id_rsa`) | P1 | 원본: `AutoPrivateKeyLocator` |
| CONN-25 | 개인키가 3개 이상일 때 서버가 끊으면 "시도 횟수 초과" 안내 | P1 | ssh.ts handleAuth |
| CONN-26 | SSH 에이전트: Unix `SSH_AUTH_SOCK`, Windows OpenSSH 파이프, Pageant 자동 감지 | P1 | ssh.ts getAgentConnectionSpec |
| CONN-27 | keyboard-interactive (OTP/2FA): 여러 프롬프트, 저장된 비밀번호 자동 입력, 프롬프트 0개 요청 처리 | P1 | ssh.ts 748행 |

### 2.4 연결 관리
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| CONN-28 | ConnectionManager: 연결 풀, 재사용 키 = host:port:user:proxy:jump | P0 | `ssh/services/sshMultiplexer.service.ts` |
| CONN-29 | 한 연결에서 터미널 여러 개 + SFTP 채널 공유, 참조 카운트(사용처가 0이면 연결 종료) | P0 | ssh.ts ref/unref |
| CONN-30 | 연결 상태 이벤트 (connecting / connected / disconnected / error) → 트리·상태 표시줄 반영 | P0 | |
| CONN-31 | 배너(MOTD) 표시 / 생략 (`skipBanner`) | P1 | |
| CONN-32 | 연결 끊김 감지 및 사용처(터미널·SFTP·포워딩)에 전파 | P0 | |
| CONN-33 | 재연결 (수동 명령 + `onSessionEnd: reconnect` 자동, 지수 백오프) | P1 | 원본 단축키 `restart-ssh-session` |
| CONN-34 | 에이전트 포워딩 (`agentForward`) — 서버가 요청하지 않은 에이전트 채널은 거부 | P2 | ssh.ts 574행 |
| CONN-35 | FTP / FTPS 호스트: `protocol` (`ftps` 명시적 TLS / `ftps-implicit` / `ftp`) 인 호스트는 같은 sftp:// 파일 시스템으로 파일만 (원격 폴더·편집·업로드·다운로드). SSH 기능은 메뉴에서 빼고 시작되면 이유를 알림. 비밀번호는 키체인, 신뢰하지 않는 인증서는 비밀번호를 보내기 전에 지문으로 확인·기억 | P2 | 사용자 요청 (목록 밖) |

## 3. 터미널 (TERM)

| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| TERM-01 | `SshPseudoterminal` 구현: open / close / handleInput / setDimensions | P0 | |
| TERM-02 | `window.createTerminal({ name, pty, iconPath, color })` — 탭 이름·아이콘·색 | P0 | |
| TERM-03 | 셸 채널 열기: PTY 요청(term, 실제 cols/rows) → shell | P0 | `ssh/session/shellChannel.ts` |
| TERM-04 | 출력 UTF-8 스트리밍 디코딩 (`TextDecoder` stream 모드) — 한글이 청크 경계에서 깨지지 않게 | P0 | `term/middleware/utf8Splitter.ts` |
| TERM-05 | 창 크기 변경 → `setWindow(rows, cols)` | P0 | |
| TERM-06 | 연결 전에 열린 터미널: 입력 버퍼링, "Connecting…" 표시 | P0 | |
| TERM-07 | 서비스 메시지(지문, 사용 중인 키, 경고)를 Tabby처럼 ` SSH ` 접두어로 터미널에 출력 | P0 | sshTab.component.ts |
| TERM-08 | 연결 실패 시 터미널에 빨간 오류 + "다시 연결" 안내, 터미널은 열어 둠 | P0 | |
| TERM-09 | 셸 종료(EOF / 채널 닫힘) 처리 — 둘 중 먼저 오는 쪽 | P0 | `ssh/session/shell.ts` |
| TERM-10 | `onSessionEnd` 동작: auto / keep / close / reconnect | P1 | core `behaviorOnSessionEnd` |
| TERM-11 | 명시적 종료 판단 (`exit` 입력, Ctrl+D)이면 재연결하지 않고 닫기 | P1 | sshTab isSessionExplicitlyTerminated |
| TERM-12 | 터미널을 닫으면 셸 채널 닫기 + 연결 참조 해제 | P0 | |
| TERM-13 | 시작 디렉터리 `remotePath` → 앞에 공백을 붙인 `cd -- '경로'` 전송 (따옴표 이스케이프) | P1 | shell.ts changeInitialDirectory |
| TERM-14 | OSC 7 / OSC 1337 현재 디렉터리 추적 | P1 | `term/middleware/oscProcessing.ts` |
| TERM-15 | `rememberCwd`: 마지막 디렉터리를 저장해 다음 접속 때 사용 | P2 | |
| TERM-16 | 동적 제목: OSC 0/2 제목 → `onDidChangeName` (`dynamicTitle` 설정) | P1 | |
| TERM-17 | 로그인 스크립트: expect/send, 정규식, optional, 이스케이프(`\n` `\e` 등) | P1 | `term/middleware/loginScriptProcessing.ts` |
| TERM-18 | Backspace 변환 (backspace / ctrl-h / ctrl-? / delete) | P1 | `term/middleware/inputProcessing.ts` |
| TERM-19 | 같은 호스트에 터미널 하나 더 열기 (연결 재사용) | P0 | 원본: Duplicate |
| TERM-20 | 터미널 프로필 등록 (`registerTerminalProfileProvider`) → VS Code 터미널 + 메뉴에서 호스트 선택 | P1 | |
| TERM-21 | 터미널 탭 우클릭 메뉴: 다시 연결 / 연결 끊기 / 원격 폴더 열기 / 현재 경로 복사 | P1 | `term/tabContextMenu.ts` |
| TERM-22 | 현재 터미널의 원격 디렉터리를 탐색기에 열기 | P1 | 원본: `open-sftp` |
| TERM-23 | 빠른 연결로 연 터미널을 프로필로 저장 | P2 | 원본: "Save as profile" |
| TERM-24 | X11 포워딩 (`x11`) — 로컬 X 서버 연결, 실패 시 VcXsrv 등 안내 | P3 | `ssh/session/x11.ts` |
| TERM-25 | sudo 비밀번호 자동 입력: `[sudo] password for` 감지 → 저장된 비밀번호 제안 (자동 전송 아님, 확인 후 전송) | P3 | `tabby-auto-sudo-password` |
| TERM-26 | 창 다시 로드 후 열려 있던 SSH 터미널 목록 기억 → "다시 연결" 제안 | P2 | 원본: `recoverTabs`, `ssh/recoveryProvider.ts` (VS Code는 확장 터미널을 자동 복원하지 않음) |
| TERM-27 | 키워드 강조: 출력의 단어·정규식에 색 (규칙은 설정, 이미 색이 있는 글자·전체 화면 프로그램은 그대로) | P2 | Xshell 하이라이트 세트. 0.38.0 |
| TERM-28 | 출력 트리거: 출력이 규칙과 맞으면 알림 또는 그 터미널에 입력 (호스트 제한, 같은 글자 한 번, 반복 방지) | P2 | Xshell 트리거 |
| TERM-29 | 천천히 보내기: 텍스트 파일·클립보드·선택 영역을 한 줄씩 지연을 두고 입력 (줄 끝 `\r`, 프롬프트 대기·시간 제한, 진행 알림·취소, 큰 텍스트 경고) | P2 | Xshell "Send ASCII file"·지연 붙여넣기 |
| TERM-30 | 끌어다 놓아 업로드: SSH 터미널에 놓은 파일·폴더를 경로 입력 대신 셸의 현재 폴더 (OSC 7, 없으면 `user@host: dir` 창 제목, 둘 다 없으면 고름) 에 SFTP 로 올림. `dari.terminal.dropUpload` upload / ask / off | P2 | 사용자 요청 (목록 밖) |
| TERM-31 | 명령 추천: 입력하는 동안 이 호스트의 기록에서 흐린 글자 (Tab / → 로 받아들임, Shift+Tab 은 셸 자동 완성), Ctrl+Space 목록 (기록·스니펫·자주 쓰는 명령·서버 명령·하위 명령·파일 이름). 에코된 줄만 기억 (비밀번호 제외) | P2 | 사용자 요청 (목록 밖) |
| TERM-32 | 호스트 목록의 호스트에 파일·폴더 여러 개를 놓아 업로드 (터미널에는 VS Code 가 첫 번째만 넘김), 끌어다 놓기 질문에서 현재 폴더를 기본 선택 | P2 | 사용자 요청 |

## 4. SFTP 파일 시스템 (SFTP)

### 4.1 FileSystemProvider 핵심
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| SFTP-01 | `sftp` 스킴 등록 `registerFileSystemProvider('sftp', …, { isCaseSensitive: true })` | P0 | |
| SFTP-02 | URI 규칙 확정: `sftp://{hostId}/절대경로` (authority에는 호스트 id, 사용자·비밀번호는 넣지 않음) | P0 | 비밀정보가 URI·최근 목록에 남지 않게 |
| SFTP-03 | `stat` (파일 / 폴더 / 심볼릭 링크, 크기, mtime, 권한) | P0 | `ssh/session/sftp.ts` |
| SFTP-04 | `readDirectory` | P0 | |
| SFTP-05 | `readFile` | P0 | |
| SFTP-06 | `writeFile` (create / overwrite 옵션 처리) | P0 | |
| SFTP-07 | 안전한 저장: 임시 파일에 쓴 뒤 rename. 원래 권한(mode) 유지 | P0 | sftp.ts upload (`.tabby-upload`) |
| SFTP-08 | `createDirectory` | P0 | |
| SFTP-09 | `delete` (파일 / 폴더 재귀) | P0 | |
| SFTP-10 | `rename` (overwrite 옵션) | P0 | |
| SFTP-11 | `copy` (서버 안에서 복사 — SFTP에는 복사 명령이 없으므로 읽고 쓰기, 또는 `cp` 실행 옵션) | P1 | |
| SFTP-12 | 심볼릭 링크: 대상 따라가기, 링크 표시 (`FileType.SymbolicLink`) | P1 | sftpPanel open() |
| SFTP-13 | 오류 변환: SFTP 상태 코드 → `FileSystemError.FileNotFound` / `NoPermissions` / `FileExists` 등 | P0 | |
| SFTP-14 | 쓰기 권한 없는 파일은 읽기 전용 표시 (`FilePermission.Readonly`) | P1 | |
| SFTP-15 | 연결이 없을 때 접근하면 자동 연결 (인증창 포함) | P0 | 창 다시 로드 후 열려 있던 `sftp://` 탭 대응 |
| SFTP-16 | 연결 끊김 → 재연결 후 작업 재시도 1회 | P1 | |

### 4.2 동기화·성능
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| SFTP-17 | `stat` / `readDirectory` 짧은 캐시 (설정 가능) + 쓰기·삭제 시 캐시 무효화 | P1 | 탐색기 반응 속도 |
| SFTP-18 | `watch` + `onDidChangeFile`: 열린 폴더·파일을 주기적으로 확인(polling)해 변경 알림 | P1 | 서버에 감시 프로그램을 설치하지 않으므로 polling 방식 |
| SFTP-19 | 저장 충돌 감지: 연 이후 서버 파일 mtime이 바뀌었으면 경고 (덮어쓰기 / 비교 / 취소) | P1 | 다른 사람이 동시에 수정한 경우 |
| SFTP-20 | 큰 파일 처리: 설정한 크기 이상이면 열기 전 확인 (readFile은 파일 전체를 메모리에 올림) | P1 | |
| SFTP-21 | 바이너리 파일 열기 시 VS Code 기본 동작 유지 (이미지 미리보기 등) | P2 | |
| SFTP-22 | SFTP 채널 병렬 요청 수 제한 (동시 요청 과다로 서버가 끊는 것 방지) | P1 | |

### 4.3 탐색기 연동·명령
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| SFTP-23 | 명령 "원격 폴더 열기": 경로 입력(기본값 `remotePath` 또는 홈) → 작업 영역 폴더로 추가 | P0 | `workspace.updateWorkspaceFolders` |
| SFTP-24 | 명령 "원격 파일 열기": 경로 입력 또는 QuickPick 탐색으로 파일 하나만 에디터에 열기 | P0 | |
| SFTP-25 | 원격 경로 탐색 QuickPick (폴더 이동, 상위로, 필터 입력) | P1 | 원본 SFTP 패널의 경로 이동·필터 |
| SFTP-26 | 업로드: 탐색기로 OS 파일 끌어 놓기 (FileSystemProvider가 처리) | P1 | 동작 확인 필요 V-06 |
| SFTP-27 | 다운로드: 우클릭 → "내 PC로 다운로드" (파일 / 폴더 재귀, 진행률 표시) | P1 | sftpPanel downloadFolder |
| SFTP-28 | 업로드 명령: 우클릭 → "파일/폴더 업로드" (`showOpenDialog`, 폴더 재귀, 진행률) | P1 | sftpPanel uploadFolder |
| SFTP-29 | 권한 변경 (chmod): 우클릭 → 8진수 입력 | P1 | `ssh/sftpContextMenu.ts` |
| SFTP-30 | 원격 경로 복사 | P1 | `electron/sftpContextMenu.ts` |
| SFTP-31 | "이 폴더에서 터미널 열기" → 해당 경로로 cd한 SSH 터미널 | P1 | |
| SFTP-32 | 탭 제목에 호스트 이름 표시 (`ResourceLabelFormatter`: `sftp://id/path` → `이름: /path`) | P1 | |
| SFTP-33 | 원격 텍스트 검색 명령: 서버의 `grep -rn` 실행 → 결과 QuickPick → 파일 열기 | P2 | VS Code 검색(Ctrl+Shift+F)은 원격 파일마다 SFTP로 받아야 해서 느림. 검색 API(TextSearchProvider)는 공개되지 않은 API |
| SFTP-34 | 파일 이름 검색 명령: 서버의 `find` 실행 | P2 | |
| SFTP-35 | SFTP 하위 시스템이 없는 서버 대체 경로 (`cat` / `base64` 명령으로 읽기·쓰기) | P3 | Dropbear 등 임베디드 장비 |
| SFTP-36 | root 권한이 필요한 파일을 서버의 sudo 로 읽고 저장 (호스트별로 켜기, 셸 명령 경로를 `sudo sh -c` 로) | P2 | 0.37.0 |
| SFTP-37 | 창을 연 직후 VS Code 가 다시 여는 원격 파일·폴더는 묻지 않고 조용히 접속 (안 되면 호스트마다 [연결] 알림 한 번) | P1 | 사용자 요청 |

## 5. 포트 포워딩 (FWD)

| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| FWD-01 | Local 포워딩: 내 PC에서 대기 → `forwardOut` | P1 | `ssh/session/forwards.ts` |
| FWD-02 | Remote 포워딩: `forwardIn` + `tcp connection` 이벤트 → 내 PC 대상에 연결 | P1 | ssh.ts 514행 |
| FWD-03 | Remote 포워딩에서 등록하지 않은 포트로 들어온 연결 거부 | P1 | |
| FWD-04 | Dynamic 포워딩 (내 PC에 SOCKS5 서버) | P2 | `@luminati-io/socksv5` 대신 다른 SOCKS 서버 패키지 검토 |
| FWD-05 | 소켓과 채널 양방향 연결 + EOF·close·error 정리 | P1 | ssh.ts setupSocketChannelEvents (그대로 이식) |
| FWD-06 | 프로필에 등록된 포워딩을 접속 시 자동 시작, 실패하면 알림 | P1 | |
| FWD-07 | 실행 중 포워딩 추가 / 중지 (프로필에 저장할지 선택) | P1 | `sshPortForwardingModal.component.ts` |
| FWD-08 | 포워딩만 하는 연결 (터미널 없이) | P1 | |
| FWD-09 | 포트 사용 중 오류 → "다른 포트 사용" 제안 | P2 | |
| FWD-10 | 트리 뷰에 포워딩 목록·상태 표시 (대기 중 / 활성 연결 수 / 오류) | P1 | |
| FWD-11 | Local 포워딩 우클릭 → "브라우저에서 열기" (`env.openExternal`) | P2 | |
| FWD-12 | 바인드 주소 기본 `127.0.0.1` (외부 노출 방지), `0.0.0.0` 선택 시 경고 | P1 | SEC 연관 |
| FWD-13 | 연결 종료 시 모든 대기 소켓 정리 | P1 | ssh.ts willDestroy |

## 6. UI (UI)

### 6.1 사이드바 (Activity Bar + TreeView)
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| UI-01 | Activity Bar 전용 아이콘 + 뷰 컨테이너 | P0 | |
| UI-02 | "호스트" 트리: 그룹 → 호스트 (내 호스트 / `~/.ssh/config` 구역 분리) | P0 | |
| UI-03 | 호스트 항목 표시: 이름, 설명(`user@host:port`), 아이콘·색, 연결 상태 아이콘 | P0 | 원본 getDescription, getSuggestedName |
| UI-04 | 연결된 호스트 아래 하위 노드: 열린 터미널, 열린 원격 폴더, 포워딩 | P1 | |
| UI-05 | 호스트 비어 있을 때 환영 화면 (`viewsWelcome`): 호스트 추가 / ssh config 가져오기 버튼 | P0 | |
| UI-06 | 트리 제목 버튼: 호스트 추가, 빠른 연결, 새로고침, 설정 열기 | P0 | |
| UI-07 | 호스트 우클릭 메뉴: 터미널 열기 / 원격 폴더 열기 / 원격 파일 열기 / 편집 / 복제 / 삭제 / 비밀번호 설정 / 비밀번호 삭제 / 연결 끊기 / 포워딩 추가 | P0 | 나머지 항목은 기능별 우선순위를 따름 |
| UI-08 | 호스트 더블클릭(또는 인라인 버튼) 기본 동작 = 터미널 열기 (설정으로 변경 가능) | P0 | |
| UI-09 | 트리 필터 / 검색 | P2 | |
| UI-10 | 트리에서 끌어서 그룹 이동 (`TreeDragAndDropController`) | P3 | |

### 6.2 명령 팔레트·빠른 연결
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| UI-11 | `SSH: Connect…` QuickPick: 최근 접속 → 전체 호스트 → 입력값으로 빠른 연결 | P0 | core 최근 프로필 |
| UI-12 | 빠른 연결 문자열 파싱 `user@host:port`, `[ipv6]:port`, 사용자명에 `@` 포함 | P0 | `profiles.ts` quickConnect (그대로 이식) |
| UI-13 | 최근 접속 목록 `globalState` 저장 | P1 | 원본은 localStorage |
| UI-14 | 전체 명령 등록 (6.6 명령 목록) | P0 | |

### 6.3 호스트 편집
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| UI-15 | 호스트 추가 입력 단계: 이름 → 호스트 → 포트 → 사용자 → 인증 방식 → (키 선택 / 비밀번호 저장) | P0 | `createQuickPick` / `createInputBox` 다단계 |
| UI-16 | 호스트 편집: 수정할 항목 선택 QuickPick → 해당 입력창 | P1 | |
| UI-17 | "settings.json에서 편집" — 해당 호스트 위치로 이동 | P0 | |
| UI-18 | 개인키 선택: `showOpenDialog` (기본 폴더 `~/.ssh`) | P0 | |
| UI-19 | 점프호스트 선택 QuickPick (자기 자신과 순환 참조 제외) | P1 | |
| UI-20 | Webview 편집기: Tabby 탭 구성 재현 (일반 / 포트 / 고급 / 알고리즘 / 로그인 스크립트 / 입력) | P2 | `sshProfileSettings.component.pug` |
| UI-21 | Webview 편집기 VS Code 테마 색 적용, 키보드 접근성 | P2 | |

### 6.4 인증·확인 입력창
| ID | 작업 | 우선 | 출처 / 비고 |
|---|---|---|---|
| UI-22 | 사용자명 입력창 | P0 | PromptModal |
| UI-23 | 비밀번호 입력창 (password 모드) + "기억하기" 토글 버튼 | P0 | PromptModal showRememberCheckbox |
| UI-24 | 키 암호 입력창 + "기억하기" | P0 | |
| UI-25 | keyboard-interactive 입력창: 프롬프트별, `echo=false`면 password 모드, 이전 / 다음 | P1 | `keyboardInteractiveAuthPanel.component.ts` |
| UI-26 | 인증 입력창이 `ignoreFocusOut: true`로 떠 있게 (다른 곳 클릭해도 닫히지 않음) | P0 | |
| UI-27 | 입력 취소 시 다음 인증 방법으로 넘어가거나 연결 중단 (원본 동작과 동일하게) | P0 | |
| UI-28 | 여러 연결이 동시에 입력창을 요청할 때 순서대로 표시 (큐) | P1 | 점프호스트 + 대상 동시 인증 |
| UI-29 | 입력창 제목에 어떤 호스트인지 표시 | P0 | |
| UI-30 | 호스트키 확인 모달: 지문, 알고리즘, 처음 / 변경됨 구분 | P0 | `hostKeyPromptModal.component.ts` |

### 6.5 상태·알림
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| UI-31 | 연결 중 진행 표시 (`withProgress`, 취소 가능) | P0 | 원본: 스피너 |
| UI-32 | 오류 알림 + "로그 보기" / "다시 시도" 버튼 | P0 | |
| UI-33 | 상태 표시줄: 연결된 호스트 수, 클릭 시 연결 목록 | P2 | |
| UI-34 | SFTP 전송 진행률 (다운로드 / 업로드, 취소) | P1 | 원본: FileTransfer |
| UI-35 | 연결이 끊긴 원격 폴더가 열려 있을 때 안내 + 재연결 버튼 | P1 | |
| UI-36 | 원격 폴더가 열린 상태에서 연결 끊기 시 확인 | P2 | |

### 6.6 명령 목록·단축키·메뉴
| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| UI-37 | 명령 등록 (아래 표) | P0 | |
| UI-38 | `contributes.keybindings` 기본 단축키는 최소한만 (`connect`만), `args`로 특정 호스트 연결 지원 | P1 | 원본: profile-selectors |
| UI-39 | `menus` 등록: `view/title`, `view/item/context`, `explorer/context` (`resourceScheme == sftp`), `terminal/title/context`, `commandPalette` 숨김 조건 | P0 | |
| UI-40 | 새 그룹·그룹 삭제: 호스트 없이 빈 그룹을 만들어 두기 (`dari.hostGroups`, 호스트가 들어가면 빠짐), 하위 그룹·호스트 옆에 만들기, 그룹 삭제 시 호스트·하위 그룹은 한 단계 위로. 이름 바꾸기·그룹으로 이동·끌기도 빈 그룹을 앎 | P2 | 사용자 요청 (목록 밖) |
| UI-41 | 접속 정보 뷰: 호스트 목록에서 호스트를 선택하면 (클릭·방향키) 오른쪽 보조 사이드바에 접속에 필요한 정보 (이름, 주소·포트, 프로토콜, 사용자, 인증 방식·키·에이전트·인증 프로필, 그룹, 저장된 비밀번호는 눈 버튼). 읽기 전용, 복사 버튼, 나머지는 호스트 편집. VS Code 1.106 미만은 호스트 목록 아래 | P2 | 사용자 요청 (목록 밖) |
| UI-42 | 호스트 편집의 점프 호스트를 경유 목록으로: 줄마다 내 호스트를 고르거나 (자기 자신·FTP 호스트 제외, settings 호스트는 id 로 저장) 주소를 직접 입력, 순서 바꾸기·지우기. 빈 줄은 저장할 때 버림. 겹치던 "호스트 편집 (목록)…" (`dari.editHostQuick`) 은 없앰 | P2 | 사용자 요청 (목록 밖) |

**명령 목록 (초안)**

| 명령 id | 이름 | 우선 |
|---|---|---|
| `dari.connect` | SSH: 연결… (터미널 열기) | P0 |
| `dari.addHost` | SSH: 호스트 추가 | P0 |
| `dari.editHost` | SSH: 호스트 편집 | P1 |
| `dari.editHostJson` | SSH: settings.json에서 편집 | P0 |
| `dari.duplicateHost` | SSH: 호스트 복제 | P1 |
| `dari.deleteHost` | SSH: 호스트 삭제 | P0 |
| `dari.openRemoteFolder` | SSH: 원격 폴더 열기 | P0 |
| `dari.openRemoteFile` | SSH: 원격 파일 열기 | P0 |
| `dari.newTerminal` | SSH: 같은 호스트에 터미널 추가 | P0 |
| `dari.disconnect` | SSH: 연결 끊기 | P0 |
| `dari.disconnectAll` | SSH: 모든 연결 끊기 | P1 |
| `dari.reconnect` | SSH: 다시 연결 | P1 |
| `dari.setPassword` / `dari.forgetPassword` | SSH: 비밀번호 저장 / 삭제 | P1 |
| `dari.forgetAllSecrets` | SSH: 저장된 모든 비밀번호·키 암호 삭제 | P1 |
| `dari.addForward` / `dari.stopForward` | SSH: 포트 포워딩 추가 / 중지 | P1 |
| `dari.importSshConfig` | SSH: ~/.ssh/config 가져오기 | P1 |
| `dari.importTabby` | SSH: Tabby에서 가져오기 | P2 |
| `dari.importInventory` | SSH: Ansible 인벤토리 / CSV에서 호스트 가져오기 | P2 |
| `dari.download` / `dari.upload` | SFTP: 다운로드 / 업로드 | P1 |
| `dari.chmod` | SFTP: 권한 변경 | P1 |
| `dari.copyRemotePath` | SFTP: 원격 경로 복사 | P1 |
| `dari.openTerminalHere` | SFTP: 여기서 터미널 열기 | P1 |
| `dari.revealCwd` | SSH: 현재 터미널 경로를 탐색기에 열기 | P1 |
| `dari.searchRemote` | SFTP: 서버에서 텍스트 검색 | P2 |
| `dari.showLog` | SSH: 로그 보기 | P0 |
| `dari.refresh` | SSH: 호스트 목록 새로고침 | P0 |

## 7. 보안 (SEC)

| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| SEC-01 | 호스트·에이전트·proxyCommand 관련 설정은 `scope: "application"` — 작업 영역 설정에서 읽지 않음 | P0 | 악성 저장소의 명령 실행 방지 |
| SEC-02 | 비밀번호·키 암호는 SecretStorage에만. settings.json에 `password` 필드가 있으면 경고 후 SecretStorage로 옮기기 제안 | P0 | Tabby는 평문 `password` 필드를 허용했음 |
| SEC-03 | 로그·오류 메시지에서 비밀번호·키 암호·키 내용 마스킹 | P0 | |
| SEC-04 | URI·최근 목록·창 제목에 비밀정보 넣지 않음 | P0 | SFTP-02 |
| SEC-05 | 호스트키 변경 시 기본 거부 (CONN-13) | P0 | |
| SEC-06 | 신뢰하지 않는 작업 영역 동작 (`capabilities.untrustedWorkspaces`) 정의 | P0 | |
| SEC-07 | 원격 경로 명령 생성 시(`cd`, `grep`, `find`, `cp`) 셸 이스케이프 | P0 | shell.ts의 `'\\''` 처리 방식 |
| SEC-08 | ProxyCommand 실행 전 처음 한 번 확인 (실행될 명령 표시) | P1 | |
| SEC-09 | 포워딩 바인드 주소 기본 127.0.0.1 (FWD-12) | P1 | |
| SEC-10 | 에이전트 포워딩은 프로필에서 명시적으로 켠 경우만, 요청하지 않은 에이전트 채널 거부 | P1 | |
| SEC-11 | 키 파일 내용을 메모리에 오래 두지 않기 (인증 후 참조 해제) | P2 | |
| SEC-12 | 의존성 취약점 점검 (`npm audit`, CI) | P1 | |
| SEC-13 | 사용자 키 관리: 이 PC 의 키 쌍 목록 (종류·크기·지문·주석·암호화·저장된 암호·쓰는 호스트), 만들기·가져오기·공개 키 복사/내보내기·암호 변경·삭제 | P2 | Xshell User Key Manager |
| SEC-14 | 호스트 편집기의 비밀번호 칸: 저장 여부만 보이고 가려져 있음, 눈 아이콘을 눌러야 SecretStorage 에서 읽어 평문으로 표시, 입력해 저장하면 바꾸기, 비우고 저장하면 (확인 후) 삭제 | P2 | 사용자 요청. 값은 init 메시지·폼 상태에 넣지 않음 |

## 8. 다국어·문서 (DOC)

| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| DOC-01 | `package.nls.json` (영어) / `package.nls.ko.json` (한국어) — 명령·설정 설명 | P1 | |
| DOC-02 | 코드 메시지 `vscode.l10n.t()` + `l10n/bundle.l10n.ko.json` | P1 | |
| DOC-03 | README: 기능, 서버 설치 불필요 설명, 빠른 시작, 스크린샷 | P0 | |
| DOC-04 | 설정 예시 (`settings.json` 호스트 예시, 점프호스트, 포워딩) | P0 | |
| DOC-05 | 제한 사항 문서 (Git 탭 미동작, 언어 기능 제한, 검색 속도, SFTP 없는 서버) | P0 | |
| DOC-06 | 셸 현재 디렉터리 보고(OSC 7) 설정 방법 안내 (bash/zsh/fish) | P1 | Tabby 위키 대응 |
| DOC-07 | CHANGELOG | P1 | |
| DOC-08 | Tabby에서 옮겨오는 방법 | P2 | |
| DOC-09 | 기여·개발 가이드 (빌드, 테스트 서버 실행) | P2 | |

## 9. 테스트 (TEST)

### 9.1 단위 테스트
| ID | 대상 | 우선 |
|---|---|---|
| TEST-01 | 빠른 연결 문자열 파싱 (IPv6, `@` 포함 사용자명, 포트 생략) | P0 |
| TEST-02 | 인증 방법 선택 / partial success (`authMethodSelection`) | P0 |
| TEST-03 | 프로필 기본값 병합, 경로 치환(`~` `%h` `%r`) | P0 |
| TEST-04 | `~/.ssh/config` 파싱 (Include, 와일드카드, 포워딩, ProxyJump) | P1 |
| TEST-05 | known_hosts 파싱·해시 매칭·쓰기 | P0 |
| TEST-06 | 로그인 스크립트 처리 | P1 |
| TEST-07 | Backspace 변환, UTF-8 경계 분할 디코딩 (한글·이모지) | P0 |
| TEST-08 | 셸 이스케이프 (따옴표·공백·특수문자 경로) | P0 |
| TEST-09 | SFTP 오류 코드 → FileSystemError 변환 | P1 |
| TEST-10 | Tabby config.yaml 변환 | P2 |

### 9.2 통합 테스트 (Docker OpenSSH 서버)
| ID | 시나리오 | 우선 |
|---|---|---|
| TEST-11 | 테스트용 SSH 서버 컨테이너 구성 (비밀번호 / 키 / 암호 걸린 키 / keyboard-interactive / 2단계 인증 계정) | P0 |
| TEST-12 | 인증 방식별 접속 성공·실패 | P0 |
| TEST-13 | 점프호스트 (컨테이너 2개, 다단 점프) | P1 |
| TEST-14 | SFTP 읽기·쓰기·이름 변경·삭제·권한 유지·심볼릭 링크 | P1 |
| TEST-15 | 포워딩 Local / Remote / Dynamic | P1 |
| TEST-16 | 연결 끊김·재연결 (컨테이너 재시작) | P1 |

### 9.3 E2E·수동
| ID | 작업 | 우선 |
|---|---|---|
| TEST-17 | `@vscode/test-electron` E2E: 확장 활성화, 명령 등록, sftp:// 파일 열기·저장 | P1 |
| TEST-18 | 수동 테스트 체크리스트 (Windows / macOS / Linux, OpenSSH 버전, Pageant, 한글 파일명, 큰 파일) | P1 |

## 10. 빌드·패키징·배포 (PKG)

| ID | 작업 | 우선 | 비고 |
|---|---|---|---|
| PKG-01 | `npm run build` / `watch` / `package` 스크립트 | P0 | |
| PKG-02 | `.vscodeignore` (소스·테스트 제외, 번들만 포함) | P0 | |
| PKG-03 | `vsce package`로 단일 VSIX (전 플랫폼 공통) | P0 | ssh2 순수 JS라 가능 |
| PKG-04 | VSIX 크기·활성화 시간 점검 | P1 | |
| PKG-05 | GitHub Actions: lint → 단위 테스트 → 통합 테스트(Docker) → VSIX 빌드 | P1 | |
| PKG-06 | 버전 규칙 (SemVer), 태그 시 자동 릴리스 | P2 | |
| PKG-07 | Marketplace publisher 생성·게시 | P2 | 게시 여부는 사용자 결정 |
| PKG-08 | Open VSX 게시 (VSCodium·Cursor 등 호환 에디터) | P3 | |
| PKG-09 | 사내 배포만 할 경우: VSIX 직접 설치 안내 | P1 | |
| PKG-10 | 라이선스 결정 + Tabby MIT 고지 포함 | P1 | BASE-11 |
| PKG-11 | 원격 측정(telemetry) 없음 명시 | P1 | |
| PKG-12 | 웹 VS Code 미지원 명시 (`browser` 진입점 없음) | P1 | |

## 10-1. AI 에이전트 연동 (AI)

GitHub 마일스톤 "Agent integration (MCP) — phase 1 / phase 2", 라벨 `agent`.

| ID | 항목 | 우선순위 | 비고 |
|---|---|---|---|
| AI-01 | 로컬 MCP 서버 (127.0.0.1, 토큰, Host·Origin 검사, 연결 설정 복사, Copilot 자동 등록, 감사 기록) | P2 | #8, 사용자 요청 |
| AI-02 | 호스트 허용 목록 (읽기 전용 / 묻기 / 허용) 과 승인 창, 위험한 명령은 항상 물음 | P2 | #9 |
| AI-03 | 읽기 도구: 호스트 목록, 서버 상태, 폴더·파일, 로그 | P2 | #10 |
| AI-04 | 명령 실행·파일 쓰기 도구 (승인 필요, 쓰기는 diff) | P2 | #11 |
| AI-05 | 통합·E2E·문서 | P2 | #12 |
| AI-06 | 포트 포워딩 도구 | P3 | #13, 2단계 |
| AI-07 | 서비스·Docker 도구 | P3 | #14, 2단계 |
| AI-08 | 열린 터미널 읽기 (공유한 터미널만) | P3 | #15, 2단계 |
| AI-09 | 에이전트 활동 화면 (작업 중인 SSH 터미널에 한 줄 알림 + 활동 터미널) | P2 | #16, 사용자 요청 |
| AI-10 | 상태 표시줄에서 에이전트 서버 켜기·끄기, 토큰·포트 유지, 새 토큰, VS Code 와 함께 켜기 | P2 | 사용자 요청 |

## 10-2. GMTerminal 연동 (DARI)

GMTerminal (사용자의 SSH 배스천·PAM 서버, 별도 저장소) 과 함께 쓰는 편의 기능. 연동 없이도 GMTerminal 은 일반 SSH 서버로 쓸 수 있음 (호스트 user = `alice#root#<자산ID>`). 서버에는 아무것도 설치하지 않음.

| ID | 항목 | 우선순위 | 비고 |
|---|---|---|---|
| DARI-01 | GMTerminal 공급자: 서버 등록 (주소, API 토큰은 SecretStorage), self API (`GET /api/v1/self/assets`) 로 자산 트리 (그룹 → 자산 → 계정), 401·만료 토큰·연결 불가·TLS 오류를 트리에 표시 | P2 | GMTerminal M2-24, 사용자 요청 |
| DARI-02 | 자산 접속: `GET /api/v1/self/connect` 의 배스천과 셀렉터 user (`user#account#assetId`) 로 터미널·`sftp://`·포트 포워딩 (규칙이 허용할 때). `self.connect` 토큰이면 로그인마다 일회용 연결 토큰을 비밀번호로, 아니면 keyboard-interactive. 배스천 호스트 키는 API 가 알려 준 키로 확인. 호스트 목록에는 넣지 않는 임시 호스트 | P2 | GMTerminal M1-15, M3-13, M3-18 |
| DARI-03 | 접속 프로그램 알리기: SSH 버전 문자열 `SSH-2.0-Dari_<버전>` (SFTP 를 포함한 모든 채널), 터미널·명령 채널에 `GMT_CLIENT=dari/<버전>` (답을 기다리지 않는 env 요청이라 받지 않는 서버에서도 채널은 열림). 버전은 package.json 하나에서. 설정 `dari.sendClientName` (기본 켜짐) | P2 | GMTerminal M2-23 (감사 로그의 클라이언트 이름) |
| DARI-04 | URI 핸들러 `vscode://kopensource.dari-ssh/connect?server=&asset=&account=`: 비밀 값이 든 링크 거부, 모르는 서버는 주소를 보여 주고 사용자가 원할 때만 등록, 접속 전 매번 확인 | P2 | GMTerminal M3-21 과 짝 |
| DARI-05 | 키보드 대화형 안내문의 http(s) 링크를 입력창 오른쪽 위 버튼으로 열기 (전체 주소와 호스트를 먼저 보여 주고 확인, 복사도 가능). 입력창은 그대로라 브라우저에서 승인한 뒤 Enter. 어느 서버의 안내문이든 같음. 사용자가 답하는 동안은 연결 시간 제한 (`readyTimeout`) 을 세지 않음 | P2 | GMTerminal M2-07·M2-18·AUTH-016 (브라우저 승인) |

---

## 11. 제외 목록 — 옮기지 않는 Tabby 기능

빠뜨린 것이 아니라 **일부러 제외한 항목**입니다.

| Tabby 기능 | 출처 | 제외 이유 |
|---|---|---|
| 창·탭 모양 (dock, frame, opacity, vibrancy, 탭 위치, 사용자 CSS) | core configDefaults | VS Code가 담당 |
| 터미널 모양 (폰트, 커서, 색 테마, 스크롤백, 붙여넣기 경고 등) | `term/config.ts` | VS Code `terminal.integrated.*` 사용 |
| 프로필별 터미널 색 테마 | `terminalColorScheme` | VS Code가 터미널별 색 테마를 지원하지 않음 → 탭 아이콘·색으로 대체 |
| xterm 프론트엔드, WebGL, 리거처, 이미지(sixel) | `term/frontends/` | VS Code 터미널 내장 |
| 화면 분할 (split pane), 창 레이아웃 저장 | core tabContextMenu | VS Code 터미널 분할 기능 사용 |
| 탭 이름 변경, 고정, 색 지정 | core tabContextMenu | VS Code 터미널 탭 기능 사용 |
| Vault (마스터 암호 암호화 저장소) | core `vault.service.ts` | SecretStorage(OS 키체인)로 대체 |
| WinSCP 연동 | `ssh/services/ssh.service.ts` | VS Code 탐색기가 SFTP 역할 |
| SFTP 패널 UI, 삭제·새 폴더 모달 | `ssh/components/sftp*` | VS Code 탐색기 기본 기능 |
| 로컬로 받아 편집 후 변경 감지해서 다시 올리기 | `electron/sftpContextMenu.ts` | FileSystemProvider가 에디터에서 직접 편집하므로 불필요 |
| 닫기 경고 (`warnOnClose`) | ssh config | VS Code API로 터미널 닫기를 취소할 수 없음 |
| 자동 업데이트, 사용 통계, 시작 화면, 트레이, 전역 단축키 | core | Marketplace·VS Code가 담당 |
| 플러그인 매니저 | `tabby-plugin-manager` | 해당 없음 |
| 로컬 셸, 시리얼, 텔넷 | `tabby-local`, `tabby-serial`, `tabby-telnet` | 범위 밖 (SSH 전용) |
| 링크 감지 | `tabby-linkifier` | VS Code 터미널 내장 |
| 웹 버전 | `tabby-web` | 브라우저에서는 TCP 연결 불가 |

### 보류 (P3, 요청 시 검토)

| Tabby 기능 | 출처 | 보류 이유 |
|---|---|---|
| ~~ZModem 파일 전송 (`rz`/`sz`)~~ | `term/features/zmodem.ts` | 완료 — 부록 "ZModem 파일 전송" |
| 스트림 처리 (hex 출력, readline 입력 모드, 줄바꿈 변환) | `term/middleware/streamProcessing.ts` | 주로 시리얼용 |
| ~~활동 / 완료 알림~~ | core tabContextMenu | 완료 — 부록 "보고 있지 않은 터미널 알림" |
| 디버그 상태 저장·불러오기 | `term/features/debug.ts` | 개발용 |

## 12. 검증 필요 항목 (개발 초기에 확인)

| ID | 확인할 것 | 영향 받는 항목 |
|---|---|---|
| V-01 | ssh2가 지원하는 알고리즘 목록 vs Tabby 기본 목록 (`mlkem768x25519-sha256`, `kex-strict-*` 등) | CONN-09 |
| V-02 | ssh2의 Windows OpenSSH 에이전트(named pipe)·Pageant 지원 방식 | CONN-26 |
| V-03 | ssh2 개인키 형식 지원 (PPK v3, 암호 걸린 OpenSSH ed25519) | CONN-23 |
| V-04 | Pseudoterminal에서 연결 전 입력·초기 크기 전달 시점 | TERM-05, TERM-06 |
| V-05 | `engines.vscode` 최소 버전에서 필요한 API(QuickInputButton 토글, `onDidChangeName` 등) 사용 가능 여부 | BASE-02 |
| V-06 | 탐색기 끌어 놓기 업로드가 FileSystemProvider만으로 동작하는지 | SFTP-26 |
| V-07 | 큰 파일(수백 MB) readFile 메모리·속도 한계 | SFTP-20 |
| V-08 | 창 다시 로드 후 `sftp://` 탭 복원 시 활성화 순서·인증창 동작 | SFTP-15, BASE-06 |
| V-09 | 언어 확장(Python, TS 등)이 `sftp://` 문서에서 어디까지 동작하는지 | DOC-05 |
| V-10 | Dynamic 포워딩용 SOCKS 서버 패키지 선택 (`@luminati-io/socksv5` 유지 여부) | FWD-04 |

---

## 부록: MVP(P0) 완료 기준

1. 사이드바에서 호스트를 추가하고 (입력 단계 또는 settings.json), `~/.ssh/config` 호스트도 목록에 보인다.
2. 비밀번호·개인키(암호 포함)로 접속하고, 비밀번호·키 암호를 저장하면 다음 접속 때 다시 묻지 않는다.
3. 처음 접속하는 서버는 호스트키를 확인받고, 키가 바뀐 서버는 접속을 막는다.
4. VS Code 터미널에서 원격 셸이 동작한다 (한글 정상 출력, 창 크기 변경 반영, 같은 연결로 터미널 추가).
5. "원격 폴더 열기"로 탐색기에 서버 폴더가 보이고, 파일을 VS Code 에디터로 열어 수정·저장할 수 있다 (권한 유지, 안전한 저장).
6. 서버에는 아무것도 설치하지 않는다.

---

## 부록: MVP(0.1.0) 진행 현황 — 2026-11-14

코드: `vscode-ssh-tool/` · 패키지: `vscode-ssh-tool-0.1.0.vsix`

**완료한 P0:** BASE-02~09, DATA-01~03·05~07·10·11·13·18~20·22, CONN-01·07·08·10~14·16~22·28~30·32, TERM-01~09·12·19, SFTP-01~10·13·15·23·24, UI-01~08·11·12·14·15·17·18·22~24·26·27·29~31·37·39, SEC-01~07, DOC-03~05, TEST-01~03·05·07·08·11·12, PKG-01~03

**P0 이외에 함께 넣은 것:** CONN-15·24·25·26·27(에이전트·OTP·2단계 인증), DATA-08 일부·09·21, TERM-10·11·13 일부(종료 후 Enter로 다시 연결, `exit` 시 자동 닫기, 시작 경로 `cd`), SFTP-12·16, UI-25·28, TEST-04·17, BASE-11, PKG-10·11

**남은 P0:**
- BASE-01 확장 이름·접두어 확정 (현재 임시 `sshTool`, publisher `hyeonpark0`)
- UI-32 오류 알림의 "다시 시도" 버튼 (현재 "로그 보기"만)

**테스트:** 단위 45 + 통합 25 (내장 ssh2 SSH/SFTP 서버) + E2E 6 (설치된 VS Code 1.146에서 실행, 개발·배포 빌드 모두 통과)

**자동 테스트로 확인하지 못한 것 (수동 확인 필요):**
- 실제 OpenSSH 서버와의 접속 (테스트 서버는 ssh2 구현)
- 입력창·호스트 키 확인 창 등 사람이 조작하는 화면 (E2E는 키 인증 + 호스트 키 확인 끔으로 우회)
- 사이드바 트리 표시, `~/.ssh/config` 호스트 표시
- Windows OpenSSH 에이전트 / Pageant

## 부록: 0.2.0 진행 현황 — 2026-11-14

**완료:** UI-32(다시 시도, 남은 P0), CONN-02·03·04, FWD-01~13 (FWD-09 제외), SFTP-18·20·27~31, TERM-14·16·17·18·20~22, UI-13·16·19·38, DATA-24, SEC-08·09

**남은 P0:** BASE-01 확장 이름·접두어 확정 (현재 임시 `sshTool`)

**남은 P1 (다음 후보):** CONN-05·06 SOCKS/HTTP 프록시 경유, CONN-33 자동 재연결, CONN-34 에이전트 포워딩(SEC-10 포함), DATA-23 `Include`, SFTP-11 서버 안 복사, SFTP-17 캐시, SFTP-19 저장 충돌(VS Code 기본 동작 확인 필요), SFTP-22 동시 요청 제한, TERM-10 세션 종료 동작 설정, UI-20 Webview 편집기, DOC-01·02 영어/한국어 분리, PKG-05 CI

**테스트:** 단위 65 + 통합 42 (점프 호스트·ProxyCommand·포워딩 포함) + E2E 9 (VS Code 1.146, 배포 빌드)

**자동 테스트로 확인하지 못한 것:** 실제 OpenSSH 서버·bastion, 포워딩 추가·호스트 편집 입력 화면, 다운로드/업로드/chmod 대화 상자, 터미널 `+` 메뉴의 SSH 항목, 큰 파일 확인 창

## 부록: 0.3.0 진행 현황 — 2026-11-14

**완료:** CONN-05·06 (SOCKS5/HTTP 프록시), CONN-33 + TERM-10 (세션 종료 동작·자동 재연결), CONN-34 + SEC-10 (에이전트 포워딩), DATA-23 (`Include`), SFTP-22 (동시 요청 16개 제한), SFTP-19 (저장 충돌 — VS Code 기본 동작으로 충족, E2E 확인)

**확인한 사실:** SFTP-11 서버 안 복사는 VS Code가 읽기+쓰기로 대신 처리 (별도 구현 불필요). 프록시 소켓은 핸드셰이크 뒤 `pause()` 해서 넘겨야 SSH 배너가 유실되지 않음 (통합 테스트에서 발견).

**남은 P0:** BASE-01 확장 이름·접두어 확정

**남은 P1:** SFTP-17 stat 캐시, UI-20 Webview 호스트 편집기(P2), DOC-01·02 영어/한국어 분리, PKG-05 CI (git 저장소 필요), TERM-24 X11, TERM-25 sudo 자동 입력, SFTP-33·34 서버 검색

**테스트:** 단위 + 통합 133 · Docker 6 시나리오 (점프 호스트 5 + OpenSSH SOCKS5) · E2E 11

**수동 확인 목록:** [manual-test-checklist.md](manual-test-checklist.md)

## 부록: 0.4.0 진행 현황 — 2026-11-14

**완료:** BASE-01 (이름 **Dari SSH**, 확장 id `hyeonpark0.dari-ssh`, 설정 접두어 `dari.`, 이전 `sshTool.*` 사용자 설정 자동 이전), PKG-05 (GitHub Actions CI: lint·typecheck·단위·통합 테스트, Ubuntu + Windows), 커밋 규칙 (Conventional Commits, [CONTRIBUTING.md](../CONTRIBUTING.md))

**남은 P0:** 없음

**남은 P1:** SFTP-17 stat 캐시, UI-20 Webview 호스트 편집기(P2), DOC-01·02 영어/한국어 분리, TERM-24 X11, TERM-25 sudo 자동 입력, SFTP-33·34 서버 검색

## 부록: 0.5.0 진행 현황 — 2026-11-14

**완료:** SFTP-33·34 (서버 텍스트·파일 이름 검색, `find` + `grep` — GNU/BusyBox, `-I` 지원 여부 자동 판별), SFTP-14 (읽기 전용: `id -u; id -G` + 소유자·그룹·권한 비트), SFTP-17 + DATA-16 일부 (stat·목록 캐시 `dari.sftp.cacheSeconds`, 열린 파일은 캐시 안 씀), UI-33 (상태 표시줄 연결 목록), DATA-14 (`dari.recentHostsCount`), SEC-12 (CI `npm audit`)

**확인한 사실:** BusyBox grep 은 `-I` 를 오류 없이 무시하고 `--exclude-dir` 이 없음 → 제외는 `find -prune` 으로. 셸이 fish 등이어도 되도록 `sh -c` 로 감쌈. ssh2 서버 쪽 채널은 클라이언트가 닫으면 'close' 가 아니라 'end'/'eof' 를 먼저 받음 (테스트 서버)

**테스트:** 단위 + 통합 185 · Docker 7 시나리오 (7: 실제 BusyBox 서버에서 검색 4가지·파일 이름·읽기 전용 판단) · E2E 13

**남은 P1:** DOC-01·02 영어/한국어 분리, SFTP-25 원격 경로 탐색 QuickPick, UI-35 끊긴 원격 폴더 안내·재연결, DATA-04 `hostDefaults`, SFTP-32 탭 제목에 호스트 이름, PKG-04 크기·활성화 시간 점검

**남은 P2~P3:** UI-20·21 Webview 호스트 편집기, TERM-24 X11, TERM-25 sudo 비밀번호 제안, TERM-26 창 다시 로드 후 터미널 다시 연결 제안, SFTP-35 SFTP 없는 서버

## 부록: 0.6.0 진행 현황 — 2026-11-14

**완료:** DOC-01 (`package.nls.json` 영어 / `package.nls.ko.json` 한국어, 89개), DOC-02 (코드 메시지 378개를 `t()` + `l10n/bundle.l10n.ko.json`), 영어 README (Marketplace), 번역 검사 테스트

**설계:** `src/core/l10n.ts` 의 `t()` 는 vscode 를 import 하지 않음 → 핵심 모듈을 Node 단위 테스트에서 그대로 실행 (번역기 없으면 영어). 활성화 직후 `vscode.l10n.t` 를 연결. 모듈 로드 시점에 t() 를 부르지 않도록 상수 표를 함수로 바꿈 (AUTH_LABELS → authLabels() 등)

**확인한 사실:** `--locale ko` 만으로는 한국어가 되지 않음 — VS Code에 한국어 언어 팩이 있어야 `vscode.env.language` 가 ko 가 되고 확장 번역도 적용됨

**남은 P1:** SFTP-25 원격 경로 탐색 QuickPick, UI-35 끊긴 원격 폴더 안내·재연결, DATA-04 `hostDefaults`, SFTP-32 탭 제목에 호스트 이름, PKG-04 크기·활성화 시간 점검

## 부록: 0.7.0 진행 현황 — 2026-11-15

**완료:** SFTP-25 (원격 경로 탐색 QuickPick: 폴더·파일 모드, 경로 입력 이동), UI-35 (연결 끊김 알림·다시 연결, 종료 시 제외), DATA-04 (`dari.hostDefaults`, 내 호스트에만), SFTP-32 일부 (읽기 쉬운 새 호스트 id + `resourceLabelFormatters` `id:/경로`), PKG-04 (활성화 약 33ms, 번들 455KB, VSIX 약 175KB)

**확인한 사실:** `resourceLabelFormatters` 는 제안 API가 아니지만 라벨이 `${authority}` 고정 템플릿이라 호스트 **이름**은 넣을 수 없음 → 새 호스트 id 를 이름 기반으로 만들어 대신함 (기존 호스트 id 는 그대로)

**남은 것 (P2~P3):** UI-20·21 Webview 호스트 편집기, TERM-24 X11, TERM-25 sudo 비밀번호 제안, TERM-26 창 다시 로드 후 터미널 다시 연결 제안, SFTP-35 SFTP 없는 서버, FWD-09 포트 사용 중일 때 다른 포트 제안, TERM-15 마지막 경로 기억, TERM-23 빠른 연결 터미널을 호스트로 저장

## 부록: 0.8.0 진행 현황 — 2026-11-15

**완료:** TERM-25 (sudo 비밀번호 제안 — 자동 입력 아님, 입력·출력이 생기면 무효, 거부되면 재제안 안 함), TERM-26 (다시 로드 후 SSH 터미널 다시 열기, 같은 폴더), TERM-15 (`rememberCwd`), TERM-23 (빠른 연결 터미널 → 호스트로 저장)

**설계:** pty 는 사건만 알림(`setTerminalHooks`: sudo 프롬프트, 셸 열림, 경로 변경), 묻고 저장하는 일은 `ui/terminalSession.ts`. 닫힌 터미널은 2초 뒤에 목록에서 지움 → 창을 다시 로드할 때(확장 호스트가 먼저 종료) 목록이 남음

**확인한 사실:** Alpine 의 sudo 1.9.15 프롬프트는 `[sudo] password for subroot: ` — Docker 시나리오 8에서 실제 감지·입력 확인

**남은 것 (P2~P3):** UI-20·21 Webview 호스트 편집기, TERM-24 X11, SFTP-35 SFTP 없는 서버, FWD-09 포트 사용 중일 때 다른 포트 제안

## 부록: 0.9.0 진행 현황 — 2026-11-15

**완료:** UI-20·21 (Webview 호스트 편집기: 탭 5개, 테마 색, 키보드·스크린 리더 속성, 항목별 오류), FWD-09 (사용 중 포트 → 다음 빈 포트 제안)

**설계:** 화면(media/hostEditor.js)은 받은 레이아웃만 그리고, 변환·검증·저장은 `config/hostForm.ts` (단위 테스트) 와 `ui/hostEditor.ts`. CSP: 스크립트는 nonce, 스타일은 webview 출처만

**확인한 사실:** 화면을 모의 데이터로 브라우저에 띄워 확인하다가 두 가지 버그를 찾음 — 조건식의 `0`·`null` 이 글자로 찍힘, 표의 행 배열이 한 단계만 펼쳐져 `[object HTMLTableRowElement]` 로 보임 (둘 다 수정)

**남은 것 (P3):** TERM-24 X11, SFTP-35 SFTP 없는 서버

## 부록: 0.10.0 진행 현황 — 2026-11-15

**완료:** TERM-24 + DATA-15 (X11 포워딩, `dari.x11Display`)

**설계:** OpenSSH 의 가짜 쿠키 방식 — 서버에는 임의 16바이트 쿠키, 원격 X 클라이언트의 접속 설정 패킷에서 그 쿠키를 확인한 뒤 `xauth list` 의 진짜 쿠키로 바꿈(없으면 인증 항목을 비움). 바이트 순서(B/l)·패딩 처리, 쪼개진 패킷 처리 (`ssh/x11.ts`, 단위 테스트)

**확인한 사실:** ssh2 서버는 x11-req 의 쿠키를 hex 문자열 그대로(Buffer) 넘김 — 테스트 서버에서 바이트로 잘못 읽어 처음에 실패했고, 확장 코드 문제가 아니었음. 실제 OpenSSH(Alpine, xauth)에서 서버 DISPLAY=localhost:10.0, xdpyinfo 의 접속이 이 PC 의 가짜 X 서버에 진짜 쿠키로 도착 (Docker 시나리오 9)

**남은 것 (P3):** SFTP-35 SFTP 없는 서버

## 부록: 0.11.0 진행 현황 — 2026-11-15

**완료:** SFTP-35 (SFTP 없는 서버: 셸 명령 방식). 개발 목록의 모든 항목 완료

**설계:** 파일 작업을 `RemoteFs` 인터페이스로 묶고 `SftpRemoteFs` / `ShellRemoteFs` 두 구현. SFTP 를 열 수 없고 셸 명령 확인(`stat -c`, `cat`)이 되면 자동 전환, 연결마다 기억. 셸 쪽 오류도 SFTP 상태 코드(없음 2, 권한 3, 이미 있음 11)로 바꿔 같은 오류 처리. `exec` 에 stdin 추가(저장 내용 전송)

**확인한 사실:** 목록은 파일마다 프로세스를 띄우지 않고 `stat -c … * .[!.]* ..?*` 두 번(링크 자신 / 대상)으로 끝냄. 셸 방식 테스트는 로컬 sh(Git Bash 포함)에서도 돌아감 (Windows 는 권한 비트 테스트만 건너뜀). 실제 BusyBox + SFTP 끈 sshd 에서 확인 (Docker 시나리오 10)

## 부록: 0.12.0 진행 현황 — 2026-11-15

**완료:** DATA-25 + TEST-10 + DOC-08 (Tabby에서 가져오기), CONN-09 (알고리즘), CONN-23 (PPK v2 확인 테스트), UI-36 (원격 폴더가 열린 채 연결 끊기 확인), DATA-21 (같은 계정을 쓰는 호스트가 있으면 비밀번호 유지), DOC-06 (zsh·fish OSC 7)

**이미 끝났지만 표시하지 않았던 항목:** BASE-10 (.vscode/launch.json), BASE-12 (media/ssh.svg), DATA-09 (그룹 트리), DATA-12 (`agentPath` 로 대체: pageant / 파이프 / 소켓), DATA-17 (출력 채널이 LogOutputChannel 이라 VS Code 의 "Set Log Level" 사용), CONN-31 (`skipBanner`), UI-34 (업로드·다운로드 진행률·취소), DOC-07 (CHANGELOG), DOC-09 (CONTRIBUTING.md), TEST-06 (로그인 스크립트 단위 테스트), TEST-09 (오류 코드 → FileSystemError, E2E), TEST-13 (Docker 다단 점프), TEST-14 (통합 테스트 SFTP), TEST-15 (포워딩 통합 테스트), TEST-18 (수동 테스트 목록), PKG-09·12 (README 설치·제한 사항)

**남은 것:** UI-09 트리 필터 (VS Code 트리의 기본 찾기 Ctrl+Alt+F 로 충분한지 확인), UI-10 끌어서 그룹 이동, SFTP-21·26 (VS Code 기본 동작 확인만), SEC-11, TEST-16 (컨테이너 재시작 재연결), PKG-06 태그 시 GitHub Release, PKG-07·08 Marketplace / Open VSX 게시 (사용자 결정)

## 부록: 0.13.0 진행 현황 — 2026-11-15

**완료:** UI-10 (끌어서 그룹 이동 + 키보드용 "그룹으로 이동" / "그룹 이름 바꾸기")

**설계:** 그룹은 호스트의 `group` 경로로만 존재하므로 이동 = `group` 값 바꾸기 (`config/groupMove.ts`, 단위 테스트). 여러 호스트 변경은 `updateHosts` 로 settings.json 한 번에 씀

## 부록: 0.14.0 진행 현황 — 2026-11-15

**완료:** PKG-06 (태그 → GitHub Release + VSIX + CHANGELOG 노트), TEST-16 (Docker: 서버 재시작 / pause 후 감지·재연결), SFTP-21 (이미지 미리 보기, E2E)

**확인한 사실:** 0.13.0 을 실제로 쓰다가 이전 확장(idevel.vscode-ssh-tool)이 sftp:// 를 먼저 가져가 Dari SSH 시작이 통째로 실패하던 문제를 찾음 → 0.13.1 에서 수정. VS Code 는 확장을 다시 설치하면 완전히 다시 시작해야 반영되고, 숨긴 Activity Bar 아이콘 상태는 확장이 바꿀 수 없음

**남은 것:** UI-09 (VS Code 트리 기본 찾기로 충분한지 사용해 보며 판단), SFTP-26 (OS 에서 끌어다 놓기 업로드 — 수동 확인), SEC-11, PKG-07·08 Marketplace / Open VSX 게시 (계정 필요, 사용자 결정)

## 부록: 0.15.0 진행 현황 — 2026-11-15

**완료:** 키 로그인 설정 (ssh-keygen + ssh-copy-id 대체, 설치 없음), SEC-11

**확인한 사실:** GitHub CI 를 볼 수 없어 node:22 Linux 컨테이너에서 CI 단계를 그대로 돌림 → ① Node 22 의 `node --test <폴더>` 는 폴더를 펼치지 않아 CI 에서 테스트가 하나도 실행되지 않고 실패하던 문제, ② Linux 에서만 나는 ENOTDIR 문제를 찾아 고침. 그 뒤 Linux 에서 테스트 255개·xvfb E2E 17단계 통과. Docker 시나리오 12 (실제 OpenSSH 에 키 등록 후 새 키만으로 로그인)

**남은 것:** UI-09, SFTP-26 (수동 확인), PKG-07·08 (게시, 사용자 결정)

## 부록: 0.16.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** 터미널 출력에서 서버 포트 감지 → 포워딩 제안, 스니펫, 진단 정보 복사

**설계:** 포트 감지·스니펫 자리표시자·진단 보고서는 vscode 없는 모듈(`terminal/portDetect.ts`, `terminal/snippets.ts`, `core/diagnostics.ts`)에서 단위 테스트. 스니펫은 사용자 설정에서만 읽음 (작업 영역이 SSH 터미널에 명령을 넣지 못하게)

## 부록: 0.17.0 진행 현황 — 2026-11-15

**사용자 의견 반영:** "스니펫이 만들기부터 불친절하다, 따로 메뉴가 있으면 좋겠다" → 사이드바 스니펫 목록 + 입력 화면(물어볼 값 미리 보기, 호스트 체크 목록) + 실행할 곳 고르기

**설계:** 호스트 편집 화면의 Webview 페이지를 일반 입력 화면(`media/formEditor.js`)으로 바꿔 함께 씀 — 탭 1개면 탭 줄을 숨김, 위쪽 링크 버튼을 확장이 보냄, 새 항목 종류 `choices`(체크 목록), `placeholders`(미리 보기), `showIf`(조건부 표시)

## 부록: 0.18.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** 여러 호스트에서 명령 실행 (exec, 동시 5개, 결과 문서), 터미널 출력 로그 파일

**설계:** 결과 문서 만들기(`ssh/multiRun.ts`)와 로그 정리(`terminal/terminalLog.ts` — CSI·OSC·DCS 제거, 청크 사이에 걸친 코드 이어 붙이기, CRLF→LF)는 단위 테스트, 로그 파일 저장은 E2E 로 확인

## 부록: 0.19.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** 로컬 폴더 ↔ 서버 폴더 연결 (저장할 때 업로드, 업로드·다운로드·비교) — SFTP 확장을 쓰는 가장 흔한 이유

**설계:** 경로 계산·제외 패턴은 `sync/syncMap.ts` (단위 테스트), 파일 전송은 이 확장의 sftp:// 파일 시스템을 통해 (SFTP 없는 서버의 셸 방식도 그대로). 보안: 연결은 사용자 설정에만 — 작업 영역 설정이면 열어 본 저장소가 내 서버의 아무 경로에 파일을 덮어쓰게 할 수 있음

## 부록: 0.19.1 진행 현황 — 2026-11-15

**사용자 의견 반영:** "탐색기에서 연결된 폴더를 다른 색으로" → FileDecorationProvider (색 + 배지 + 툴팁). 색은 확장이 기여하는 테마 색이라 테마·고대비에 맞고 사용자가 바꿀 수 있음. 연결 폴더 자체만 표시(안의 파일은 그대로), `dari.sync` 가 바뀌면 이전·새 폴더 모두 다시 그림

## 부록: 0.20.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** 서버 상태 패널 (CPU·메모리·디스크·부하·프로세스)

**설계:** 스크립트·파싱·CPU 계산은 `ssh/serverStatus.ts` (단위 테스트). 스크립트는 `sh -s` 의 표준 입력으로 보내 로그인 셸 종류와 무관, `/proc/<pid>/stat` 두 번 읽은 차이로 프로세스 CPU 를 계산(ps 의 %CPU 는 시작 이후 평균이라 쓰지 않음, BusyBox ps 에는 없기도 함). 페이지는 서버 문자열을 textContent 로만 넣음. 패널이 안 보이면 갱신 안 함, 연결이 끊기면 비밀번호를 물을 수 있어 자동으로 다시 연결하지 않고 버튼을 보여 줌

**확인:** 단위 8개, E2E (두 번 측정, 닫으면 멈춤), Docker 시나리오 13 (Alpine BusyBox 실제 sshd)

## 부록: 0.21.0 진행 현황 — 2026-11-15

**사용자 의견 반영:** "상태 표시줄에 지금 선택한 서버의 상태가 보이면 좋겠다" (오른쪽 사이드바 대신) → 상태 표시줄 항목

**설계:** 지금 서버 = 활성 SSH 터미널 → 활성 sftp:// 편집기 → 마지막에 쓴 호스트 → 연결이 하나뿐이면 그 호스트. 이미 연결된 연결만 사용(비밀번호 창이 갑자기 뜨지 않게), 프로세스 줄을 뺀 짧은 스크립트(`STATUS_SCRIPT_BRIEF`), 창이 뒤에 있으면 30초 간격. 숫자·문구는 `briefStatus`/`briefText` (단위 테스트), E2E 로 짧은 스크립트 사용과 설정으로 끄기 확인

## 부록: 0.22.0 진행 현황 — 2026-11-15

**사용자 의견 반영:** "터미널이 선택 안 됐거나 로컬 터미널일 때는 내 PC 상태를" → 규칙: 활성 SSH 터미널 → 활성 sftp:// 편집기 → 내 PC

**설계:** `core/localStatus.ts` 가 Node `os`·`fs.statfs` 로 서버 샘플과 같은 모양을 만들어 `summarize`/`briefStatus` 를 그대로 씀. Windows 는 부하 없음(항상 0), macOS 는 `vm_stat` 으로 사용 가능 메모리. Windows·Linux(node:22 컨테이너)에서 단위 테스트, macOS 는 파싱만 단위 테스트

## 부록: 0.23.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** 로그 따라가기 (tail -f, 필터·강조·표시선)

**설계:** 명령과 필터는 `terminal/follow.ts` (단위 테스트). `SshConnection.openExec` 로 PTY 있는 exec 채널 — PTY 가 없으면 채널을 닫아도 tail 은 다음 줄을 쓰려다 SIGPIPE 를 받을 때까지 서버에 남음. 멈출 때 Ctrl+C 를 PTY 로 보내고 채널을 닫음 (Docker 시나리오 14 에서 ps 로 확인)

**발견한 버그:** 0.19.0 부터 가끔 실패하던 테스트의 원인 = ssh2 `generateKeyPairSync('ed25519')` 가 암호 없는 키를 약 0.5% 확률로 망가뜨림 (3000개 중 15개, OpenSSH 도 못 읽음). 테스트 서버의 호스트 키가 망가지면 그 테스트 파일 전체가 실패. 확장의 키 로그인 설정도 같은 함수를 써서 사용자 키가 망가질 수 있었음 → 다시 읽어 확인하고 다시 만들기 (고친 뒤 3000개 중 0개)

## 부록: 0.24.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** Docker 컨테이너 (목록·로그 따라가기·셸·시작/중지/재시작·inspect)

**설계:** 명령·파싱·오류 구분은 `ssh/docker.ts` (단위 테스트, 실제 Docker 29 출력으로). 명령에는 검증한 컨테이너 ID 만 넣음 (이름은 셸에 안 감). 로그는 0.23.0 의 따라가기 터미널을 일반화(`openStreamTerminal`)해 재사용, 셸은 SSH 터미널에 `docker exec -it` 입력. 권한: `docker` 가 permission denied 면 `sudo -n docker` (호스트별로 기억), 셸은 대화형이라 `sudo docker` (비밀번호를 물을 수 있음)

**확인:** 단위 4개, E2E (가짜 docker: 로그·Ctrl+C·재시작·셸), Docker 시나리오 15 (실제 docker 소켓, 권한 없음 → sudo -n, 로그·Ctrl+C 뒤 프로세스 0개·재시작). E2E 에서 따라가기를 연 직후의 Ctrl+C 가 무시되는 경쟁 상태를 찾아 고침

## 부록: 0.25.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** systemd 서비스 (목록·저널 따라가기·상태·시작/중지/재시작/reload·enable/disable·유닛 파일)

**설계:** 스크립트·파싱·명령은 `ssh/systemd.ts` (단위 테스트, 실제 systemd 252 출력으로). `-o json` 은 새 systemd 에만 있어 `--plain --no-legend` 열을 읽음 (CentOS 7 의 219 까지). 목록은 `sh -s` 표준 입력으로, `list-units --all` + `list-unit-files` (사용 여부·한 번도 안 올라온 disabled 서비스), not-found·템플릿(`@.service`) 제외. 서비스 이름은 검증 후 따옴표. 권한: 목록은 일반 계정도 됨(D-Bus, 없으면 `sudo -n` 으로), 바꾸기는 root 아니면 `sudo -n systemctl`, 비밀번호 필요 → 터미널에 `sudo systemctl …` (TERM-25 의 비밀번호 제안이 그대로 동작). 저널은 adm·systemd-journal·wheel 이 아니면 `sudo -n journalctl --version` 으로 확인 후 sudo. 출력 문서는 `dari-output:` 읽기 전용 스킴 (untitled 는 닫을 때 저장을 물음) — docker inspect 도 이쪽으로

**확인:** 단위 7개, E2E (가짜 systemd: 저널·Ctrl+C·sudo -n 재시작·읽기 전용 상태 탭), Docker 시나리오 16·17 (Debian 12 + 실제 systemd 252 PID 1: 목록·상태·유닛 파일·저널 Ctrl+C 뒤 journalctl 0개·그냥 systemctl 은 Access denied → sudo -n 재시작 MainPID 바뀜·enable/disable, 비밀번호 sudo 계정은 "password" 로 구분·저널 권한 안내)

## 부록: 0.26.0 진행 현황 — 2026-11-15

**추가 기능 (목록 밖):** 서버의 열린 포트 → 이 PC 로 한 번에 포워딩

**설계:** 스크립트·파싱은 `ssh/listeningPorts.ts` (단위 테스트, 실제 Debian·Alpine 출력으로). `ss`·`netstat` 은 없는 서버가 있어 `/proc/net/tcp`·`tcp6` 의 LISTEN(0A) 줄을 직접 읽음 (주소는 32비트 단위 호스트 바이트 순서), 프로그램은 `ls -l /proc/[0-9]*/fd` 의 `socket:[inode]` 를 awk 로 골라 pid → comm·cmdline (다른 계정 것은 읽을 수 없어 /etc/passwd 로 소유자만). 같은 포트의 IPv4·IPv6 는 한 줄로. 포워딩 대상은 듣는 주소에 맞춤 (0.0.0.0·127.x → 127.x, ::1 → ::1, :: → localhost, 특정 IP → 그 IP). 포워딩은 `ctx.holds` 로 연결을 붙잡고, 마지막 포워딩을 멈추면 놓음. 명령 등록기가 결과값을 돌려주게 바꿔 `executeCommand` 로 이 PC 포트를 받을 수 있음

**확인:** 단위 5개, E2E (이 PC 의 실제 HTTP 서버를 테스트 서버의 포트로 보고 → 같은 번호가 사용 중이라 다음 번호로 포워딩 → fetch 응답, 두 번째 호출은 같은 포워딩), Docker 시나리오 18 (Debian, root 아닌 계정: 내 perl 은 이름까지, root 의 sshd 는 소유자만 → 포워딩해서 실제 응답), Alpine BusyBox root 로 스크립트 직접 실행 (sshd·nc 이름까지)

## 부록: 0.27.0 진행 현황 — 2026-11-16

**추가 기능 (목록 밖):** 디스크 사용량 (무엇이 디스크를 채우는지 → 들어가 보고 지우기)

**설계:** 스크립트·파싱은 `ssh/diskUsage.ts` (단위 테스트, 실제 BusyBox·GNU 출력으로 — 둘이 같음). `du -akx -d 1` (오래된 GNU 는 `--max-depth=1`, `du -d 0 /dev/null` 로 확인), 폴더 구분은 `find -mindepth 1 -maxdepth 1 -type d`, 디스크는 `df -Pk`, 다른 디스크는 `/proc/mounts` (\040 같은 이스케이프 풀기). 이름에 줄바꿈이 있으면 du 줄이 갈라지므로 "숫자<탭>경로" 꼴만 사용. 권한 없는 폴더는 stderr 의 Permission denied 수. 삭제는 `rm -rf` (SFTP 로 하나씩 지우는 것보다 훨씬 빠름), 두 단계 아래부터만·/proc·/sys·/dev·/run 제외, 삭제 후 SFTP 캐시·탐색기 갱신(`notifyDeleted`)과 위쪽 폴더의 기억한 결과 버림. 확인 창이 목록을 가리는 동안은 목록을 닫지 않고 잠시 숨김

**확인:** 단위 6개, E2E (가짜 du 로 측정 → 키보드로 큰 폴더에 들어가기 → `..` 는 다시 재지 않음), Docker 시나리오 19 (Alpine BusyBox·Debian GNU 각각: 큰 것 먼저·폴더 구분·디스크 정보, 큰 폴더 삭제 후 다시 측정, /root 는 읽지 못한 폴더 1개)

## 부록: 0.28.0 진행 현황 — 2026-11-16

**추가 기능 (목록 밖):** 프로세스 목록과 끝내기 (작업 관리자)

**설계:** 스크립트·파싱은 `ssh/processes.ts` (단위 테스트, 실제 Debian 출력으로). ps 옵션은 GNU·BusyBox 가 달라 `/proc` 만 읽음: 상태 스크립트와 같은 형식의 샘플을 1초 간격 두 번 → `parseStatus`/`summarize` 로 CPU 계산, 소유자는 `/proc/*/status` 의 Uid (awk 한 번), 명령줄은 `/proc/*/cmdline`. 스크립트 자신(`$$`)과 그 자식은 뺌. `parseProcesses` 에 state·ppid·시작 시각 추가. 끝내기 스크립트: 시작 시각(stat 22번째)이 같을 때만 kill (PID 재사용 대비), 0.1초 간격 3초 대기, 좀비는 끝난 것으로, 종료 코드로 결과 구분 (0 끝남·3 이미 없음/다른 프로세스·4 kill 실패·5 아직 실행 중). 다른 계정 → `sudo -n kill`, 비밀번호 → 터미널

**확인:** 단위 4개, E2E (가짜 프로세스: 목록 열기, 내 프로세스 TERM·시작 시각 확인, TERM 무시 → KILL, root 의 sshd 는 안 건드림), Docker 시나리오 20 (Alpine BusyBox·Debian GNU 각각: 실제 sleep TERM, trap 무시 → 5 → KILL, 시작 시각 다르면 3, root 의 sshd 는 sudo -n 실패로 그대로)

## 부록: 0.29.0 진행 현황 — 2026-11-16

**추가 기능 (목록 밖):** crontab 편집 (다음 실행 시각·설명·검사), 호스트 메뉴의 **서버 도구** 하위 메뉴

**설계:** cron 해석·다음 실행은 `terminal/cron.ts` (단위 테스트): 목록·범위·간격·이름·7=일요일·`5/20`(cronie·BusyBox)·@단축, 일과 요일이 둘 다 정해지면 OR (cron 규칙), 시스템 crontab 은 사용자 칸. 다음 실행은 날 → 시 → 분 순으로 5년까지 (2월 29일), 서버 시간대는 `date +%z` (서머타임 변화는 따르지 않음). 편집은 `dari-crontab:` FileSystemProvider: 읽기 = `crontab -l` (없으면 틀), 저장 = `crontab -` (마지막 줄바꿈 보충 — Vixie 는 없으면 거부, 줄 검사 — BusyBox 는 99분도 설치). stat 이 서버의 crontab 을 다시 읽어 내용이 바뀌었으면 mtime 을 올려서, 저장 때 VS Code 의 FILE_MODIFIED_SINCE 확인이 그대로 동작. CodeLens·Hover·Problems 는 언어 `crontab` 에 붙여서 SFTP·로컬 crontab 파일에도 (SFTP 면 서버 시간대를 따로 물음). 작은 TextMate 문법 (명령 부분은 shell 문법 포함)

**확인:** 단위 9개, E2E (가짜 crontab: 틀로 열기 → 저장·설치 → CodeLens UTC+09:00·Hover → 25시는 밑줄·저장 거부 → 서버에서 바뀐 뒤 저장은 "File Modified Since"), Docker 시나리오 21 (Debian cron: 없음 → 설치·그대로 읽힘 → 예상 다음 실행 시각에 실제 cron 이 실행, crontab 도 25시 거부) · 22 (Alpine 일반 계정 "must be suid")

## 부록: 0.30.0 진행 현황 — 2026-11-16

**추가 기능 (목록 밖):** 패키지 업데이트 확인 (서버 도구)

**설계:** 스크립트·파싱·명령은 `ssh/packageUpdates.ts` (단위 테스트, 실제 출력으로). 패키지 관리자 찾기 → 로컬 목록만 읽음 (네트워크·root 없음): apt `apt list --upgradable` (suite 에 -security 면 보안, Release 파일 시각으로 목록 나이), dnf/yum `-C check-update` (긴 이름 줄바꿈, Obsoleting 앞까지, 설치 버전은 `rpm -qa`, 보안은 `updateinfo list --security`), apk `apk list -u` (이름-버전 나누기, 색인 없으면 "목록 없음"), zypper `list-updates` 표 (머리줄로 칸 찾기), pacman `checkupdates` 또는 `pacman -Qu`. 재부팅: Debian `reboot-required(.pkgs)`, RPM 은 가장 새 커널 ≠ 실행 중 커널, Arch 는 실행 중 커널의 모듈 폴더가 없으면 (커널 패키지가 있을 때만 — 컨테이너 오탐 방지). 새로 받기는 apt·apk·zypper 는 root/`sudo -n`/터미널, dnf·yum 은 내 캐시, pacman 은 부분 동기화를 피해서 없음. 업그레이드는 항상 터미널 (패키지 관리자가 확인을 받음), Arch 는 전체만

**확인:** 단위 7개, E2E (가짜 apt: report 로 보안 먼저·재부팅·목록 나이, refresh 는 sudo -n, 목록 열기), Docker 시나리오 23 (`npm run test:updates`: Debian 12.0 apt 47개·보안 9, Alpine 3.20.0 apk 10개, Rocky 9.0 dnf 125개·보안 75, Tumbleweed zypper 1개, Arch pacman 23개 — 모두 일반 계정으로)

## 부록: 호스트 목록 상태 표시 — 2026-11-16

**추가 기능 (목록 밖):** 사이드바 호스트 목록(`dari.hosts`)에서 연결된 호스트마다 `● CPU 12% · MEM 40% · DISK 71%`

**설계:** 일정·표시 로직은 `ssh/hostListStatus.ts` (vscode 없음, 단위 테스트): `HostStatusTracker` 가 호스트별 이전 샘플·읽은 값·실행 중 여부·다음 시각을 들고, 호출하는 쪽이 시계·포커스·샘플을 넘김. 새로 연결된 호스트는 바로, 첫 샘플(CPU 없음) 뒤 2초에 두 번째, 그다음 포커스면 30초·뒤에 있으면 2분, `/proc` 없는 서버는 10분, 실패하면 이전 숫자를 버리고 다음 주기에 (CPU 기준도 새로). 한 호스트의 샘플이 끝나기 전에는 다시 시작하지 않고, 타이머는 가장 이른 다음 시각에 하나만. 포커스가 돌아오면 2분 주기로 밀린 호스트를 30초 주기로 당김. 실제 실행은 `ui/hostListStatus.ts` 의 `HostStatusMonitor`: `ConnectionManager.onDidChange` 로 연결된 호스트만 따라가고 (새 연결·비밀번호 질문 없음), 기존 `sampleStatus(conn, signal, STATUS_SCRIPT_BRIEF)` 와 `summarize`/`briefStatus` 를 그대로 사용 (20초 넘으면 중단), 끊긴 호스트는 실행 중인 샘플을 abort 하고 늦게 온 결과는 버림. 여러 호스트가 함께 끝나면 트리 갱신은 한 번(100ms 묶음). 90% 이상은 `briefStatus().high` 그대로: 항목에 `dari-host-status:` resourceUri 를 달고 FileDecorationProvider 가 새 테마 색 `dari.hostStatusWarningForeground` 와 `!` 배지, 아이콘은 `warning`. 설명은 숫자를 앞에 (좁은 사이드바에서 뒤가 잘리므로) `● 숫자  user@host`, 툴팁 아래에 CPU(코어 수)·메모리 사용/전체·디스크 마운트와 %·90% 이상 항목·측정 시각. 설정은 `dari.hostList.showStatus` — 요청은 `dari.hosts.showStatus` 였지만 `dari.hosts` 가 호스트 배열 설정이라 같은 이름 아래 키를 두면 설정 값이 섞이므로 다른 이름으로. E2E 용으로 API 에 `hostTreeItem(hostId)` (트리의 `getTreeItem` 결과) 추가

**확인:** 단위 13개 (`test/unit/hostListStatus.test.ts`: 문구, 90% 항목, 지연 규칙, MEM/DISK 먼저 → CPU, 실행 중 중복 없음, 두 호스트 2분 동안 10번, 끊김·재연결, 실패 후 재시도, 포커스 복귀, `/proc` 없음, 툴팁), `npm test` 전체 통과, E2E 1단계 (연결 → `MEM 25% · DISK 40%` → `CPU 60% · …`, 툴팁·resourceUri·경고 아이콘 없음, 4초 동안 추가 샘플 없음, 설정을 끄면 숫자·uri 가 사라지고 샘플 없음). 다른 E2E 단계(상태 표시줄 샘플 수 세기)와 섞이지 않게 E2E 시작 때는 이 설정을 끄고 이 단계에서만 켬. 90% 이상 색·아이콘은 단위 테스트와 수동 체크리스트로만 (E2E 테스트 서버 값은 90% 미만)

## 부록: 로그인 기록 — 2026-11-16

**추가 기능 (목록 밖):** 로그인 기록 (서버 도구 → 로그인 기록…)

**설계:** 스크립트·파싱은 `ssh/loginHistory.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력으로). `sh -s` 로 보내는 스크립트 하나가 읽기만 함: `who`, `last -F -w -i -n 50` (util-linux·wtmpdb, 안 되면 BusyBox `last`), 그리고 SSH 로그인 실패 — systemd 저널 (`journalctl -t sshd -t sshd-session -t sshd-auth --since @7일 전 -o short-iso`, 서버에서 실패 관련 줄만 grep, 최대 10만 줄) → `/var/log/auth.log`·`secure`·`messages` (+`.1`, sshd 줄이 있는 첫 파일) → `lastb`. 권한: 저널은 그냥 실행해도 자기 메시지는 보이므로 (출력이 있다고 권한이 있는 게 아님) system.journal 파일을 읽을 수 있는지로 판단, 안 되면 `sudo -n journalctl`, 파일·btmp 는 `sudo -n true` 가 되면 `sudo -n cat`/`lastb`; 다 안 되면 못 읽은 로그와 sudo 오류를 보고 → "root 나 adm 그룹 필요". 세기: sshd pid 별로 "Failed <방식>" 줄마다 1번 (none 제외, "message repeated N times" 는 N), 그런 줄 없이 "Invalid user"·"Connection closed/Disconnected … [preauth]"·"maximum authentication attempts" 만 있는 연결은 1번 — 한 연결의 Invalid user + Failed password 를 두 번 세지 않음. 시각: ISO (저널 +0000, rsyslog RFC 3339 마이크로초), 연도 없는 syslog·BusyBox (서버 `date +%z` 와 지금 시각으로 연도 추정, 1월에 12월 줄은 작년), `last -F`. 7일보다 오래된 줄은 버림. 주소별로 묶어 많은 순 (같으면 최근 순), 사용자는 많이 시도한 순. 내 연결 표시는 `$SSH_CONNECTION` 의 주소와 who 의 주소가 같은 세션 (exec 채널은 PTY 가 없어 utmp 에 안 남으므로 정확한 tty 는 알 수 없음). UI 는 QuickPick 에 구분선 세 개 (지금 접속 중·최근 로그인·로그인 실패 상위 20곳), 맨 위 줄에 요약, 새로고침·텍스트로 열기 버튼, 줄 선택은 복사

**확인:** 단위 9개 (Debian 12 저널 sudo / 권한 없음 / auth.log RFC 3339 / Alpine BusyBox syslog / BusyBox last 머리줄만 / lastb +0900 / RHEL secure 연도 없음·repeated·preauth / who ISO·BusyBox·tmux / 스크립트는 읽기만), E2E (가짜 저널: report 로 세션·내 주소·last·주소별 실패, 목록 열기), Docker 시나리오 24 (`npm run test:logins`: Debian 12 ops 저널 sudo 6번, subroot 읽을 수 없음, Alpine syslogd messages 6번·wtmp 없음). 수동으로 adm 그룹 계정은 sudo 없이 저널을 읽는 것도 확인. 확인 못 함: Debian 13 (wtmpdb 의 `last`), OpenSSH 9.8+ 의 sshd-session 식별자, RHEL 실제 /var/log/secure (형식은 syslog 표준대로 테스트)

## 부록: 최근 오류 로그 — 2026-11-16

**추가 기능 (목록 밖):** 최근 오류 로그 (서버 도구 → 최근 오류 로그…, `dari.recentErrors`, 메뉴 `1_watch@4`)

**설계:** 스크립트·파싱은 `ssh/recentErrors.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력으로). `sh -s` 로 보내는 스크립트 하나가 읽기만 함. 출처 순서: systemd 저널 (`journalctl -p err --since @시작 -n 5000 -o json`, systemd 236+ 면 `--output-fields` 로 필요한 필드만; 저널에는 커널 메시지도 있음) → `/var/log/syslog`·`/var/log/messages` (+`.1`; 마지막 200줄에 BusyBox 의 `facility.level` 이 있으면 emerg·alert·crit·err 만, 없으면 error·fail·fatal·crit·panic·segfault·out of memory 같은 단어로 — 목록에 "심각도 없음" 안내) → BusyBox `logread`. 저널이 아니면 커널은 `dmesg -r` (서버에서 awk 로 `<n>` 의 n mod 8 ≤ 3 만, 부팅 시각 = 지금 − /proc/uptime). 권한: 로그인 기록과 같이 system.journal 파일을 읽을 수 있는지로 판단 (journalctl 은 권한이 없어도 자기 메시지는 보여 주므로 출력 유무로는 알 수 없음), 안 되면 `sudo -n journalctl`, 파일은 `sudo -n cat`, dmesg 는 `sudo -n dmesg`; 안 되면 못 읽은 로그와 sudo 오류 (dmesg 는 자기 오류와 sudo 오류 둘 다) 를 보고. 묶기: 커널 → "kernel"; 서비스의 stdout/stderr (`_TRANSPORT=stdout`) 와 systemd 가 유닛에 대해 남긴 메시지 (`init.scope` + `UNIT=`) → 유닛 이름; syslog 메시지 → 프로그램 이름 (`SYSLOG_IDENTIFIER`, 없으면 `_COMM`). Docker 에서 본 실제 문제: logind 없이 SSH 로 실행한 `logger` 는 `_SYSTEMD_UNIT=ssh.service` 이고, 금방 끝나는 프로세스는 유닛 필드가 아예 없기도 해서 유닛 먼저로 묶으면 같은 프로그램이 둘로 갈라짐 → 프로그램 이름으로 묶고, 그 메시지들의 유닛이 하나로 같을 때만 "저널 따라가기" 용 유닛으로 씀. session-N.scope·user@N.service 는 유닛으로 치지 않음. MESSAGE 가 바이트 배열 (UTF-8 아님) 이거나 값이 여러 개인 필드도 처리, 여러 줄 메시지는 들여쓰기. 범위보다 오래된 줄은 버리고 (로그 파일은 범위보다 앞까지 있음), 5000개에 닿았는데 범위 안이면 "최근 N개만" 표시. 묶음은 많은 순 (같으면 최근 순), 마지막 메시지·가장 높은 심각도 (crit 이상이면 🔥 아이콘·라벨). UI 는 QuickPick (자리 표시줄에 요약, 줄 설명에 횟수·마지막 시각·유닛, 세부에 마지막 메시지), 위쪽 버튼 기간 (같은 목록 안에서 1시간·24시간·7일 고르기)·새로고침·텍스트로 열기, 유닛 줄에 저널 버튼 (`journalScript` + `openStreamTerminal` 재사용), 묶음 선택 → `showOutput` 읽기 전용 탭 (log) + 유닛이면 "저널 따라가기" 알림. `{ host | profileId, action: 'report', hours }` 는 화면 없이 결과. 로그인 기록의 `parseTime`·`tzMinutes` 를 export 해서 재사용.

**확인:** 단위 10개 (Debian 12 ops 저널 JSON sudo / subroot 저널 거부·dmesg / Alpine BusyBox messages·dmesg 거부 — 모두 Docker 실제 출력, rsyslog 심각도 없음·RFC 3339·범위 밖 줄, 저널 필드 (PID 1 의 UNIT, session scope, 바이트 배열, 여러 줄, 깨진 JSON), dmesg 수준·시각, 묶기, 한도, 스크립트는 읽기만·sudo 는 -n, 다른 출력 거부), E2E (가짜 저널: report 로 유닛·프로그램·커널 묶음, hours 1, 목록 열기 → 첫 묶음을 고르면 읽기 전용 탭에 그 줄들만), Docker 시나리오 25 (`npm run test:errors`: Debian 12 ops 저널 sudo, 1시간, subroot 읽을 수 없음 + 커널은 dmesg, Alpine syslogd messages·dmesg Operation not permitted). 확인 못 함: 실제 rsyslog `/var/log/syslog`·RHEL `/var/log/messages` (심각도 없는 형식은 표준 형식으로 단위 테스트만), systemd 236 미만 (`--output-fields` 없이 전체 필드), OpenWrt `logread`, adm 그룹 계정으로 sudo 없이 읽기 (로그인 기록과 같은 판단 방식), VS Code 에서 손으로 기간 버튼·저널 따라가기 누르기

## 부록: TLS 인증서 — 2026-11-16

**추가 기능 (목록 밖):** TLS 인증서 만료 확인 (서버 도구 → TLS 인증서…)

**설계:** 로직·파싱은 `ssh/tlsCertificates.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력으로). 서버에서 하는 일은 읽기뿐: (1) `sh -s` 스크립트 하나로 Let's Encrypt 이름 (`/etc/letsencrypt/live` 를 못 읽으면 `sudo -n ls`), nginx·Apache 설정의 `ssl_certificate`·`SSLCertificateFile`·`server_name`·`ServerName`·`ServerAlias` 줄 (grep), `openssl version`, 그리고 "열린 포트" 의 `PORTS_SCRIPT` 를 이어 붙여 한 번에. (2) 인증서 파일은 `cat` (못 읽으면 `sudo -n cat`) 으로 텍스트만 받아서 첫 PEM 블록을 Node `X509Certificate` 로 해석 — 서버의 openssl 버전·`x509` 옵션 차이를 신경 쓸 필요가 없음. fullchain 은 첫 인증서 (leaf), Let's Encrypt 의 cert.pem 이 있으면 설정의 fullchain.pem 은 다시 읽지 않음. (3) 포트는 열린 포트마다 SSH direct-tcpip 채널 (`conn.forwardOut`) 위에서 `tls.connect` (검증 안 함, TLSv1 이상·SECLEVEL=0 — 인증서만 받고 끊음), 8개씩 동시에, 4초 제한, 최대 64개. 첫 연결의 SNI 는 프로필 호스트 이름 (IP 면 없음). TLS 를 쓰는 포트에는 설정의 이름·Let's Encrypt 이름·찾은 인증서의 CN/SAN 을 SNI 로 다시 보내 (최대 30개) 기본 인증서와 다르면 "포트 443 (이름)" 으로 추가. 채널 열기가 administratively prohibited (reason 1) 면 서버의 `openssl s_client` 로 같은 요청을 (`timeout` 이 있으면 5초 제한, `sed` 로 PEM 만), openssl 도 없으면 포트는 건너뛰고 이유를 표시 (설치하지 않음). 같은 인증서 (SHA-256) 는 한 줄로 합치고 찾은 곳을 모두 표시, 만료 빠른 순. 남은 날은 이 PC 시계 기준 내림 (만료 = notAfter ≤ 지금, 30일 미만 경고). CA 저장소 `/etc/ssl/certs` 는 읽지 않음. UI 는 QuickPick (요약은 placeholder, 아래 "확인한 것" 구분선에 포트 수·TLS 포트·방법·읽지 못한 파일과 sudo 오류), 고르면 `showOutput` 읽기 전용 탭에 자세한 내용과 PEM, 새로고침·텍스트로 열기 버튼, `{ host | profileId, action: 'report' }`

**확인:** 단위 19개 (`test/unit/tlsCertificates.test.ts`, 데이터는 `tlsCertificates.data.ts` 에 Docker 에서 받은 실제 출력: 발견 스크립트 ops/subroot, 파일 읽기, openssl 두 번 — 해석·상태 경계·openssl 스크립트·받은 출력을 그대로 다시 재생해 전체 흐름), 통합 2개 (`test/integration/tlsCertificates.test.ts`: 이 PC 의 실제 TLS 서버·SNI 가상 호스트·SSH 배너만 보내는 포트·응답 없는 포트로 터널 방식, 시험용 인증서는 `test/integration/testCert.ts` 가 EC 키로 그때그때 만듦 — 저장소에 개인 키 없음), E2E 1단계 (가짜 서버 + 이 PC 의 TLS 서버: report 로 direct-tcpip·SNI 로 찾은 만료 인증서·Let's Encrypt sudo·자체 서명, 목록을 열고 첫 줄 → 읽기 전용 탭에 PEM), Docker 시나리오 26 (`npm run test:certs`, 자체 이미지 certs-nginx:test = nginx:1.27-alpine + openssh·sudo·openssl, 컨테이너 certs-nginx:2280, 끝나면 지움): 컨테이너 시작 때 openssl 로 CA·10일·1년 자체 서명 EC·만료(2025-02-01)·Let's Encrypt 형태 (root 700) 인증서를 만들고 nginx 443 (SNI 두 사이트)·8443·127.0.0.1:9443 → ops (sudo 는 cat·ls 만): 포트 22·80·443·8443·9443 확인, TLS 443·8443·9443, 만료·경고(9일)·자체 서명·SAN·발급자, Let's Encrypt 를 sudo 로, 파일·포트 합침; subroot (sudo 비밀번호 필요, `Match User` 로 AllowTcpForwarding no): 서버의 openssl 로 같은 결과, Let's Encrypt "읽을 수 없음 (a password is required)"; openssl 을 지운 뒤 subroot: 포트는 건너뜀·파일 3개는 읽음. 확인 못 함: STARTTLS 포트 (25/587 SMTP, 143 IMAP, 5432 PostgreSQL — 직접 TLS 만 봄), 아주 오래된 OpenSSL (1.0.x) 의 s_client, 실제 Let's Encrypt 서버, Apache 실제 설정 (형식은 단위 테스트로만)

## 부록: 방화벽 — 2026-11-16

**추가 기능 (목록 밖):** 방화벽 보기 (서버 도구 → 방화벽…), 바꾸는 명령은 터미널에 입력만

**설계:** 스크립트·파싱·판정·명령은 `ssh/firewall.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력으로). `sh -s` 스크립트 하나가 읽기만 함: `PATH` 에 sbin 추가 (Debian 일반 계정엔 없음), `run TAG 명령…` 은 그냥 실행 → 실패하고 root 가 아니면 `sudo -n` (sudo 자신의 "sudo: …" 오류면 원래 출력을 두고 `@@sudo` 줄로 알림, 아니면 sudo 결과를 씀 — firewall-cmd 의 "not running" 같은 정상 실패도). 순서: ufw (`status verbose` 의 Status: active 면 `status numbered` 도, 못 읽으면 누구나 읽을 수 있는 /etc/ufw/ufw.conf 의 ENABLED), firewalld (`--state` running 이면 기본 영역 + 활성 영역마다 `--zone=… --list-all`, 영역이 허용한 서비스와 rich rule 의 서비스는 /etc·/usr/lib/firewalld/services/*.xml 의 `<port>` 를 그대로 읽어 포트로), 둘 다 아니면 `nft -a list ruleset` (핸들 포함) 과 `iptables -S`·`ip6tables -S`·`iptables -V`. 마지막에 `PORTS_SCRIPT` (/proc/net/tcp) 를 붙여 한 번에. 파싱: ufw 는 numbered 를 규칙으로 (번호 = 삭제용), 앱 프로필(OpenSSH) 의 포트는 verbose 의 `22/tcp (OpenSSH)` 에서, `(v6)`·`on eth0`·`# 주석`·`(out)`·목적지 주소; firewalld 는 영역 (target·interfaces·sources·services·ports·rich rules) → 규칙, 출발지가 있는 영역(trusted 등)의 규칙은 그 출발지로; nft 는 table/chain/hook/policy, 규칙에서 ct state·iif·ip(6) saddr/daddr·l4proto·tcp/udp/th dport (집합·범위)·verdict 를 떼어 내고 남는 게 있으면 "읽지 못함"; iptables -S 는 -p·-m·--dport(s)·-s·-d·-i·--ctstate·-j·--comment. iptables-nft 가 만든 표는 nft 에도 보이는데 경고 주석이 ruleset 에 한 번만 붙어서 (ip6 filter 엔 없음) ip/ip6 의 대문자 기본 체인(INPUT…)도 iptables 몫으로 보고, 그것만 있으면 iptables. 어느 방화벽인지: ufw 켜짐 → firewalld running → 네이티브 nft 입력 체인이 거름 → iptables 입력 체인이 거름; 못 읽은 것만 있으면 그 순서의 첫 번째로 "root 필요" (sudo 문제는 `classifySudoError`). 교차 확인 (best effort): TCP, IPv4, 출발지 어디서나 기준. ufw·iptables·nft 는 첫 일치 규칙 (established·lo·다른 프로토콜은 건너뜀, 출발지가 있는 허용은 "일부만"), 못 읽은 규칙이 걸리면 unknown (보고 안 함), 끝나면 정책; nft 입력 체인이 여럿이면 모두 통과해야; firewalld 는 인터페이스가 있는 영역 (없으면 기본 영역) 의 거부 rich rule → 허용 (서비스·포트·rich) → target, 출발지 영역이 허용하면 "일부만". 결과: localhost 밖에서 기다리는데 blocked / limited (허용 출발지 목록), 모두에게 연 단일 TCP 포트인데 기다리는 게 없음 (localhost 에서만이면 따로 표시). 명령 (sudo 는 root 가 아닐 때만): 허용 `ufw allow P/proto`, `firewall-cmd --permanent --zone=<인터페이스 영역 또는 기본> --add-port=… && --reload`, `nft insert rule <첫 네이티브 입력 체인> proto dport P accept`, `iptables -I INPUT …`; 삭제 `ufw delete N` (ufw 가 y/n 확인), `--remove-service/port/rich-rule`, `nft delete rule … handle N`, `iptables -D <원래 규칙>`; ufw 켜기는 SSH 포트를 먼저 허용. SSH 포트는 `$SSH_CONNECTION` 의 서버 포트 (없으면 프로필 포트). UI (`ui/firewall.ts`) 는 QuickPick: 맨 위 줄 요약 (켜짐·기본 정책·규칙 수·확인할 포트 수·sudo 로 읽음), 구분선 "확인할 포트" · "규칙" (줄 버튼 🗑) · 동작 (포트 허용, 전체 규칙 보기), 위쪽 새로고침·전체 규칙 버튼. 바꾸는 명령은 `sendText(cmd, false)` — 터미널에 입력만 하고 Enter 는 사용자가 (비밀번호 없는 sudo 면 바로 실행되므로). SSH 포트를 허용하는 규칙·established 규칙을 지우면 모달 경고. nft·iptables 로 추가한 규칙은 재부팅 뒤 사라진다는 안내

**확인:** 단위 14개 (`test/unit/firewall.test.ts`, 실제 출력 9개는 `firewallFixtures.ts`: ufw sudo/비밀번호, firewalld sudo/polkit 거부+비밀번호, nft sudo/root, iptables-nft, 설정 없음 sudo/비밀번호 + 도구 없음, ufw·nft 규칙 줄, 읽지 못한 규칙 → unknown, 포트 입력 검사, SSH 경고 대상), E2E 1단계 (가짜 ufw: report 로 sudo·규칙·[blocked 8080, unused 443], 목록 열기), Docker 시나리오 27 (`npm run test:firewall`: ufw·firewalld·nftables·iptables·없음 × ops(sudo)·subroot(비밀번호)·root 15건 모두 성공). 확인 못 함: systemd 가 있는 실제 RHEL 의 polkit (일반 계정이 sudo 없이 firewall-cmd 를 읽을 수 있는 경우), iptables-legacy, firewalld 의 인터페이스가 영역에 묶인 경우, 실제 VS Code 에서 터미널에 입력된 명령을 눈으로 본 것 (수동 체크리스트로)

## 부록: 호스트 키 관리 — 2026-11-16

**추가 기능 (목록 밖):** 호스트 키 관리 (호스트 목록 `...` → 호스트 키 관리…, 호스트 우클릭 → 호스트 키 삭제)

**설계:** 지금까지처럼 신뢰한 키는 `~/.ssh/known_hosts` (OpenSSH 와 공유), 파일에 쓸 수 없을 때만 globalState 의 확장 저장소. 관리자는 두 곳을 모두 보여 주고 고침. 순수 로직은 `ssh/hostKeyCatalog.ts` (vscode 없음, 단위 테스트): 줄 단위 항목 (출처·줄 번호·원문·마커·해시 여부·SHA256 지문), 호스트 필드가 이름을 정확히 가리키는지 (`|1|salt|hash` HMAC-SHA1 일치, 목록 안의 이름) 와 와일드카드로만 맞는지 구분, 프로필과 항목 연결 (해시 항목도 프로필 주소로 확인). 삭제는 `ssh-keygen -R` 처럼: 정확히 가리키는 항목에서 그 이름만 빼고 (해시 항목은 줄 전체, `a,b` 목록은 다른 이름은 남김) `@revoked`·`@cert-authority`·주석·와일드카드 항목은 그대로, CRLF 유지. 한 항목 삭제는 줄 번호로, 파일이 바뀌었으면 원문으로 다시 찾음. 파일을 고칠 때는 `known_hosts.old` 로 복사한 뒤 임시 파일에 쓰고 rename (0600). "다시 확인" 은 `SshConnection.probeHostKey`: 보통 연결과 같은 경로 (점프 호스트는 풀의 연결로 평소처럼 키 확인·로그인, ProxyCommand·SOCKS/HTTP 프록시) 로 가서 hostVerifier 에서 키만 받고 거부 → 대상 서버에는 로그인하지 않음. `ConnectionManager.probeHostKey` 가 비공유 연결로 열고 바로 놓아 점프 호스트 참조도 풀림. 저장된 키 형식을 먼저 요청 (`ssh-rsa` 는 rsa-sha2-512/256 포함, 호스트에 serverHostKey 설정이 있으면 그것을 따름) 해서 비교할 수 있는 키를 받음. 비교 결과는 기존 `checkHostKey` 그대로 (known / changed / unknown / revoked). 교체 = 그 호스트의 키를 모두 지우고 새 키 추가, revoked 면 교체 불가. 접속 중 바뀐 키는 지금처럼 항상 거부하고, 경고 창에 "호스트 키 관리…" 버튼만 추가 (창이 닫힌 뒤 관리자를 그 호스트로 엶). UI 는 QuickPick (항목 버튼: 복사·다시 확인·삭제, 선택하면 동작 메뉴), 파일을 바꾸는 동작은 모두 모달 확인 (다른 프로그램도 쓰는 파일이라는 것과 백업 위치 안내). 명령 인수 `{ host | profileId, port?, action: list | recheck | replace | forget }` 는 화면 없이 결과를 돌려줌 (목록에 없는 주소도 host·port 로). E2E 가 사용자의 known_hosts 를 건드리지 않도록 확장이 `DARI_TEST_KNOWN_HOSTS` 환경 변수가 있으면 그 파일을 쓰고, `runTest.ts` 가 임시 user-data 폴더 안 파일을 넘김

**확인:** 단위 9개 (`test/unit/hostKeys.test.ts`: 파싱·지문·해시, 정확/와일드카드/부정 일치, 대상 호스트·프로필, ssh-keygen -R 처럼 지우기 (목록·해시·다른 포트·마커·CRLF), 줄 이동 뒤 삭제, 비교 4가지, 키 형식 우선, 파일+확장 저장소에서 지우기·백업·교체·삭제), 통합 4개 (`test/integration/hostKeys.test.ts`: 테스트 서버의 키를 로그인 없이 받음, 점프 호스트 경유·참조 해제, 연결 거부 시 오류, 바뀐 키 → 연결 거부 → 다시 확인 changed → 교체·백업 → 묻지 않고 연결), E2E 1단계 (임시 known_hosts 에 다른 키: list 로 출처·줄·지문·쓰는 호스트, recheck changed, replace 와 `.old` 내용, 다시 recheck known, forget, 관리자 열고 닫기). `npm test` 378개 (377 통과, 기존 skip 1), lint, E2E 전체 통과. 확인 못 함: 모달·QuickPick 을 실제로 눌러 보는 것 (E2E 는 인수로만), 실제 OpenSSH 서버를 다시 설치한 경우 (테스트 서버 키를 바꿔 흉내), 해시된 항목의 실제 `ssh-keygen -H` 파일 (HMAC 은 단위 테스트에서 같은 방식으로 만듦)

## 부록: 네트워크 — 2026-11-16

**추가 기능 (목록 밖):** 네트워크 (서버 도구 → 네트워크…), 서버에서 host:port 연결 시험

**설계:** 스크립트·파싱은 `ssh/network.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력을 `test/fixtures/network/` 에). 보고서는 `sh -s` 로 보내는 스크립트 하나가 읽기만 함: PATH 에 `/sbin:/usr/sbin` 을 더하고 (일반 계정 PATH 에 없는 ip·ifconfig), `ip -o link` 가 되면 `ip -j addr` (출력이 `[` 로 시작할 때만 — BusyBox 는 -j 에 사용법을 찍음), 아니면 `ip -o addr` + `ip -o link`; `ip` 가 없으면 `/sys/class/net/*` (operstate·address·mtu·flags·type), `/proc/net/if_inet6` (IPv6), IPv4 는 `ifconfig -a` (BusyBox `inet addr:… Mask:`, net-tools `inet … netmask`) 또는 그것도 없으면 `/proc/net/fib_trie` 의 `/32 host LOCAL` 주소를 `/proc/net/route` 의 직접 연결 경로 중 가장 긴 프리픽스로 인터페이스에 붙임 (Debian slim 이미지가 이 경우). RX/TX 는 항상 `/proc/net/dev`. 경로는 `ip route`·`ip -6 route` (unicast 만, `via inet6` 처리), 없으면 `/proc/net/route` (리틀 엔디언 hex) 와 `/proc/net/ipv6_route` (RTF_LOCAL·REJECT·CACHE·멀티캐스트 제외 — iproute2 의 main 표와 같은 결과). DNS 는 `/etc/resolv.conf` (마지막 search/domain 이 이김, `search .` 무시), 127.0.0.53 이면 `/run/systemd/resolve/resolv.conf`, 읽을 수 없으면 `resolvectl dns`/`domain` (timeout 5). SSH 인터페이스는 `$SSH_CONNECTION` 의 서버 주소 (`::ffff:` 제거) 를 가진 것.
연결 시험은 대상 값을 스크립트 첫 줄의 `H='…' P='…' U='…'` (shellQuote) 로 넣어서 명령은 그대로 `sh -s`. 입력은 `host:port`·`host port`·`[v6]:port`·`http(s)://` 만, 호스트는 이름/IP 문자만 허용 (`;`·`$()`·따옴표·`-` 로 시작 거부). 이름 찾기 `getent ahosts` (1 이면 `getent hosts`, 2 = 없음 → 연결 시도 안 함), 없으면 `nslookup` (BusyBox 는 /etc/hosts 를 안 보므로 실패해도 연결은 시도). 연결은 첫 번째로 있는 도구: URL 이면 curl (`-w` 형식이 `@` 로 시작하면 파일로 읽으므로 `dari-curl …` 표시, time_connect > 0 이면 HTTP·TLS 오류여도 연결됨), 그다음 bash `/dev/tcp` (네트워크 리다이렉션 없는 bash 면 다음 도구), `nc -z -v -w 3` (사용법 오류면 다음), perl IO::Socket::IP/INET, python3. 시간 제한은 `timeout 3` (동작 확인 `timeout 1 true`), 없으면 백그라운드 실행 + `sleep; kill` 감시 (그 sleep 의 출력을 /dev/null 로 — 안 그러면 채널이 sleep 이 끝날 때까지 안 닫힘). 시간은 `date +%s%N` (BusyBox date 는 %N 이 없음 → `/proc/uptime` 의 1/100초, `coarse`). 판정: 0 → 연결됨, refused → 거부, 이름 오류 → 모르는 이름, timed out·124·143 → 응답 없음, BusyBox `nc -z` 는 거부일 때 아무 말이 없어서 메시지 없는 실패는 거부. UI 는 QuickPick (맨 위 연결 시험, 호스트, 인터페이스와 주소 줄, 경로 상위 30개, DNS), 버튼 연결 시험·새로고침·텍스트로 열기, 결과는 알림 (다른 주소 시험)

**확인:** 단위 17개 (`test/unit/network.test.ts`: Debian slim sysfs·fib_trie·/proc 경로 / Alpine BusyBox ip -o / iproute2 ip -j + resolved 스텁 상위 서버 / BusyBox ifconfig / net-tools ifconfig — 모두 실제 출력, resolv.conf·resolvectl 변형, `via inet6`·unreachable, hex 주소, 입력 검증·따옴표, bash·BusyBox nc·curl 실제 결과, OpenBSD nc·perl 메시지는 실제, python3 는 표준 형식), E2E 1단계 (가짜 ip -j: report 로 인터페이스·SSH 표시·게이트웨이·스텁 상위, reach 로 연결됨 12ms·거부·모르는 이름, 목록 열기), Docker 시나리오 28 (`npm run test:network`: 세 서버 보고서, 연결됨·IPv6·거부·응답 없음·모르는 이름, `timeout` 을 숨긴 감시 타이머 3초·채널 3초에 닫힘, curl URL). 확인 못 함: 실제 Ubuntu 의 resolv.conf 심볼릭 링크 (Docker 는 파일을 바인드 마운트해서 내용만 스텁으로 바꿔 확인), 빅 엔디언 서버의 /proc/net/route, perl·python3 경로 (Docker 이미지에서는 bash 가 먼저 쓰여서 실제 실행은 앞서 따로 한 perl 수동 확인만), 화면은 E2E 로 열림만 확인 (모양은 수동 체크리스트)

## 부록: 타이머 (systemd) — 2026-11-16

**추가 기능 (목록 밖):** 타이머 (서버 도구 → 타이머 (systemd)…, `dari.timers`, `3_schedule@8` = crontab 편집 다음)

**설계:** 스크립트·파싱·명령은 `ssh/timers.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력을 `test/fixtures/timers/` 에). `sh -s` 로 보내는 스크립트 하나: `LC_ALL=C`, systemctl 없음 → missing, `/run/systemd/system` 없음 → notrunning, `set -f` (유닛 이름 glob 안 함), `systemctl list-timers --all --full --no-pager` 를 헤더째 (NEXT/LEFT/LAST/PASSED/UNIT/ACTIVATES 의 시작 위치로 칸을 자름 — 시각 "Mon 2026-11-16 06:31:31 UTC"·남은 시간 "5h 7min left" 에 공백이 있어서. 없음은 "-" (새 systemd) 또는 "n/a" (219 등), 모르는 열이 더 있어도 이름으로 찾음), `list-unit-files --type=timer` (enabled/disabled, 로드 안 된 타이머도), 그 둘과 `list-units --type=timer --all` 의 이름 (●/* 표시 건너뜀, 템플릿 `@.timer` 제외) 으로 `systemctl show -p Id,Description,LoadState,ActiveState,SubState,UnitFileState,Unit,TimersCalendar,TimersMonotonic,Persistent` 한 번, 거기 `Unit=` 들로 서비스 `show -p Id,Description,ActiveState,SubState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp` 한 번. `-o json` (새 systemd 만) 은 쓰지 않음. show 는 속성 순서가 요청과 달라서 (실제 출력 확인) 빈 줄로 나눈 블록을 이름으로 읽고, 반복되는 `TimersMonotonic=` 은 모두 모음. 일정은 `{ OnCalendar=… ; next_elapse=… }` → `OnCalendar=…`, `OnBootUSec` → 유닛 파일 이름 `OnBootSec` (Calendar, Active, Boot, Startup, UnitActive, UnitInactive 순으로 정렬). 순서: 서비스 마지막 실행 실패 (failed 또는 Result ≠ success) 먼저, 그다음 list-timers 순서 (systemd 가 다음 실행 순으로 정렬), 로드 안 된 것은 이름순.
목록은 서비스와 같이 그냥 systemctl 먼저 (D-Bus 로 root 아니어도 됨), 실패하면 `sudo -n systemctl` (호스트별 기억). 바꾸기 (타이머 start/stop/enable/disable, **지금 실행** = 서비스 `systemctl start`) 는 `src/ui/services.ts` 에서 꺼낸 공용 `systemctlChange` (root 면 그냥, 아니면 `sudo -n`, 비밀번호가 필요하면 터미널에 `sudo systemctl …` 입력 제안 — 이제 알림 응답을 기다리지 않아서 명령이 바로 돌아옴, polkit Access denied 는 systemctl 실패로) — 서비스 쪽도 이것을 씀. 확인 창은 중지·사용 안 함만. 실패하면 오류 알림에 저널·상태 버튼. 상태·저널은 `systemd.ts` 의 `statusCommand`·`journalScript` 를 서비스 이름으로, 유닛 파일은 `systemctl cat <timer> <service>` 를 읽기 전용 탭 (ini). 타이머가 서비스가 아닌 유닛 (target 등) 을 시작하면 상태·저널·지금 실행은 숨김. 이름은 `isTimerName` (`.timer`, 서비스와 같은 문자, 템플릿 제외) + `shellQuote`. `{ host, action: 'report' }` → 목록 + `systemctl` (그냥/sudo), `{ host, timer, action }` → 확인 없이 실행, status·cat 은 탭을 열고 글을 돌려주고 바꾸기는 `{ ok, problem?, message? }`.

**확인:** 단위 13개 (`test/unit/timers.test.ts`: Debian 12 systemd 252 실제 출력 — root (기본 타이머 + dari-backup 매분 Persistent, dari-broken OnBootSec+OnUnitActiveSec 이고 서비스 종료 3, dari-spare disabled), ops 로 서비스 실행 중 (activating), subroot `sudo -n` 비밀번호 필요, systemd 가 PID 1 이 아닌 같은 이미지 (notrunning), Alpine (missing); systemd 219 형식 ("n/a", 두 칸 unit-files) 은 기억으로 쓴 것, 헤더 위치·추가 열·show 블록·일정 변환·이름 검증·명령 따옴표), E2E 1단계 (가짜 list-timers/show: report 로 순서·남은 시간·일정·종료 코드, run·stop 이 `sudo -n` 으로, 실패한 실행 → failed + 메시지, 비밀번호 → password, cat 이 타이머+서비스로 ini 탭, 저널 터미널과 Ctrl+C, 목록 열기; 서비스 단계도 공용 함수로 그대로 통과), Docker 시나리오 29 (`npm run test:timers`, 6개 검사 모두 성공). 확인 못 함: 실제 오래된 systemd (CentOS 7 의 219 등 — PID 1 systemd 이미지가 없어 형식은 기억으로 쓴 단위 테스트만), 새 systemd (255 이상) 의 list-timers 열, 오래 걸리는 oneshot 의 "지금 실행" 진행 알림 (끝날 때까지 남음), 화면 모양은 수동 체크리스트

## 부록: 사용자 계정 — 2026-11-16

**추가 기능 (목록 밖):** 사용자 계정 (서버 도구 → 사용자 계정…), 바꾸는 명령은 터미널에 입력만

**설계:** 스크립트·파싱·명령은 `ssh/userAccounts.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력으로). `sh -s` 스크립트 하나가 읽기만 함: PATH 에 sbin 추가 (Debian 일반 계정엔 useradd·usermod 가 안 보임), `id -u`·`id -un`, login.defs 의 UID_MIN/MAX, `getent passwd`·`getent group` (`head -n 5001` 로 제한, 없으면 /etc/passwd·/etc/group), /etc/passwd 의 이름 목록 (디렉터리 계정 표시용). root 가 아니면 `sudo -n true` 로 비밀번호 없는 sudo 가 되는지 한 번 보고 (안 되면 그 오류 첫 줄), root·sudo 일 때만 /etc/shadow 를 awk 로 `이름:상태:lastchg:min:max:warn:inactive:expire` 로 바꿔 보냄 — 해시는 서버 밖으로 안 나감 (`!`+해시 = locked, `!`·`*`·`!*` = nopassword, 빈 값 = empty). sudoers 는 /etc/sudoers 와 `find /etc/sudoers.d -maxdepth 1` (sudo 처럼 `.`·`~` 가 든 이름은 건너뜀, Alpine 은 디렉터리가 750 이라 sudo 로 찾음) 의 주석 아닌 줄을 `파일<TAB>줄` 로. 내 권한은 `sudo -n -l` (NOPASSWD 규칙이 있으면 비밀번호 없이 나옴). 마지막 로그인은 `lastlog2 -a` (DB 가 읽히면) → `lastlog` (/var/log/lastlog 가 비어 있지 않으면, "Never logged in" 은 서버에서 뺌) → `last -F -w -i -n 2000` (BusyBox 는 옵션 없는 last). 키는 로그인 셸이 있는 계정 (최대 300) 의 `~/.ssh/authorized_keys` 를 세고 `ssh-keygen -lf` 지문 50개까지, sudo 면 같은 작은 스크립트를 `sudo -n sh -c` 로 (실패하면 내 권한으로), 못 읽으면 (파일·홈·.ssh 가 있는데 들어갈 수 없음) denied. 마지막에 있는 계정 도구 목록. 파싱: 사람 = uid 0 또는 (로그인 셸 && uid ≥ UID_MIN && nobody 아님), 로그인 셸 = nologin·false·sync·shutdown·halt 가 아님. 그룹은 기본 gid + 구성원 (musl getent 는 끝 `:` 가 없는 줄). sudoers 는 `\` 로 이어진 줄 합치기, `#` 주석 (`#1005` uid 는 아님), Defaults·Host/Runas/Cmnd_Alias 무시, User_Alias 펼치기 (`!` 은 뺌), `who host=(runas) TAGS: 명령` 에서 NOPASSWD 와 명령이 ALL 인지; 계정과 맞추기는 이름·#uid·%group·%:group·ALL. 규칙을 못 읽으면 sudo·wheel·admin 구성원을 "추정" 으로 (현재 계정은 sudo -l 결과가 있으면 그것). 관리 그룹 (추가/빼기 명령용) 은 sudoers 의 %group 규칙 중 있는 그룹, 못 읽으면 sudo·wheel·admin 중 있는 것. 비밀번호 만료 = lastchg 0 (변경 필요) 또는 lastchg+max(+inactive) 지남, 계정 만료 = expire 일 ≤ 오늘. lastlog/lastlog2 시각은 줄 끝 "Mon Nov 16 01:26:07 +0000 2026", Port·From 칸은 비어 있을 수 있음. UI (`ui/userAccounts.ts`) 는 QuickPick: 구분선 사람 / 로그인 셸 있는 시스템 계정 / (눈 버튼) 시스템 계정, 아이콘 🔒 잠김·만료 · 🛡 sudo · 사람, 설명에 나·uid·셸·이름, 자세히에 sudo·비밀번호·마지막 로그인·키·그룹. 줄 버튼 복사·변경, 위쪽 눈·새 계정·텍스트로 열기·새로고침, 고르면 Markdown 자세히 보기 (sudo 규칙과 파일, 비밀번호 날짜, 지문, 바꾸는 명령). 바꾸는 명령 (`usermod -L/-U/-e 1/-e ''`, `chage -d 0`, `passwd`, `usermod -aG`·`gpasswd -a/-d`, BusyBox `passwd -l/-u`·`addgroup`·`delgroup`, 새 계정 `useradd -m && passwd` 또는 `adduser`, root 면 sudo 없이, 이름은 shellQuote) 은 모달 확인 뒤 `sendText(cmd, false)` — 실행은 사용자가 Enter. 지금 계정을 잠그거나 sudo 에서 빼면 경고 문구

**확인:** 단위 15개 (`test/unit/userAccounts.test.ts`, 실제 출력 6개는 `userAccountsFixtures.ts`: Debian 12 ops (sudo 는 systemctl·journalctl 만 → sudo -l 로 내 규칙, 나머지는 그룹 추정)·subroot (비밀번호 필요)·admin2 (NOPASSWD ALL → shadow·sudoers·모든 키)·root, Alpine bob (wheel, login.defs·lastlog·wtmp 없음, BusyBox 도구)·root; 그 밖에 Arch 의 lastlog2 실제 출력, wtmp 대체, LDAP 표시·5000개 제한, shadow 날짜 계산, sudoers 별칭·#uid·%:group, sudo -l, 명령 만들기), E2E 1단계 (가짜 Debian sudo 계정: report 로 사람·sudo 규칙·잠김·키·디렉터리 계정, 목록 열기, 첫 계정 root 의 자세히 보기 탭), Docker 시나리오 30 (`npm run test:accounts`: Debian ops·subroot·admin2, Alpine bob·root 5건과 "서버 파일 체크섬 그대로" 모두 성공). 확인 못 함: 실제 LDAP/SSSD 서버 (getent 열거), 실제 lastlog2 PAM 기록 (Arch 에서 Debian lastlog 를 `lastlog2 -i` 로 가져와 출력 형식만), `AuthorizedKeysFile` 을 바꾼 서버, 터미널에 입력된 명령을 실제 VS Code 화면에서 눈으로 본 것 (수동 체크리스트로)

## 부록: 여러 터미널에 동시 입력 (broadcast) — 2026-11-16

**추가 기능 (11장 보류 목록에서 완료로):** 여러 터미널에 동시 입력 — Tabby `term/services/multifocus.service.ts`. 명령 **여러 터미널에 동시 입력…** (`dari.terminalBroadcast`, SSH 터미널 탭 메뉴 `dari@6`·명령 팔레트), 켜져 있으면 **동시 입력 중지** (`dari.terminalBroadcastStop`, 컨텍스트 키 `dari.broadcasting`).

**설계:**
- 그룹 논리는 `src/terminal/broadcast.ts` (vscode 없음): `BroadcastGroup` 하나 (Tabby 처럼 한 번에 하나), `start` 는 열린 (연결된) 터미널만 받고 2개 미만이면 시작 안 함, 새로 시작하면 이전 그룹은 `replaced` 로 멈춤, `leave` (closed / disconnected) 후 2개 미만이면 `tooFew` 로 멈춤, `input(source, data)` 는 그룹 안의 다른 열린 터미널에만 `mirrorInput`, 그 사이 끊긴 터미널은 빠짐. 이벤트 (`started`·`left`·`stopped`) 를 UI 가 받음.
- `sshPty.ts` 변경은 최소: `handleInput(data, mirror = true)` 의 `open` 단계에서 입력 후 `inputBroadcast.input(this, data)`, 다른 터미널에서 온 입력은 `mirrorInput` (다시 퍼뜨리지 않음, 각 터미널의 Backspace 설정으로 변환), 세션 끝·다시 연결·닫기에서 `leave`, 안내 줄 `notice`, 탭 이름 앞 표시 `setNamePrefix` (동적 제목과 함께 유지). connecting·재연결 대기·종료 프롬프트 단계의 키는 그 터미널의 제어용이라 퍼뜨리지 않음.
- 무엇을 퍼뜨리나: 사용자가 VS Code 터미널에 준 입력 전부 (키, 붙여 넣기, bracketed paste, Ctrl+C/D). 퍼뜨리지 않음: xterm 이 스스로 보내는 응답 — 입력 조각 전체가 응답일 때만 (CPR `ESC[r;cR`, DSR, DA1/DA2, DECRPM, 창 보고 `t`, 키보드 프로토콜 `?u`, 포커스 `ESC[I/O`, OSC·DCS 응답, SGR/X10 마우스). 타이핑이 섞인 조각은 그대로 보내서 입력이 바뀌는 일은 없음. 알려진 모호함: Shift/Ctrl/Alt+F3 (`ESC[1;<mod>R`) 은 CPR 과 같은 모양이라 퍼뜨리지 않음.
- 확장 자신의 입력: sudo 비밀번호 (`typeSecretIfIdle`)·로그인 스크립트·처음 cd 는 채널에 직접 써서 원래 `handleInput` 을 거치지 않음 → 그 터미널에만. 서버 도구 (docker·서비스·방화벽·프로세스·패키지) 의 `sendText` 는 새로 만든 터미널 (아직 연결 중, 그룹 밖) 로만 가서 해당 없음. 스니펫은 `terminal.sendText` 대신 `asTypedInput` (sendText 와 같은 줄바꿈 변환) + `handleInput(…, false)` 로 보내서 퍼지지 않음. 동시 입력 중인 터미널에서 스니펫을 실행하면 "…에서만 / 동시 입력 중인 터미널 N개 모두" 를 묻고 (`broadcast: true|false` 인자로 생략), 모두면 각 터미널에 한 번씩 입력.
- UI (`src/ui/broadcast.ts`): 여러 개 선택 QuickPick (연결된 SSH 터미널만, 지금 터미널 미리 선택) → 호스트 목록이 있는 모달 확인 → 시작. 상태 표시줄 `⇉ Broadcasting to N terminals — click to stop` (warningBackground, 클릭 = 중지, 툴팁에 터미널 목록), 탭 이름 앞 `⇉ `, 시작·빠짐·중지 때 각 터미널에 안내 줄, 하나만 남아 멈추면 알림. 탭 색·아이콘은 VS Code API 로 만든 뒤에 바꿀 수 없어서 이름 표시로 대신. 인자 `{ terminals: 'all' | [이름], action: 'start' | 'stop', confirm: false }` (확인 생략은 `confirm: false` 일 때만), 결과로 그룹의 터미널 이름 목록.

**확인:** 단위 12개 (`test/unit/broadcast.test.ts`: 연결된 터미널만·2개 이상, 교체, 닫힘/끊김으로 빠지고 하나 남으면 멈춤, 사용자 중지, 리스너 해제, 자기 자신 빼고 모두에·Ctrl+C, 그룹 밖·중지 후 무시, 끊긴 터미널에 입력 안 함, 붙여 넣기·키 시퀀스는 그대로, 터미널 응답 16가지는 퍼뜨리지 않음, 섞인 조각은 그대로, `asTypedInput`). E2E 1단계 (같은 테스트 서버에 터미널 2개 → `terminals: 'all'` 로 시작 → 탭 이름 ⇉ → 한쪽 `sendText` 가 두 셸에 모두, Ctrl+C 도 → 스니펫 `broadcast: false` 는 한 셸에만, `true` 는 두 셸에 한 번씩 → 중지 후 이름 복원·한 셸에만 → 다시 켜고 하나 닫으면 저절로 멈춤). `npm test`·`npm run lint`·`npm run test:e2e` 통과. 실제 서버 여러 대에서 손으로 해 보기·vim 마우스·sudo 제안과 함께 쓰기는 수동 체크리스트에.

## 부록: 폴더를 압축해서 주고받기 (tar) — 2026-11-16

**추가 기능 (목록 밖):** 원격 폴더 **압축해서 내려받기…** (내 PC 폴더에 풀기 / .tar.gz 로 저장), 로컬 폴더 **서버로 압축해서 올리기…**, **폴더 업로드…** 에서 파일·폴더 200개 이상이면 tar 로 보내기 제안

**설계:** 런타임 의존성 추가 없음 (tar 형식은 직접, 압축은 Node `zlib`). `sftp/tarFormat.ts` — ustar 헤더 쓰기 (경로·링크 대상이 100바이트를 넘거나 크기가 8 GiB 이상이면 PAX `x` 헤더, uid/gid 0·이름 없음 → 푸는 사람 소유) 와 스트리밍 읽기 (ustar prefix, PAX `x`/`g`, GNU `L`/`K` 긴 이름, base-256 숫자, 체크섬 확인, 끝 표시 두 블록이 없으면 "중간에 끊김"), 싱크를 await 해서 역압 유지. `sftp/tarLocal.ts` — 폴더 묶기 (이름순, 심볼릭 링크는 링크로, Windows 는 권한이 없어 파일 644·폴더 755, 작은 파일은 16개 앞서 lstat·읽기, 1 MB 넘는 파일은 핸들로 나눠 읽기, 읽는 중 크기가 바뀌면 헤더 크기에 맞춰 자르거나 0 채움) 와 풀기 `LocalExtractor` (경로 검사: NUL·절대 경로·드라이브 문자·백슬래시·`..`·Windows 의 `:` 거부, 맨 위 폴더가 요청한 이름이 아니면 거부, 이미 있는 심볼릭 링크를 거치는 경로 거부 (lstat 한 폴더는 캐시), 파일은 `wx` (O_EXCL — 링크를 따라가지 않음) 로 쓰고 EEXIST 면 지우고 다시, 심볼릭 링크는 마지막에 만들어서 그 사이에 링크를 통해 쓰는 일이 없음, 하드 링크는 안쪽 파일 복사, 장치·FIFO 는 건너뜀, setuid/setgid 는 떼고 chmod·utimes, 폴더 권한·시각은 마지막에 깊은 것부터, 작은 파일 쓰기는 16개 동시 (같은 경로가 두 번 나오면 순서 유지), Windows 에서 링크 권한이 없으면 목록으로 알림). `sftp/tarTransfer.ts` — 서버 명령 (`echo @@dari-tar; command -v tar …; command -v gzip …; tar --version; tar --help` 로 GNU·BusyBox·bsdtar 구분, 내려받기 `tar -C <부모> -czf - --exclude=… -- <이름>`, 올리기 `mkdir -p -- <폴더> && tar -C <폴더> -xpzf -`, gzip 이 없으면 z 없이, 모든 경로 shellQuote, `/` 는 거부) 와 exec 채널 스트리밍 (`conn.openExec`, 받은/보낸 바이트·항목 진행, 취소는 채널 닫기, 저장할 때도 받는 흐름을 읽어 끝 표시까지 왔는지 확인). 빨리 끝나는 명령은 채널을 받기 전에 exit 를 보내서 'exit' 이벤트를 놓칠 수 있음 → close 이벤트 인자와 ssh2 의 `_exit` 기록도 봄. 실패 분류: No space left / Disk quota / GNU 의 "Wrote only N of M bytes" → 서버 디스크 가득 참, 127·not found → tar 없음, Permission denied·Read-only → 권한, 로컬 ENOSPC/EDQUOT → 내 PC 디스크 가득 참, 위험한 경로 → unsafe; GNU tar 가 읽지 못한 파일 등으로 0 이 아닌 값으로 끝나도 압축이 끝까지 왔으면 경고로만. UI `ui/archiveTransfer.ts`: 방식 고르기 → 뺄 것 (DEFAULT_IGNORE 중 선택, 없으면 전부) → probe → 저장 위치 → 이미 있으면 합치기 확인 → 진행 알림 (크기·항목·속도, 5번/초) → 결과 (파일 수·크기·SSH 로 보낸 양·초, 폴더 열기); 원격 폴더가 심볼릭 링크면 `cd && pwd -P` 로 실제 폴더를 묶음; tar 없음·기타 실패는 "파일 하나씩 (SFTP)" 버튼 (내려받기는 `dari.download`, 올리기는 `workspace.fs.copy`); 올린 뒤 `SftpFileSystemProvider.notifyChanged` (새로 추가, 캐시 무효화 + Created/Changed 이벤트) 로 탐색기 갱신. 세 번째 인자 `{ to | saveAs, exclude, merge }` / `{ host, remote, exclude, merge }` 로 창 없이 실행하고 요약을 돌려줌. 명령 등록은 `ui/sftpCommands.ts` (commands.ts 는 손대지 않음)

**확인:** 단위 16개 (`test/unit/tarTransfer.test.ts`: PAX 길이 경계, 짧은/긴 이름 헤더, 1·7·511·512·513 바이트 조각으로 읽기, GNU `L`·ustar prefix·base-256, 잘린·손상된·tar 아닌 입력, 경로 검사와 풀기 거부 (`..`·절대·다른 맨 위 폴더·바깥 하드 링크·링크 뒤 파일·이미 있는 정션), 폴더 왕복 (긴 이름·3 MB 파일·빈 폴더·시각·빼기·덮어쓰기), 정션/심볼릭 링크 저장, 하드 링크·FIFO, 개수 세기, Git Bash 의 GNU tar 1.35 와 서로 읽기, 명령 따옴표·probe·오류 분류), 통합 7개 (`test/integration/tarTransfer.test.ts`, 테스트 서버에 실제로 묶고 푸는 가짜 tar `tarFake.ts`: probe, 2000개 내려받기·node_modules 빼기·SFTP 비교, .tar.gz 저장, gzip 없는 서버로 올리기 (.git 빼기), 디스크 가득 참, tar 없음·폴더 없음, 취소 후에도 연결 사용 가능), E2E 1단계 (파일 1000개: `dari.downloadArchive`·`dari.uploadArchive` 를 실제 확장으로, 탐색기 목록이 바로 갱신됨; 같은 폴더를 `workspace.fs.copy` 로 SFTP 복사한 시간과 비교 — 내려받기 405 / 897 ms, 올리기 357 / 2917 ms), Docker 시나리오 31 (`npm run test:tar`, 14개: GNU tar 1.34·BusyBox 1.36 실제 서버에서 올리기·내려받기 md5, 권한·링크·긴 이름, 왕복, 디스크 가득 참·권한 오류; 2001개 시간 — 바로 연결 2.0~3.2배, 왕복 20 ms 지연에서 올리기 27~29배·내려받기 16~17배 빠름). 확인 못 함: bsdtar (macOS·FreeBSD) 서버 (probe 출력 구분만 단위 테스트), 이 PC 에서 심볼릭 링크 실제 생성 (권한 없음 → "만들지 못함" 경로만; 서버 쪽 링크는 Docker 로 확인), 내 PC 디스크 가득 참 (ENOSPC 분류만 단위 테스트), 8 GiB 넘는 파일 (PAX size 는 코드만), 화면 흐름 (QuickPick·저장 창·진행 알림 모양) 은 수동 체크리스트

## 부록: 호스트 간 비교 — 2026-11-16

**추가 기능 (목록 밖):** 다른 호스트와 비교 (sftp 파일·폴더 우클릭, 편집기 탭 메뉴, 명령 팔레트), 모든 호스트에서 비교 (한 파일을 여러 호스트에서 해시로 묶기)

**설계:** 스크립트·파싱·비교·묶기는 `sftp/hostDiff.ts` (vscode 없음, 단위 테스트), 화면은 `ui/hostDiff.ts`. 파일 비교는 두 `sftp://` URI 를 `vscode.diff` 로 (두 번째 호스트의 파일이 없거나 폴더면 먼저 오류), 제목 `nginx.conf (web1 ↔ web2)`, 경로가 다르면 `a (web1) ↔ b (web2)`. 두 번째 경로는 "같은 경로" 가 기본, "다른 경로 고르기…" 는 기존 원격 탐색기 (`askRemotePath`). 폴더 비교는 두 단계, 모두 `sh -s` 의 stdin 스크립트 (서버에 쓰는 파일·임시 파일 없음): (1) 목록 — `cd` 한 뒤 `find . -mindepth 1 -maxdepth D \( -name 제외… -o -name "*<줄바꿈>*" \) -prune -o …`, GNU findutils 면 `-printf 'f %s %T@ %P\n'` 와 링크 `'l 0 %T@ %P\n> %l\n'`, `-printf` 가 없으면 (BusyBox) `-exec stat -c 'f %s %Y %n' {} +` 와 링크마다 `readlink`. find·stat 오류는 같은 흐름으로 받아 (`2>&1`) 형식이 아닌 줄을 오류로 셈 (처음 5개 보관), `head -n 2·최대+2` 로 출력 제한 (기본 최대 20,000개, 넘으면 "처음 N개만"), 깊이 D 에 폴더가 있으면 `@@deep`, 쓸 수 있는 해시 도구 (`command -v` sha256sum·sha1sum·md5sum·cksum). (2) 비교 — 한쪽에만, 종류 다름 (파일↔링크), 링크 대상 다름, 크기 다름 은 바로 결정; 크기와 시각 (초) 이 같으면 해시 없이 같음 (rsync 기본과 같음, API 의 `verifyAll` 로 끌 수 있음); 크기만 같으면 두 서버에 공통인 가장 좋은 도구로 그 파일들만 해시 — 경로는 따옴표 붙인 here-document (`<<'@@DARI_PATHS_랜덤'`, 경로와 겹치지 않게) 로 넣고 `"$t" < "./$p"` 처럼 stdin 으로 읽혀서 도구 출력에 파일 이름이 나오지 않음 (GNU 의 `\` 이스케이프 문제 없음). 없음·폴더·읽기 불가 (`[ -r ]`, 도구 실패) 는 따로 표시 → "비교하지 못함". 공통 도구가 없으면 크기만 같은 파일은 "비교하지 못함". 여러 호스트는 각 호스트에서 파일 하나를 있는 모든 도구로 해시 (`wc -c` 크기도), 성공한 모든 호스트가 가진 가장 좋은 도구로 묶음 (없으면 가장 많은 호스트가 가진 도구, 나머지는 "공통 도구 없음"), 큰 묶음부터; 없음·폴더·읽기 불가·접속 실패는 따로. 동시에 6개 호스트. 호스트 고르기는 여러 선택 QuickPick 에 같은 그룹 호스트를 미리 골라 둠 (그룹이 없으면 직접 고름, 둘 이상). 결과 화면: 폴더는 QuickPick (요약 줄 = 보고서 열기, 제한 경고, 바뀜·한쪽에만·비교하지 못함 구분선), 고르면 비교 화면 / 한쪽 파일을 `preserveFocus` 로 열어서 목록이 열린 채로 (ignoreFocusOut); 여러 호스트는 읽기 전용 markdown 보고서 (`showOutput`). 설정 `dari.hostDiff.exclude` (기본 .git, node_modules — `find -name` 패턴이라 파일에도 적용), `dari.hostDiff.maxDepth` (기본 10). sudo 는 쓰지 않음 (설정 비교는 읽을 수 있는 파일 기준). 명령 인수 `{ hostA, pathA, hostB, pathB, action: 'report', verifyAll?, maxDepth?, exclude? }` / `{ host, path, hosts?, action: 'report' }` 는 화면 없이 결과, `action` 없이 주면 비교 화면 / 목록을 열고 결과도 돌려줌. 테스트 서버의 가짜는 스크립트의 `R='…'`·`-maxdepth`·`-name`·here-document 를 읽어 Node 에서 파일을 걷고 sha256/md5 를 계산

**확인:** 단위 14개 (`test/unit/hostDiff.test.ts`: GNU·BusyBox 목록 형식, 오류 줄, 없음/폴더 아님/권한 없음, 개수 제한, 스크립트 따옴표·제외·두 갈래, 해시 출력 (sha256/md5/cksum, 없음·폴더·읽기 불가·도구 실패), here-document 구분자, 도구 고르기, 두 폴더 비교 (크기·종류·링크·크기+시각·해시 같음/다름/읽기 불가/사라짐, 공통 도구 없음), 여러 호스트 묶기 (가장 좋은 공통 도구, 공통 없음), 그리고 이 PC 의 sh (Git Bash, GNU find·coreutils) 로 실제 스크립트 실행 — 제외·깊이·해시·없는 폴더·파일), E2E 1단계 (E2E 와 "Behind bastion" 두 호스트, /hostdiff/a ↔ /hostdiff/b: report 로 바뀜 [bigger.conf 크기, nginx.conf 내용]·한쪽에만·같음 2 (크기·시각 1, 해시 2)·.git 제외, 파일 report 같음/다름, 비교 화면의 두 URI 와 탭 제목, 폴더 목록 → 첫 줄로 보고서 탭, 모든 호스트 report 한 묶음·없는 파일), Docker 시나리오 32 (`npm run test:hostdiff`: Debian GNU ↔ Alpine BusyBox, 깊이 제한, sha256sum·md5sum·cksum 값이 GNU·BusyBox 에서 같음, 세 호스트 묶기 — 4건 모두 성공). 확인 못 함: 실제 VS Code 화면에서 QuickPick 을 눌러 보는 것 (호스트 고르기·경로 고르기·폴더 목록에서 파일 고르기는 E2E 에서 인수로만), 이름에 줄바꿈이 있는 파일 (목록에서 빠짐), sha256sum 도 cksum 도 없는 서버, 20,000개를 넘는 큰 트리의 시간

## 부록: 0.33.1 — 동시 입력 단축키 — 2026-11-16

**사용자 의견 반영:** "여러 터미널을 띄운 상태에서 단축키로 바로 적용되게" → `dari.terminalBroadcastToggle` (Ctrl+Alt+Shift+B, macOS Cmd+Alt+Shift+B, `terminalIsOpen` 일 때): 켜져 있으면 끄고, 아니면 연결된 모든 SSH 터미널로 고르기·확인 없이 시작 (두 개 미만이면 안내만)

**설계:** 터미널에 포커스가 있으면 VS Code 는 `terminal.integrated.commandsToSkipShell` 에 없는 명령의 단축키를 셸로 보냄 → `configurationDefaults` 로 이 명령을 그 목록 기본값에 넣음 (VS Code 의 내장 목록은 따로 있어 그대로, 사용자가 이 설정을 직접 바꿨다면 사용자 값이 이김 — README 에 안내). 고르기 화면이 있는 기존 명령과 확인 창은 그대로

**확인:** E2E 동시 입력 단계에 추가 — 명령 한 번으로 두 터미널 모두 ⇉ 표시·양쪽에 입력, 한 번 더 → 꺼짐·한쪽에만 입력, `commandsToSkipShell` 기본값에 명령이 있음, VS Code 기본 단축키 목록(`vscode://defaultsettings/keybindings.json`)에서 `ctrl+shift+alt+b` 를 쓰는 명령이 이 명령 하나뿐 (충돌 없음). 실제 키보드로 누르는 것은 자동 테스트로 못 함

## 부록: 보고 있지 않은 터미널 알림 (활동·완료) — 2026-11-16

**추가 기능 (11장 보류 목록에서 완료로):** Tabby 탭 메뉴의 "활동 알림"·"프로세스 완료 알림". 명령 **새 출력 알림** (`dari.terminalNotifyActivity`) / **출력이 멈추면 알림** (`dari.terminalNotifyQuiet`), 켜져 있으면 같은 자리에 **…끄기** (`…Off`, 컨텍스트 키 `dari.activeTerminalNotifyActivity`·`dari.activeTerminalNotifyQuiet`). SSH 터미널 탭 메뉴 `dari@7`·`dari@8`, 명령 팔레트 (지금 SSH 터미널). 설정 `dari.terminal.notifyQuietSeconds` (기본 5, 1~3600).

**설계:**
- 시간 논리는 `src/terminal/activity.ts` (vscode 없음): 터미널마다 `TerminalActivityWatch`. "보고 있음" (지금 터미널이고 창에 포커스) 은 UI 가 알려 줌. 새 출력 알림은 보지 않을 때 보이는 출력이 처음 나오면 한 번, 출력 멈춤 알림은 보지 않을 때 나온 출력 뒤로 정한 시간 동안 출력이 없으면 한 번 (출력이 올 때마다 타이머 다시 시작, 시간은 매번 설정에서 읽음). 둘 다 사용자가 터미널을 보면 다시 준비 (보는 동안의 출력은 대기 중인 멈춤 알림을 취소). 무엇을 세지 않나: 이스케이프 시퀀스·공백·벨만 있는 조각 (`hasVisibleOutput`: CSI, OSC — 조각 끝에서 잘린 것도, DCS/SOS/PM/APC, 2바이트 이스케이프를 빼고 제어 문자·공백·폭 없는 문자를 뺀 뒤 남는 것이 있는지), 보지 않게 된 뒤 1초 (`graceMs`) — xterm 이 스스로 보내는 포커스 아웃 보고 (`ESC[O`) 로 vim 같은 전체 화면 프로그램이 다시 그리는 출력. 확장의 안내 줄 (`notice`·연결/재연결 줄) 은 출력 훅을 거치지 않아 원래 해당 없음. 입력은 보지 않으므로 xterm 의 응답이 입력으로 가는 것도 상관없음.
- `sshPty.ts` 변경은 출력 훅 없이 이름 표시만: 기존 `hooks.output` (세션 로그용) 을 `ui/terminalSession.ts` 가 로그와 알림 둘에 나눠 줌. `setNamePrefix(prefix, name, owner = 'broadcast')` 로 표시가 주인별 (동시 입력 `⇉ `, 알림 `🔔 `, 주인 이름 순으로 `⇉ 🔔 이름`) 이라 한쪽을 꺼도 다른 쪽이 남음. `plainTerminalName` 이 붙였던 표시를 모두 떼어 이름을 비교 (동시 입력의 터미널 고르기도 이것으로).
- UI (`src/ui/terminalNotify.ts`): 켜진 터미널마다 watch 하나, `onDidChangeActiveTerminal`·`onDidChangeWindowState` 에서 보고 있는지 갱신, 닫힌 터미널은 정리. 알림은 `showInformationMessage` + **보기** (`terminal.show()`), 켜고 끌 때 상태 표시줄에 4초 안내. 인자 `{ terminal?: 탭 이름, enabled?: boolean }` (없으면 지금 터미널·켜고 끄기 번갈아), 결과 `{ terminal, activity, quiet, notified }`. 테스트용 숨은 명령 `dari.terminalNotifyStatus` (`{ terminal }` 은 그 터미널, 인자 없으면 켜진 터미널 모두).
- 한계: VS Code API 로는 터미널 패널이 숨겨졌는지 알 수 없어서, 패널을 닫아도 지금 터미널이고 창에 포커스가 있으면 "보고 있음" 으로 침.

**확인:** 단위 11개 (`test/unit/activity.test.ts`, `mock.timers` 로 가짜 시간: 보이는 출력 판정, 켜지 않으면 아무것도 안 함, 새 출력 한 번·본 뒤 다시, 1초 유예·보이지 않는 출력 무시, 보지 않는 중에 켜면 유예 없음, 멈춤 타이머 다시 시작·한 번만·본 뒤 다시, 멈추기 전에 보면 없음·보는 동안 출력은 시작 안 함, 시간을 매번 읽음·끄면 대기 취소, 둘 다 켜기, 처음부터 보지 않는 watch, dispose). E2E 1단계 (SSH 터미널에서 두 알림 켜기 → 탭 이름 `🔔 E2E` → 다른 터미널을 앞으로 → `sendText` 출력에 새 출력 알림, 1초 뒤 멈춤 알림 → 더 출력해도 그대로 → 끄면 🔔 사라짐). `npm test`·`npm run lint`·`npm run test:e2e` 통과. 실제 알림 창·**보기** 버튼·창 포커스·vim 다시 그리기는 수동 체크리스트에.

## 부록: SSH config로 내보내기 — 2026-11-16

**추가 기능 (목록 밖, DATA-26):** **호스트를 SSH config로 내보내기…** — 내 호스트를 OpenSSH `Host` 블록으로 써서 일반 `ssh`·`scp`·VS Code Remote-SSH 에서도 쓰게 함. 보낼 곳: `~/.ssh/config` (또는 `dari.sshConfigPath`) 의 관리 블록, 다른 파일, 클립보드, 새 문서

**설계:** 생성은 `config/sshConfigExport.ts` (vscode 없음). 별칭은 이름을 NFKD → 결합 문자 제거 → 소문자 → `[a-z0-9._-]` 밖은 `-` (OpenSSH 가 호스트 이름을 소문자로 비교하므로 소문자), 비면 주소에서, 겹치면 `-2`·`-3`; 내보내지 않는 `~/.ssh/config` 호스트 이름은 예약. 점프 호스트는 `findByRef` 로 찾아 내보낸 별칭으로, 고르지 않은 Dari 점프 호스트는 자동으로 함께 (연쇄도 각자 ProxyJump 로 이어짐), `~/.ssh/config` 호스트는 그쪽 별칭 그대로, `user@host:port` 는 그대로, 못 찾으면 주석. Dari 와 OpenSSH 모두 점프 호스트가 ProxyCommand 보다 우선 → 둘 다 있으면 ProxyCommand 는 주석. SOCKS/HTTP 프록시는 OpenSSH 에 없어 주석 + `# ProxyCommand nc -X 5|connect -x …` (설치 금지라 주석으로만), `remotePath` 는 scp·sftp·Remote-SSH 를 깨는 RemoteCommand 라 주석 처리한 RequestTTY/RemoteCommand. 값의 제어 문자는 공백으로 바꿔 새 지시어를 만들 수 없게, 공백·`#` 이 있으면 따옴표. 관리 블록 `# >>> Dari SSH >>>` / `# <<< Dari SSH <<<`: 있으면 그 줄들만 교체, 없으면 첫 `Host`/`Match` 위 (바로 위 주석 줄은 그 구역과 함께 아래로) — OpenSSH 는 먼저 읽은 값이 이기므로 끝에 붙이면 앞의 `Host *` 가 덮어씀; 구역이 없으면 끝에. 줄 끝 (CRLF/LF)·BOM 유지, 블록이 짝이 안 맞거나 두 개면 거부. 가져오기 (`profileStore`) 는 `Include` 펼친 뒤 관리 블록을 빼고 읽어서 내보낸 호스트가 목록에 두 번 나오지 않음. UI `ui/exportSshConfig.ts`: 호스트 QuickPick (그룹 구분선, 내 호스트 선택됨, `~/.ssh/config` 호스트는 선택 안 됨 + 이유), 호스트·그룹·"내 호스트" 우클릭은 그 호스트로 바로; 파일에 쓰기 전 `<파일>.dari-backup`, 새 파일은 폴더 700·파일 600. 인수 `{ hosts, destination, file }` 로 창 없이 실행, `{ hosts: [{ id, name, alias, addedAsJump }], text, file, backup, replaced }` 를 돌려줌

**확인:** 단위 7개 (`test/unit/sshConfigExport.test.ts`: 별칭, 왕복 — 내보낸 글을 기존 가져오기로 다시 읽으면 주소·포트·사용자·키 (공백 있는 Windows 경로)·점프·ProxyCommand·포워딩 4종 (IPv6·`*`)·에이전트·X11·keepalive·타임아웃·알고리즘이 같음, 점프 연쇄·예약 별칭·`user@[v6]:port`·못 찾은 점프, OpenSSH 에 없는 설정 주석, 줄바꿈으로 지시어 끼워 넣기 차단, 관리 블록 추가·교체·제거 (CRLF·BOM·Include·`Host *` 위), 빈 파일·구역 없는 파일·깨진 블록), E2E 1단계 (CRLF 파일에 `Behind bastion` 내보내기 → 점프 호스트 E2E 자동 추가·`ProxyJump e2e`·백업·기존 내용 그대로, `E2E` 만 다시 내보내기 → 블록 하나만 교체, 그 파일을 `dari.sshConfigPath` 로 읽으면 `other` 만 목록에), 이 PC 의 OpenSSH 10.6 `ssh -G -F` 로 내보낸 파일 확인 (모든 줄을 받아들이고, 공백 있는 키 경로·ProxyJump·포워딩·알고리즘이 그대로, 블록 뒤 `Host *` 의 `User root` 보다 내보낸 User 가 이김). 확인 못 함: 실제 `ssh`·`scp`·Remote-SSH 로 내보낸 별칭에 접속 (수동 체크리스트), macOS/Linux 의 파일 권한, QuickPick·저장 창 화면 흐름

## 부록: 호스트 현황 한눈에 보기 — 2026-11-16

**추가 기능 (목록 밖):** 여러 호스트의 상태를 표 하나로 (`dari.fleetOverview`, 명령 팔레트·호스트 목록 … 메뉴·그룹 우클릭), 탭의 새로 고침 (`dari.fleetRefresh`)·호스트 서버 상태 열기 (`dari.fleetHostStatus`)

**설계:** 스크립트·파싱·요약·순서·표는 `ssh/fleet.ts` (vscode 없음, 단위 테스트), 화면은 `ui/fleet.ts`. 스크립트는 `STATUS_SCRIPT_BRIEF` (서버 상태의 /proc·df 부분) 를 그대로 넣고 `@@dari-fleet 1` 표시와 섹션을 더함: `@@now` (`date +%s.%N || date +%s`, df 보다 먼저 — 걸린 NFS 로 df 가 느려도 시계는 정확), `@@init` (`/run/systemd/system` 과 systemctl 이 있으면 systemd, 아니면 `/proc/1/comm`), `@@failed` (systemd 일 때만 `systemctl list-units --state=failed --no-legend --plain --no-pager` 와 `#rc $?` — 실패하면 0개가 아니라 "모름"), `@@reboot` (패키지 업데이트와 같은 신호: reboot-required + .pkgs, openSUSE `/run/reboot-needed`, rpm 의 가장 새 kernel ≠ uname -r, pacman 의 linux 가 있는데 `/usr/lib/modules/$(uname -r)` 없음). 파싱은 서버 상태의 `parseStatus` 와 `sections` (이번에 export) 를 그대로 씀. 시계 차이: 서버가 시계를 읽은 때는 exec 보낸 시각과 받은 시각 사이이므로 그 창 안이면 0, 밖이면 창까지의 거리 (최소값), 소수점이 없으면 (BusyBox 의 `%N` 은 빈 문자열 → "1794801231.") 1초 넓게, 정수 초로. 기준 `FLEET_LIMITS`: 디스크·메모리 80/90%, 스왑 50/80%, CPU 당 1분 부하 1/2, 시계 5/60초; 실패 유닛·재부팅 필요는 경고. 순서: 읽지 못함 → 심각 → 경고 → 정상 → 취소, 같은 상태면 심각 수·문제 수·가장 나쁜 숫자·이름. 표는 글자 폭을 셈 (한글·CJK 2칸), 열 오른쪽 맞춤, 나쁜 값 뒤에 ` !`/` !!`, 읽지 못한 호스트는 상태 뒤에 이유만 (다른 열 폭에 영향 없음), 아래 "자세히" 에 문제 문장. 한 호스트 읽기 `readHost` 도 vscode 없는 모듈에: 연결 참조를 받고 (연결 안 됐으면 connect), 스크립트에 20초 제한, 실패는 예외가 아니라 줄 — `classifyError` 가 ssh2 의 `level` (client-authentication·client-timeout), Node 의 `code` (ECONNREFUSED·EHOSTUNREACH·ENOTFOUND…), TimeoutError·CancelledError, 영어 문구 순으로 인증 실패·시간 초과·연결 안 됨·취소·오류를 가림. 번역된 메시지로는 구분할 수 없어 `ssh/connection.ts` 의 인증 실패·연결 시간 초과 오류에 `level` 을 남기도록 함 (두 줄). UI 는 `multiRun.ts` 의 `PARALLEL` (5) 과 `preselected` (그룹·선택한 호스트) 를 export 해서 재사용, `mapLimit` 와 `manager.acquire(profile, { shared: true })` 로 여러 호스트에서 명령 실행과 같은 방식. 호스트 고르기는 여러 선택 QuickPick 에 "모든 호스트"·그룹 (하위 포함, 호스트 수)·호스트 (`selectHosts`·`groupCounts`), 그룹 우클릭은 읽기만 하니 묻지 않고 바로. 결과는 `showOutput` 읽기 전용 탭 (log 언어), `outputDocument.ts` 에 `updateOutput` (내용 바꾸고 onDidChange) 을 더해 새로 고침이 같은 탭을 고침. 탭 오른쪽 위 단추는 `resourcePath in dari.fleetDocs` (열린 표 탭 경로 목록 컨텍스트 키) 일 때만; 탭을 닫으면 (`tabGroups.onDidChangeTabs` — 언어를 바꿀 때 닫힘/열림 이벤트가 생겨서 문서 닫힘 이벤트는 쓰지 않음) 잊음. 호스트 서버 상태 열기는 새로 고침 + 줄 목록 (상태 아이콘, 요약, 문제) → `openServerStatus`. 읽지 못한 호스트가 있으면 경고 알림 하나. 명령 인수 `{ hosts, profileIds, group, all, show }` 는 고르기 없이 실행하고 줄들 (나쁜 것 먼저) 을 돌려줌

**확인:** 단위 24개 (`test/unit/fleet.test.ts`: 스크립트 구성 (상태 스크립트 포함, 시계가 df 보다 먼저, 쓰기 명령 없음), 이 PC 의 sh (Git Bash) 로 실제 실행 → 파싱, 실패 유닛 (`●` 있든 없든)·systemctl 실패, BusyBox 시계 형식 4가지, 재부팅 신호 4가지, 시계 차이 창 계산, 오류 종류 12가지, 정상·경고·심각 표시, 스왑 없음·systemd 없음·/proc 없음, 순서, 표 (열 맞춤, 표시, 자세히), 한글 폭, 호스트 고르기, `readHost` 를 가짜 연결로 — 성공 후 unref, 연결 거부·acquire 예외, 스크립트 시간 초과, 취소, 스크립트가 아닌 출력), E2E 1단계 (테스트 서버의 가짜 `@@dari-fleet`: 4코어·/var 93%·실패 유닛·재부팅·시계 5분 늦음; E2E·Behind bastion + 닫힌 포트의 "Down host" → 줄 순서 [Down host 연결 안 됨 ECONNREFUSED, Behind bastion 심각, E2E 심각], 값과 문제, 탭의 표, `dari.fleetRefresh` 가 같은 탭에서 다시 읽음, `dari.fleetHostStatus` 목록에서 고르면 "상태: Behind bastion" 패널, `{ group: 'Fleet', show: false }` 는 하위 그룹 호스트만·탭 없음), Docker 시나리오 33 (`npm run test:fleet`: Debian 12 systemd·Alpine BusyBox·Rocky 9 rpm + 틀린 비밀번호·닫힌 포트·응답 없는 서버를 실제 ConnectionManager 로 — 5건 모두 성공). 확인 못 함: 실제 시계가 틀린 서버 (컨테이너는 호스트 커널의 시계를 씀 — 계산은 단위·E2E), 진짜로 가득 찬 디스크·높은 부하 (가짜 출력으로만), RPM 커널이 실제로 새로 깔린 서버와 Arch, OpenRC 의 crashed 서비스 (systemd 아니면 "-"), 화면에서 단추를 눌러 보는 것 (수동 체크리스트)

## 부록: authorized_keys 관리 — 2026-11-16

**추가 기능 (목록 밖):** 서버 도구 **authorized_keys 관리…** (`dari.authorizedKeys`, `dari.serverTools` 의 `2_manage@9`, 사용자 계정 다음): 로그인 계정의 `~/.ssh/authorized_keys`·`authorized_keys2` 목록, 키 추가·지우기, 텍스트로 열기, 다른 계정 보기 (root·`sudo -n`, 보기 전용)

**설계:** 파싱·지문·편집·스크립트는 `ssh/authorizedKeys.ts` (vscode 없음, 단위 테스트), 화면은 `ui/authorizedKeys.ts`. 줄 파싱은 sshd 와 같은 순서 — 줄 처음이 알려진 키 형식이면 키, 아니면 따옴표 밖 첫 공백까지를 옵션으로 건너뛰고 다시 (`\"` 이스케이프, 따옴표 안 쉼표·공백). 키 데이터는 base64 를 풀어 첫 문자열이 형식과 같은지, 형식별 필드 수가 정확한지 (ed25519 는 32바이트) 확인해서 잘린 키를 잡음; 모르는 형식도 데이터 안 형식 이름이 같으면 키로 인정. 옵션은 OpenSSH 9 목록으로 검사 — 모르는 옵션·값이 필요한데 없음·값이 없어야 하는데 있음은 경고 (sshd 가 줄을 무시). 빈 줄·주석·잘못된 줄 (이유와 함께) 은 모두 남겨서 보여 주고, 편집은 해당 줄만 빼거나 끝에 붙이고 나머지는 바이트 그대로 (CRLF·마지막 줄바꿈 없음 포함). 지문은 blob 의 SHA256 base64 (패딩 없음), 크기는 RSA n·DSA p 의 비트 수·ECDSA 곡선·ed25519 256 — `ssh-keygen -lf` 와 같은 줄 (`keygenLine`). 읽기 스크립트 (`sh -s`): `getent passwd` (없으면 /etc/passwd) 로 홈, 다른 계정이면 root 거나 `sudo -n true` 가 될 때만 `sudo -n sh -c`, 실패하면 `@@sudoerr 코드 메시지` (→ `classifySudoError`); 파일 내용은 `cat` 뒤에 실행마다 다른 끝 표시 `@@end-<nonce>` 를 붙여 바이트 그대로 받고 (해시는 이 PC 에서 계산), `stat -c` / `stat -f` 로 권한·uid·gid, 심볼릭 링크·쓰기 가능 여부; `sshd_config`·`sshd_config.d/*.conf` 에서 관련 키워드 줄만 (`awk`) → Include 를 제자리에 펼치고 첫 값이 이김, 주 파일의 Match 에서 멈춤 → PasswordAuthentication·KbdInteractiveAuthentication·AuthenticationMethods (모든 목록에 publickey 면 키 필수) 로 "비밀번호 로그인 yes/no/모름" (주 파일을 못 읽으면 모름). 쓰기 스크립트: 기대 해시 (sha256 과 POSIX cksum 둘 다 보냄 — 서버에 sha256sum 이 없으면 cksum, 이 PC 의 cksum 구현은 CRC-32 + 길이) 와 비교 → 심볼릭 링크·쓸 수 없음·다른 uid 소유면 거부 → 같은 폴더에 `mktemp` (없으면 noclobber 로 `$$`) → 내용 → 원래 권한 (그룹·다른 사람 쓰기 권한은 뗌)·그룹 → `cp -p` 로 `.dari-bak` → 해시를 한 번 더 확인 → `mv -f` → `restorecon` (있으면). 파일이 없으면 `~/.ssh` 를 700 으로 만들고 600 으로. 결과는 `@@result ok|changed|symlink|readonly|owner|failed`. "이 연결이 로그인한 키": `SshConnection.authInfo` 를 새로 둠 — 인증 요청마다 무엇을 보냈는지 기억했다가 ready 때 확정 (키 파일은 개인 키에서 공개 키 blob, 에이전트는 ssh2 의 `createAgent` 로 만든 에이전트의 `sign` 을 감싸서 마지막으로 서명한 키 — ssh2 는 서버가 PK_OK 로 받아들인 키만 서명을 요청하므로 그 키가 로그인한 키). 지우기 검사 `checkRemoval`: 로그인한 키 (같은 키가 다른 줄·authorized_keys2 에 남으면 아님)·마지막 키·비밀번호 로그인 (비밀번호·keyboard-interactive 로 접속했으면 yes) → 위험하면 강한 경고 (API 는 `force: true` 필요), 마지막 키인데 비밀번호 로그인 no, 또는 로그인한 마지막 키인데 비밀번호 로그인 모름이면 거부. UI: QuickPick (파일별 구분선에 권한·링크·상태, 키 줄 = 주석·형식 크기·지문·옵션·경고, ★ = 로그인한 키, 이 PC 의 `.pub` 이름), 위쪽 버튼 키 추가·다른 계정·텍스트로 열기·새로고침, 줄 버튼 지문 복사·지우기, 줄을 고르면 지문/줄 복사·지우기; 추가는 `~/.ssh` 의 `.pub` (이미 서버에 있음 표시)·파일 고르기·붙여 넣기 (입력 칸에서 검사), 모달 확인; 바꾼 뒤에는 다시 읽어 목록을 다시 띄움. 명령 인수 `{ host | profileId, user?, action: 'report' | 'add' | 'remove' | 'open', key?, keyFile?, fingerprint?, file?, line?, force? }` — report 는 `keyInUse` (지문)·`authMethod`·줄마다 `inUse` 포함, remove 는 `{ removed, backup }` 또는 `{ refused: 'lastKey' | 'risky' | 'notFound', check }`

**확인:** 단위 25개 (`test/unit/authorizedKeys.test.ts`: ssh-keygen 으로 만든 ED25519·RSA 3072·ECDSA 384 키의 `ssh-keygen -lf` 줄과 같음, 따옴표 안 쉼표·이스케이프·restrict 옵션, 주석·빈 줄·CRLF·앞 공백, 잘못된 줄 11가지 (데이터 없음, base64 아님, 다른 형식의 blob, 잘린 blob, 닫히지 않은 따옴표, 옵션만, 모르는 형식, 빈 옵션, 따옴표 없는 값, 쉼표로 끝남), 옵션 경고 3가지·대소문자, 모르는 형식 인정, 줄 지우기·붙이기 바이트 보존, 붙여 넣은 키 검사 (개인 키·줄바꿈으로 잘린 키 거부), 지우기 검사 (다른 키·로그인한 키·마지막 키·비밀번호로 접속·모름·authorized_keys2 의 사본), sshd 설정 (Include 위치·첫 값·Match·기본값·`=` 형식·ChallengeResponse·AuthenticationMethods·AuthorizedKeysFile·못 읽음), 읽기 스크립트 (sudo 는 모두 -n, 쓰는 명령 없음), 출력 파싱 (끝 표시와 같은 줄이 내용에 있어도, 빈 파일, 마지막 줄바꿈 없음, 링크·쓰기 불가, sudo 오류, 없는 계정), POSIX cksum (Git Bash `cksum` 값), 쓰기 스크립트 (따옴표, 해시 두 번, 백업이 mv 앞, mktemp), 결과 파싱). E2E 1단계 (가짜 서버: 키로 접속한 연결의 키가 `keyInUse`·줄의 `inUse`, 옵션·잘못된 줄, 추가 (`restrict` 옵션 유지, 백업, 두 번째는 건너뛰고 쓰지 않음, 키가 아닌 텍스트 거부), 로그인한 키 지우기 → `risky`, 다른 키·잘못된 줄 (줄 번호) 지우기, 쓰기 직전에 바뀐 파일 → 그대로, 마지막 키 → `force` 여도 `lastKey`, 다른 계정 sudo 보기 전용·바꾸기 거부·없는 계정, 텍스트로 열기, 목록 열기). Docker 시나리오 34 (`npm run test:authkeys`, 8개 모두 성공: Debian 12·Alpine BusyBox 실제 sshd 로그인으로 추가·지우기 확인, 권한·그룹·백업, 바뀐 파일 감지 (sha256sum·cksum), 링크·소유자·읽기 전용 거부, 다른 계정 sudo -n·password 분류, `sshd -T` 와 같은 설정 판단, Git for Windows ssh-agent 로그인 키 표시). 확인 못 함: 실제 VS Code 화면에서 QuickPick 버튼·모달을 눌러 보는 것 (E2E 는 인수로만; 수동 체크리스트에), Windows OpenSSH 에이전트 (named pipe — 같은 `createAgent` 경로라 동작은 같을 것), SELinux 서버의 `restorecon`, `AuthorizedKeysFile` 이 다른 파일을 가리키는 서버 (표시만, 그 파일은 다루지 않음)

## 부록: Ansible 인벤토리 / CSV에서 가져오기 — 2026-11-16

**추가 기능 (목록 밖, DATA-27):** **Ansible 인벤토리 / CSV에서 호스트 가져오기…** (`dari.importInventory`, 명령 팔레트·호스트 목록 … `2_misc`·그룹/"내 호스트" 우클릭 `3_edit@10`) — 파일·클립보드·지금 편집기 → 그룹별 미리 보기 (여러 개 선택) → 가져올 그룹 (`pickGroup` 재사용, 그룹 우클릭이면 그 그룹) → `addHosts` 한 번 (+ 갱신이면 `updateHosts` 한 번)

**설계:** 파싱·변환·계획·요약은 `config/inventoryImport.ts` (vscode 없음), 화면은 `ui/importInventory.ts`. INI 는 Ansible ini 플러그인처럼 호스트 줄을 shlex (POSIX, `#` 주석) 로 나누고 `:vars` 는 첫 `=` 로 나눠 감싼 따옴표만 벗김, `:children` 은 한 줄에 그룹 하나. YAML 은 이미 있는 `js-yaml` 의 `DEFAULT_SCHEMA` 에 `!vault` (값 대신 표시 객체)·`!unsafe` 만 더한 스키마 — 새 의존성 없음, JS 타입 없음. CSV 는 RFC 4180 (따옴표 안 구분자·`""`·줄바꿈), 구분자는 머리글 줄에서 따옴표 밖 `,` `;` 탭 중 가장 많은 것, BOM 제거, 열 이름은 소문자·공백/`_`/`-` 제거 후 별칭 표. 호스트 범위는 Ansible 과 같이 앞 0 이 있으면 자리수 유지 (끝도 같은 자리수여야 함), 글자 범위, 간격, 여러 범위는 곱, 1만 개 제한. `host:port` 는 호스트 변수 `ansible_port` 로 (줄 안 변수가 그 뒤에 덮어씀). 변수 합치기는 Ansible `sort_groups` 처럼 깊이 (all 에서 가장 긴 경로) → 이름 순으로 그룹 변수를 쌓고 호스트 변수가 마지막. Dari 그룹 경로는 호스트가 직접 들어 있는 그룹 중 가장 깊은 것에서 첫 상위 그룹을 따라 all·ungrouped 직전까지 (`/` 는 `∕`). children 순환은 찾아서 한 번만 알리고 그 마지막 연결만 무시. `ansible_ssh_common_args`/`extra_args` 를 먼저 읽고 전용 변수 (`ansible_port`·`ansible_user`·키) 가 이김, 호스트의 args 는 그룹의 args 를 통째로 대신 (Ansible 변수 덮어쓰기와 같음). `ansible_connection` 이 ssh·paramiko·smart·network_cli 가 아니면 제외. 비밀 값: 이름 목록 (`ansible_password`·`ansible_ssh_pass`·`ansible_become_pass`·`ansible_sudo_pass`·키 암호 등) + `ansible_*` 중 pass/secret/token 이 든 이름 + 값이 vault 인 모든 변수 + CSV 의 password·secret·token 열 → 값은 어디에도 남기지 않고 요약에 이름과 호스트만. 중복은 주소 (대소문자 무시)·포트·사용자로 판단, 내 호스트는 건너뛰기/갱신 (키·점프·ProxyCommand·에이전트만 바꾸고 이름·그룹·id 유지), `~/.ssh/config` 호스트는 항상 건너뜀, 같은 가져오기 안에서 두 번 나오면 첫 것만. 파일 전체가 `$ANSIBLE_VAULT;` 면 복호화 안내 오류. 명령 인수 `{ file | text, format, hosts, group, duplicates, show }` 이면 묻지 않고 결과 (`added`·`updated`·`skipped`·`problems`·`summary`) 를 돌려줌

**확인:** 단위 22개 (`test/unit/inventoryImport.test.ts`: 범위 (앞 0, 빈 시작, 글자, 간격, 여러 범위, 잘못된 7가지), shlex, ssh 인수 (ProxyJump 여러 개·ProxyCommand 따옴표·`-o Key value`·모르는 옵션 보고), INI 그룹·children·범위·`host:port`·줄 번호, 우선순위 (all:vars < 상위 < 하위 < 호스트, `host:port` 가 all:vars 의 포트를 이김), 비밀 값이 결과 어디에도 없음, 잘못된 줄 7종의 줄 번호, children 순환, vault·템플릿, YAML 같은 시험 + 가장 깊은 그룹 + 문법 오류 줄 번호 + 구조 문제 경로 + `!!js/function` 거부, CSV (`;`·BOM·`""`·따옴표 안 구분자·줄바꿈·탭·열 별칭·칸이 많은 줄·포트 오류·host 열 없음·닫히지 않은 따옴표), 형식 감지, 계획 (건너뛰기·갱신·두 번·`~/.ssh/config`), 요약에 값 없음). E2E 1단계 (INI 를 `Imported` 그룹에 → `Imported/prod/web`·`prod/db`, 점프 호스트, 비밀번호 없음, `local` 제외, 잘못된 줄 번호; 다시 하면 모두 건너뜀; `;` CSV (BOM·따옴표·비밀번호 열) → `Imported/Lab`·`Imported`, 이미 있는 호스트 건너뜀; `duplicates: "update"` → 점프 호스트만 바뀌고 이름·그룹 유지). 확인 못 함: 실제 화면에서 QuickPick·그룹 고르기·모달을 눌러 보는 것 (E2E 는 인수로만; 수동 체크리스트에), 실제 대형 인벤토리 (수천 대) 의 미리 보기 속도, `ansible-inventory` 와의 결과 비교 (Ansible 을 설치하지 않음)

## 부록: 웹 서버 (nginx / Apache) — 2026-11-16

**추가 기능 (목록 밖):** 서버 도구 **웹 서버 (nginx / Apache)…** (`dari.webServer`, `dari.serverTools` 의 `2_manage@10`, authorized_keys 관리 다음, 명령 팔레트): nginx·Apache 의 버전·상태·설정 시험, 사이트 목록, 설정 파일 열기, 설정 시험, 다시 읽기 (시험 통과 뒤에만), Debian 사이트 사용·사용 안 함, 접근·오류 로그 따라가기

**설계:** 스크립트·파싱·단계는 `ssh/webServer.ts` (vscode 없음, 단위 테스트, Docker 에서 받은 실제 출력으로), 화면은 `ui/webServer.ts`. 목록 스크립트 하나 (`sh -s`): PATH 에 sbin 을 더하고 (일반 계정 PATH 에는 nginx·apache2 가 없음), root 작업은 `asroot` (root 면 그대로, 아니면 `sudo -n`). 설정 시험은 root 로 먼저, sudo 가 안 되면 (`^sudo:`·password·sudoers… 로 판단) 계정으로 다시 — nginx 는 root 가 아니면 pid 파일·로그를 못 열어 실패하므로 그 실패 (Permission denied 등) 는 "모름" 으로 침 (설정이 틀렸다고 하지 않음). nginx: `nginx -V` 에서 버전·`--conf-path`·`--prefix`·로그 경로 (Debian 빌드는 `--error-log-path=stderr` → 버림), 시험이 통과하면 `nginx -T` (파일별 `# configuration file …:` 로 나눔, 마지막 빈 줄 제거), 아니면 설정 폴더의 파일들 (`nginx.conf`, `*.conf`, conf.d, sites-enabled, snippets, default.d, modules-enabled) 을 읽음; 어느 쪽이든 include 는 TS 에서 따라감 (설정 폴더 기준 glob → 읽은 파일 중에서, 정렬, 깊이 12). 설정 문법은 작은 토크나이저 (단어·따옴표·`;`·`{`·`}`·`#` 주석·`${var}`, 줄 번호) — http·stream 의 `server` 블록만 사이트 (upstream 의 `server` 는 블록이 아님), listen (없으면 80)·server_name·root (server → 상속 → location 순)·proxy_pass·fastcgi/uwsgi/grpc_pass·ssl_certificate (상위에서 상속, 상대 경로는 `tlsCertificates.ts` 의 `configPath` 를 export 해서 재사용)·access_log/error_log (아래 단계가 있으면 덮어씀, off·syslog·변수는 뺌). Apache: `apache2ctl` (Debian) 이 있으면 그것으로 `-v`·`-S`·`configtest` (apache2 는 envvars 가 필요), RHEL 은 apachectl 이 `-S` 를 거부해서 `httpd -S`. 사이트는 설정 파일을 줄 단위로 (`\` 줄 이음, 따옴표, 대소문자 무시) `<VirtualHost>` 마다 ServerName·ServerAlias·DocumentRoot·ProxyPass (`/api → url`, `<Location>` 안은 url 만)·SSLCertificateFile·ErrorLog·CustomLog, `${APACHE_LOG_DIR}` 는 envvars 에서, 상대 경로는 ServerRoot 기준; 읽힌 것은 `-S` 의 `(파일:줄)` 로 표시 (없으면 sites-enabled·conf.d 는 읽힌 것으로). VirtualHost 가 차지하지 않은 `Listen` 포트가 있으면 메인 서버 줄 — `<IfModule>`·`<IfDefine>` 안의 Listen 은 셈하지 않음 (Debian ports.conf 의 `Listen 443` 은 mod_ssl 이 있을 때만). Debian `sites-available`·`sites-enabled` (링크 대상을 sites-enabled 기준으로 풀어서) → 꺼진 사이트는 따로 읽어서 "사용 안 함" (http 안에 include 된 것처럼), 켜진 것은 sites-enabled 쪽 경로로 한 번만. 파일 읽기는 `cat` (못 읽으면 `sudo -n cat`), 줄마다 `|` 를 앞에 붙여 출력 표시와 섞이지 않게, 파일당 256 KB·덤프 8 MB 제한; 없는 경로는 가장 가까운 있는 폴더를 들어갈 수 있으면 sudo 없이 건너뜀 (비밀번호가 필요한 계정에서 sudo 오류가 쌓이지 않게). 상태는 systemd 가 돌고 유닛이 loaded 면 `is-active`·`is-enabled`, 그리고 `/proc/*/comm` 으로 프로세스가 도는지 (pidof 없이). 바꾸는 일은 단계 목록을 root 로 실행하는 스크립트 (`actionScript`): 단계마다 출력과 종료 코드, 실패하면 거기서 멈춤 — 다시 읽기는 [시험, 다시 읽기] 라서 시험이 실패하면 다시 읽지 않음. 다시 읽기는 systemd 유닛이 active 면 `systemctl reload`, 아니면 `nginx -s reload`, Debian `apache2ctl graceful`, 그 밖은 `httpd -k graceful` (RHEL apachectl 의 graceful 은 systemctl 을 부름). 사이트 사용은 nginx `ln -s sites-available/x sites-enabled/x`, 사용 안 함은 링크일 때만 `rm` (복사한 파일이면 거부), Apache 는 `a2ensite -q`·`a2dissite -q` (`.conf` 뗀 이름, 이름 검사); 바꾼 뒤 [바꾸기, 시험] → 통과하면 다시 읽기를 묻고, 실패하면 시험 출력 탭 + **되돌리기** (반대 단계 + 시험). sudo 가 비밀번호를 원하면 `classifySudoError` 로 가려서 같은 단계를 `sudo a && sudo b` 로 터미널에 넣도록 제안 (`services.ts` 의 `runInTerminal` 을 export 해서 재사용). 로그: 먼저 읽을 수 있는지 (`[ -r ]` → 아니면 `sudo -n tail -c 1` — `tail -n 0` 은 파일을 열지도 않아 없는 파일도 성공으로 나옴) → `followLogScript` 를 `openStreamTerminal` (PTY) 로, 비밀번호가 필요하면 터미널 제안, 없으면 "아직 없음". 설정 파일 열기는 `sftpUri` 를 그 줄에 선택해서 (`showTextDocument`). UI 는 QuickPick (서버마다 구분선, 서버 줄 = 버전·상태·시험, 사이트 줄 = 이름·listen·root·→ 프록시·인증서·파일:줄, 줄 버튼 파일 열기·접근 로그·시험), 서버/사이트를 고르면 동작 목록. 명령 인수 `{ host | profileId, action: 'report' | 'test' | 'reload' | 'enable' | 'disable' | 'open' | 'logs', server?, site?, log?, file?, line?, reload? }` — 두 서버가 다 있고 `site` 도 없으면 `server` 필요, 결과 `{ ok, problem?: 'password' | 'denied' | 'test' | 'failed', message?, steps, reloaded }`

**확인:** 단위 19개 (`test/unit/webServer.test.ts`, 데이터는 `test/fixtures/webserver/` 의 Docker 실제 출력 5개: Debian 12 ops·subroot·깨진 설정, Rocky 9 ops·subroot — 스크립트 구성 (설치 명령 없음), nginx 문법·`nginx -T` 나누기·include glob, Apache 낱말·`-S`·envvars, Debian 사이트 5개 (include 의 snippets 인증서, 상속 로그, 꺼진 사이트)·Apache 3개 (IfModule 안 Listen), subroot 의 "모름"·파일에서 같은 사이트, 깨진 설정, Rocky 의 conf.d·메인 서버·실패한 시험·ServerRoot 기준 로그, 시험·다시 읽기·사이트 단계 (이름 검사, 링크 아닌 파일 거부), 단계 스크립트·결과 파싱·터미널 명령, 로그 스크립트). E2E 1단계 (가짜 서버가 Debian 실제 출력을 돌려주고 단계는 작은 모델: report, 두 서버라 `server` 없는 시험은 오류, 시험 탭, 다시 읽기 [시험, systemctl reload nginx], 깨진 설정에서 Apache 다시 읽기 → `test`·다시 읽기 없음·탭, static 사용 [ln -s, 시험], blog 사용 안 함 + `reload: true` [a2dissite, 시험, 시험, reload], 없는 사이트, sudo 비밀번호 → `password`, 설정 파일이 `sftp://` 로 2번째 줄에서, sudo 로 로그 따라가기 터미널 → Ctrl+C, 없는 로그, 목록 열기). Docker 시나리오 37 (`npm run test:webserver`, 13건 모두 성공: Debian 12 systemd + nginx 1.22.1·Apache 2.4.71, Rocky 9 systemd 없음 + nginx 1.20.1·httpd 2.4.62 — 위 표 참고, MainPID·포트·워커 PID 로 실제 다시 읽기 확인, 설치 없음). 확인 못 함: 실제 VS Code 화면에서 QuickPick·확인 창·**되돌리기**·**다시 읽기** 버튼을 눌러 보는 것 (E2E 는 인수로만, 수동 체크리스트에), Rocky 의 systemd 아래 `systemctl reload httpd` (컨테이너에 systemd 없음 — 경로는 Debian 의 apache2 와 같음), nginx stream 블록 (모듈이 없는 이미지), openSUSE·Arch·FreeBSD 의 다른 설정 위치 (`/etc/apache2` 가 Debian 이 아닌 openSUSE 는 a2ensite 가 없어서 사이트 바꾸기는 안 보임), Lua 블록처럼 중괄호가 들어간 설정, 아주 큰 설정 (덤프 8 MB 넘으면 잘림)

## 부록: Docker Compose 프로젝트 — 2026-11-16

**추가 기능 (목록 밖):** 서버 도구 **Docker Compose 프로젝트…** (`dari.dockerCompose`, `dari.serverTools` 의 `2_manage@4`, Docker 컨테이너 다음 — 뒤 항목은 하나씩 밀림), Docker 컨테이너 목록 위쪽의 레이어 버튼으로도

**설계:** 스크립트·파싱·명령 만들기는 `ssh/compose.ts` (vscode 없음, 단위 테스트), 화면은 `ui/compose.ts`. 목록 스크립트 (`sh -c`): `$D compose version` 이 되면 `@@tool docker compose`, 아니면 `command -v docker-compose` 로 `@@tool docker-compose`, 둘 다 없으면 `@@tool none` → `$D ps -a -q --no-trunc --filter label=com.docker.compose.project` (실패하면 그 종료 코드로 끝내서 권한·데몬 문제를 구분) → `$D inspect --format` 한 번으로 컨테이너마다 JSON 한 줄 (`.Id`·`.Name`·`.Config.Image`·`.State` 전체·`.Config.Labels`). `.State.Health` 를 따로 꺼내면 Docker 29 에서 healthcheck 없는 컨테이너가 "map has no entry for key Health" 오류라서 `.State` 를 통째로 받음 (시나리오 준비 중 발견). `docker ps --format '{{json .}}'` 의 `Labels` 는 쉼표로 이은 문자열이라 쉼표가 든 `config_files` 를 나눌 수 없어 쓰지 않음. 파싱: 프로젝트 이름별로 묶고 one-off (`compose run`) 컨테이너는 뺌, `config_files`·`environment_file` 은 쉼표로 나누고 상대 경로 (v1) 는 working_dir 기준, 서비스는 정렬, 컨테이너는 서비스·번호 순, running·unhealthy 수, 끝난 컨테이너의 종료 코드. 명령: `cd <폴더> && [sudo -n] docker compose|docker-compose --project-directory <폴더> -f <파일>… [--env-file <파일>…] -p <이름> <동작> 2>&1` — 경로는 모두 `shellQuote`, 이름은 compose 규칙 (`^[a-z0-9][a-z0-9_-]*$`) 이 아니면 예외, up·pull 은 파일 라벨이 없으면 예외, ps 는 v2 만 `-a` (v1 은 기본이 전부이고 오래된 v1 에는 `-a` 가 없음). docker 를 sudo 로 쓰는 호스트면 `sudo -n docker compose` / `sudo -n docker-compose`. 권한 판단은 Docker 컨테이너의 목록 함수를 `runDocker` (스크립트를 받아 docker → permission 이면 sudo -n docker, 호스트별 기억) 로 일반화해서 같이 씀. 긴 동작은 Docker 컨테이너의 시작·중지와 같이 진행 알림 + `showOutput` 읽기 전용 탭 (up·pull·down·down -v·ps, 실패하면 항상 탭 + 오류 알림, 재시작은 상태 표시줄만), 로그는 `openStreamTerminal` (PTY exec, Ctrl+C). 실패 메시지: sudo 로 실행했으면 `classifySudoError` — sudo -n 은 허용 안 된 명령에도 "a password is required" 라고 답하므로 (시나리오 36 에서 확인, 규칙이 `/usr/bin/docker` 뿐이면 `docker-compose` 가 그러함) 그 compose 명령을 NOPASSWD 로 허용하거나 docker 그룹에 넣으라고 명령 이름을 넣어 안내; 아니면 compose 출력의 마지막 세 줄. down 은 모달 확인 (볼륨은 남는다고, 서비스·파일 표시), down -v 는 별도 동작으로 강한 경고 모달 + 프로젝트 이름 입력 — 단축키·API 에서도 항상 확인. compose 명령이 없으면 프로젝트 고르기에 "읽기 전용" 줄 (이유, 설치하지 않음), 파일 열기와 컨테이너별 동작만. 파일 열기는 `sftp://<호스트>/<경로>` 를 `showTextDocument` (파일이 여럿이면 고르기). 프로젝트 안 컨테이너는 Docker 컨테이너의 동작 고르기 (`pickAction`, export) 로. 명령 인수 `{ host | profileId, project, action: open | up | restart | pull | ps | logs | down | downVolumes }` 는 확인 없이 바로 (downVolumes 제외)

**확인:** 단위 6개 (`test/unit/compose.test.ts`: 시나리오 36 에서 받은 실제 목록 출력 4가지 (`test/unit/compose.data.ts` — v2 ops, sudo -n, docker-compose, 명령 없음) → 프로젝트·서비스·상태·health·종료 코드·파일 경로 (공백 있는 폴더), v1 의 상대 파일·env 파일·one-off·잘못된 줄·라벨 없는 컨테이너, 목록 스크립트 구성, 명령 (작은따옴표가 든 경로, sudo, ps -a 는 v2 만, 파일 없는 프로젝트, 잘못된 이름 거부), 이름 규칙). E2E 1단계 (테스트 서버의 가짜 compose: 라벨로 목록, ps 를 읽기 전용 탭에, up, down (down -v 아님), 로그 터미널 Ctrl+C 로 서버 채널 닫힘, compose 파일을 sftp 편집기로). Docker 시나리오 36 (`npm run test:compose`, 12개 모두 성공: 이 PC 의 Docker 소켓을 마운트한 sshd 두 대 (`Dockerfile.compose` = dari-openssh:test + docker-cli-compose 2.27) — v2 플러그인 / 플러그인을 `/usr/local/bin/docker-compose` 로 옮긴 standalone, ops (소켓 그룹) 와 subroot (sudo 는 /usr/bin/docker 만): root 가 "/srv/my demo" 에 파일 두 개로 띄운 프로젝트 (web unhealthy, once 종료 0, worker 2개, 이름 있는 볼륨) → 목록·sudo -n 전환·ps·sudo 로 재시작 (StartedAt 바뀜)·PTY 로그 → 채널을 닫으면 서버에 logs 프로세스 0개·down (볼륨 그대로, 목록에서 사라짐)·사라진 프로젝트를 예전 라벨로 up (같은 볼륨)·pull, docker-compose 로 ps·down -v (볼륨 삭제), subroot 의 `sudo -n docker-compose` → "a password is required" (password 로 분류), compose 명령을 모두 치우면 tool 없음·목록은 그대로, 잘못된 이름 거부, 전후 apk 목록·명령 폴더 같음 (설치 없음). 같은 Docker 의 다른 프로젝트는 목록에만 보이고 건드리지 않음). 확인 못 함: 진짜 compose v1 (Python 1.x — 같은 라벨·같은 명령줄이지만 실제로는 v2 바이너리를 standalone 으로만 확인), 실제 VS Code 화면에서 QuickPick·모달·이름 입력을 눌러 보는 것 (E2E 는 인수로만; 수동 체크리스트에), compose 파일이 지워진 프로젝트 (compose 오류가 그대로 탭에 나옴), Podman 의 `podman-compose` (라벨이 달라 목록에 안 나옴)

## 부록: ZModem 파일 전송 (`sz` / `rz`) — 2026-11-16

**추가 기능 (11장 보류 목록에서 완료로):** Tabby `term/features/zmodem.ts`. SSH 터미널에서 서버의 `sz 파일…` 이 시작되면 이 PC 에 저장할 곳을 묻고 받기, `rz` 가 시작되면 파일 고르기 창에서 고른 파일 보내기. 터미널 탭 메뉴·명령 팔레트 **파일 보내기 (ZModem rz)** (`dari.zmodemSend`) / **파일 받기 (ZModem sz)** (`dari.zmodemReceive`, 명령이 `rz` / `sz -- '…'` 를 입력), **ZModem 전송 취소** (`dari.zmodemCancel`), 설정 `dari.terminal.zmodem` (기본 켬). 서버에 `lrzsz` 가 있어야 하며 설치하지 않음 (없으면 셸이 `not found` 라고 할 뿐 아무 일도 없음).

**설계:**
- 의존성 없이 직접 구현: `zmodem.js` (MIT) 는 오래 갱신되지 않았고 브라우저 쪽 구조라, 필요한 부분 (hex·binary 헤더, CRC-16/XMODEM·CRC-32, ZDLE 이스케이프와 ESCCTL, 데이터 서브패킷 ZCRCE/G/Q/W, ZRQINIT·ZRINIT·ZSINIT·ZFILE·ZRPOS·ZDATA·ZEOF·ZSKIP·ZFIN·ZCRC, CAN×5 중단) 만 `src/terminal/zmodem.ts` (프레임·감지·파일 이름) 와 `src/terminal/zmodemSession.ts` (받기·보내기 세션) 에, 둘 다 vscode 없음.
- 감지 (`ZmodemDetector`): 출력에서 `**` ZDLE `B` 뒤 CRC 까지 맞는 ZRQINIT (sz) / ZRINIT (rz) hex 헤더만 시작으로 침. 그 4바이트가 보인 뒤에만 헤더가 다 올 때까지 잡아 두고 (일반 출력에는 없음), 덩어리 경계에서 잘린 시작도 찾음. 잘못된 헤더·다른 프레임은 그대로 터미널로.
- pty (`sshPty.ts`) 변경은 최소: 훅 `zmodem` 이 전송을 돌려주면 채널 바이트는 디코더·OSC·포트 감지·sudo 감지·출력 훅 (세션 로그·활동 알림) 을 거치지 않고 전송으로만. 전송 중 입력은 셸로 가지 않고 Ctrl+C 만 취소, 동시 입력 그룹의 미러 입력도 무시, `typeSecretIfIdle` 도 거부. 채널이 닫히면 전송은 서버에 쓰지 않고 끝. 전송이 끝나면 그 뒤에 온 셸 출력 (헤더 끝의 CR·0x8a·XON, lrzsz 의 "OO", 중단 시퀀스 CAN·BS 는 뺌) 을 다시 출력 경로로.
- 받기: 사용자를 기다리지 않음 — ZFILE 이 오면 바로 임시 파일 (`%TEMP%/dari-zmodem-*`) 에 받고, 저장 위치는 그동안 물어서 끝난 뒤 옮김 (다른 드라이브면 복사). lrzsz `sz` 는 응답을 오래 기다리지 않으므로 저장 창 때문에 끊기지 않게. 파일 하나면 저장 창 (작업 영역 폴더 → 다운로드 → 홈), 여럿 (ZFILE 의 남은 파일 수) 이면 폴더, 이미 있는 파일은 모달로 바꾸기·둘 다 유지 (`이름 (1).확장자`)·건너뛰기. 서버의 이름은 `safeFileName` (마지막 경로 부분만, `.`/`..` 없음, 제어 문자·`<>:"|?*` 바꿈, 끝의 점·공백, CON·NUL 같은 장치 이름). 서버가 ZCOMMAND (`sz -c`) 를 보내면 실행하지 않고 중단. ZRINIT 은 ZRQINIT 와 같이 온 바이트를 본 뒤에 보냄: 파일을 못 연 `sz` 는 ZRQINIT 와 중단을 함께 보내서, 바로 답하면 ZRINIT 이 셸 입력이 됨 (Docker 에서 발견).
- 보내기: `rz` 의 ZRINIT (CRC-32·ESCCTL·버퍼 크기) 에 맞춰 ZFILE (이름·크기·8진 수정 시각·남은 파일/바이트) → ZRPOS 위치부터 1 KB 서브패킷 (버퍼 크기가 있으면 그만큼마다 ZCRCW 로 ZACK 기다림) → ZEOF → ZRINIT 이면 다음 파일, ZRPOS 면 그 위치부터 다시, ZSKIP 은 건너뜀 (lrzsz `rz` 는 서버에 있는 파일을 덮어쓰지 않음). 채널의 `write()` 가 false 면 drain 까지 기다림. 마지막 ZRINIT 이 8초보다 오래됐으면 (파일 고르는 데 오래 걸림) `rz` 의 다음 ZRINIT (10초마다) 을 기다렸다 보내고, 12초 안에 안 오면 아무것도 보내지 않음 — `rz` 가 끝난 셸에 데이터가 입력되지 않게.
- 취소: CAN×8 + BS×10 을 보내고, 오는 중이던 데이터는 0.5초 조용할 때까지 (최대 5초) 터미널에 보내지 않음. 그 뒤 마지막 바이너리 바이트 다음의 글자만 (lrzsz 의 메시지·프롬프트). 서버가 중단하면 바로 끝. 받기는 60초 동안 아무 프레임도 없으면 실패.
- UI (`src/ui/zmodem.ts`): 진행 알림 (파일 (i/n) — 받은 크기 / 전체, 속도, 전체 크기를 알면 막대, **취소**), 시작할 때 터미널에 안내 한 줄, 끝나면 요약 한 줄 ("ZModem: a, b 받음 (…, …초) — 저장 위치: 폴더", 건너뜀·실패·중단 이유). 명령은 `{ terminal, files }` / `{ terminal, paths, folder, onExists }` 를 받아 대화 상자 없이 실행하고 결과 (파일별 이름·크기·상태·저장 경로) 를 돌려줌. 명령이 입력한 `sz`/`rz` 가 15초 안에 시작하지 않으면 "lrzsz 가 있나요?" 오류.

**확인:** 단위 28개 (`test/unit/zmodem.test.ts`: lrzsz 0.12.21rc (Debian 12) 에서 녹화한 `sz` 스트림 `test/fixtures/zmodem/sz-lines-ctl.bin` 을 읽어 두 파일 내용이 같고 우리 응답이 녹화와 바이트까지 같음, `rz` 의 응답 녹화로 파일 세 개 보내기, 헤더 바이트가 lrzsz 와 같음 (ZRINIT `…23be50` 등), CRC, 0~255 모든 바이트가 CRC-16·CRC-32·ESCCTL 에서 그대로, 덩어리를 어디서 잘라도 시작 감지·나머지 바이트 한 번씩, 깨진 헤더·다른 프레임·무작위 바이트는 통과, 서버 CAN·사용자 취소 (오는 중인 데이터 숨김)·시간 초과·ZCOMMAND 거부·ZRQINIT 와 함께 온 중단, 보내는 쪽↔받는 쪽 (CRC-16, 4 KB 버퍼의 ZCRCW/ZACK, 한 바이트를 깨면 ZRPOS 로 다시), 이름 정리·"둘 다 유지" 이름·ZFILE 정보), E2E 1단계 (가짜 셸이 녹화한 lrzsz 스트림을 재생: 받기 + 이미 있는 파일은 `ctl (1).bin`, 원래 파일 그대로; 가짜 `rz` 로 보내기 + 서버에 있는 파일은 건너뜀; 느린 `sz` 중 입력이 서버로 가지 않음 → Ctrl+C → 취소·저장 파일 없음·서버가 중단을 받음·셸 다시 입력됨; 세션 로그에 전송 바이트 없음), Docker 시나리오 35 (`npm run test:zmodem`, test/docker/README.md).

## 부록: 0.35.1 — 열린 원격 폴더의 변경 반영 — 2026-11-17

**사용자 의견 반영:** "Open Remote Folder 하고 나서 열린 폴더가 최신화가 잘 안 된다, 새로고침하면 최신화되게" → 원인 두 가지를 고침 (SFTP-17·18)

**원인:**
- VS Code 는 열린 원격 폴더를 재귀 감시 (`watch(root, { recursive: true, excludes })`) 로 요청하는데, polling 은 그 폴더의 **바로 아래** 항목만 비교했음 → 펼친 하위 폴더 안의 생성·변경·삭제가 탐색기에 나오지 않음
- 폴더 목록 캐시 (`dari.sftp.cacheSeconds`, 3초) 가 `readDirectory` 에도 쓰여서, **탐색기 새로 고침** 이 그 사이에는 예전 목록을 받을 수 있었음

**설계:**
- 감시 대상 판단은 `src/sftp/watchTracking.ts` (vscode 없음, 단위 테스트): 목록 비교 (`diffListing`, 종류·크기·수정 시각), VS Code glob → 정규식 (`**`·`*`·`?`·`{a,b}`·`[...]`, 앞의 `**/` 는 빈 것도, 끝의 `/**` 는 폴더 자신도), 감시 제외 (`WatchExcludes` — VS Code 가 넘기는 제외는 열린 폴더 기준 상대 경로 `.git/objects/**`·`*/.git/objects/**` 라서 루트 기준 상대 경로로도 비교), 최근에 목록을 읽은 폴더 (`TrackedFolders`, 최근 것부터 최대 40개, 기준 목록 포함)
- 재귀 감시는 루트 + VS Code 가 `readDirectory` 로 읽은 그 아래 폴더 (탐색기가 펼칠 때 읽음) 를 polling. `readDirectory` 결과가 곧 탐색기가 보여 주는 내용이라 그대로 기준 목록으로 씀 (사이에 생긴 변경을 놓치지 않음). 한 감시당 동시에 4개씩, 없어진 폴더는 그 아래까지 확인 중지 (삭제 이벤트는 부모 목록 비교에서). VS Code 가 제외를 넘기지 않으면 `files.watcherExclude` 설정을 직접 읽음 (확장이 만든 감시). 같은 이벤트는 한 번만
- `readDirectory` 는 항상 서버에서 읽음. 목록에 함께 온 자식들의 stat 은 그대로 캐시에 넣어서, 펼친 직후 VS Code 가 자식마다 묻는 stat 은 여전히 메모리에서 (속도 그대로)
- 서버에는 아무것도 설치하지 않음, 연결되어 있을 때만 확인 (그대로)

**확인:** 단위 7개 (`test/unit/watchTracking.test.ts`: 목록 비교, 경로 포함 관계, glob (VS Code 기본 제외 포함), 상대 제외, 최근 폴더 개수 제한·기준 목록·없어진 폴더). E2E 2단계 — 서버에서 바꾼 폴더 목록이 바로 다시 읽힘 (예전엔 캐시가 예전 목록을 돌려줌), `createFileSystemWatcher(RelativePattern(root, '**'))` 로 재귀 감시 → 읽은 폴더만 추적하고 `.git/objects` 는 빠짐, 두 단계 아래 새 파일·바뀐 파일 이벤트, 지운 하위 폴더 이벤트와 추적 중지. 실제 VS Code 가 재귀 감시에 넘기는 옵션 (`recursive: true`, 상대 제외 목록) 은 E2E 에서 찍어 확인. 확인 못 함: 실제 서버로 연 작업 영역 폴더의 탐색기 화면 (창을 다시 로드해야 해서 E2E 밖) — 수동 체크리스트

## 부록: 0.36.0 — publisher 변경 (hyeonpark0) — 2026-11-17

**사용자 결정:** publisher `idevel` (프로젝트를 만들 때 계정 이메일 도메인에서 임시로 넣은 값, BASE-01 에서 그대로 확정) → **`hyeonpark0`**. 확장 id `hyeonpark0.dari-ssh`. 이전 기록 (변경 기록·백로그·체크리스트) 의 확장 id 도 모두 새 id 로 고침. 단, 이름을 바꾸기 전 빌드 `idevel.vscode-ssh-tool` 은 실제로 설치되어 있을 수 있는 id 라서 그대로 둠 (이전 버전 감지에 필요)

**영향:**
- VS Code 는 확장을 `publisher.name` 으로 구분 → 0.36.0 은 새 확장으로 설치되고 `idevel.dari-ssh` 는 따로 남음. 같은 sftp:// 와 사이드바를 등록하므로 `src/ui/conflicts.ts` 의 이전 버전 목록 (`OLD_EXTENSIONS`) 에 추가: 시작할 때 알아보고 제거 안내 (여러 개면 한 번에), sftp:// 등록이 실패해도 나머지 기능은 동작 (0.13.1 과 같음), 진단 정보의 충돌 확장 목록에도 나옴
- 설정 (`dari.*`) 은 확장 id 와 무관해 그대로. `context.secrets` (비밀번호·암호 문구)·`globalState` (최근 호스트, 마지막 작업 폴더, "저장 안 함", known_hosts 대신 저장한 키) 는 확장 id 별이라 이어지지 않음. VS Code 는 다른 확장의 비밀 저장소를 읽게 해 주지 않아 옮기는 기능은 만들지 않음 → 변경 기록에 안내
- git 기록에는 idevel 이 없음 (커밋 작성자·메시지 확인) → 기록 다시 쓰기 없음

**확인:** 단위·lint·E2E (확장 id 로 확장을 찾는 E2E 포함). 확인 못 함: 이전 `idevel.dari-ssh` 가 설치된 VS Code 에서 0.36.0 설치 → 제거 안내 (수동 체크리스트)

## 부록: 0.37.0 — root 권한이 필요한 파일 (sudo) — 2026-11-17

**사용자 의견 반영:** "readonly 인 파일 수정은 어떻게 해야 해" → "sudo 활성화 기능도 있으면 좋겠어" (SFTP-36)

**설계:**
- `src/sftp/sudoFs.ts` (vscode 없음): SFTP 가 없는 서버용 셸 명령 경로 (SFTP-35, `ShellRemoteFs`) 를 그대로 `sudo … sh -c …` 로 실행하는 `SudoRemoteFs`. `ShellRemoteFs` 는 `exec` 를 덮어쓸 수 있게만 바꿈. 서버에 설치하는 것 없음
- 비밀번호 없는 sudo 는 `sudo -n`. 비밀번호가 필요하면 `sudo -k -S -p ` + 표준 입력 첫 줄에 비밀번호 (명령줄·로그에 없음). exec 채널마다 새 세션이라 자격 증명 캐시는 원래 없지만, `timestamp_type=global` 같은 설정에서 sudo 가 비밀번호 줄을 읽지 않으면 그 줄이 명령으로 넘어가므로 `-k` 로 항상 읽게 함
- 쓰기는 비밀번호 줄 → 머리 줄 (`DARI-SUDO-INPUT`) → 내용. 스크립트는 파일을 건드리기 전에 머리 줄을 확인 (`IFS= read -r` 는 파이프에서 한 바이트씩 읽음) → sudo 가 비밀번호 줄을 읽지 않은 경우 머리 줄 대신 비밀번호를 보고 멈춤: 비밀번호가 파일에 들어가는 일 없음
- 기존 파일은 같은 폴더의 임시 파일에 내용을 다 받은 뒤 `cat "$T" > "$P"` 로 제자리 덮어쓰기 → 소유자·그룹·권한·ACL·SELinux 레이블·하드 링크 유지 (sudoedit 와 같음, 이름 바꾸기로 바꾸면 root 소유가 되거나 레이블이 바뀜). 새 파일은 root 644
- 오류 분류 (`classifySudoFailure`): password / wrong-password / denied / missing / tty (requiretty) / no-shell. sudo 자신이 거부한 경우만 `SudoError` (명령의 오류는 그대로 SFTP 상태 코드)
- 파일 시스템 (`sftpFileSystem.ts`): 호스트별 sudo 상태 (메모리). 작업은 항상 로그인 계정의 SFTP 로 먼저 하고, 권한 오류 (PERMISSION_DENIED / NoPermissions) 일 때만 같은 작업을 sudo 로 다시 → 쓸 수 있는 파일은 지금처럼 빠르고 내 소유 그대로, sudo 호출 (과 인증 로그) 은 꼭 필요한 것만. sudo 를 켜면 읽기 전용 표시 안 함. 켜고 끌 때 캐시를 비우고 열린 편집기에 Changed 를 보내서 VS Code 가 stat 을 다시 읽음 (내용이 같아도 읽기 전용 상태는 갱신됨). 비밀번호가 바뀌었거나 sudo 권한이 없어지면 끔. 명시적 연결 끊기도 끔 (연결이 끊긴 것은 유지). 변경 감지 polling 은 sudo 를 쓰지 않음 (5초마다 sudo 인증이 로그에 쌓이지 않게)
- UI (`src/ui/sudoFiles.ts`): **이 호스트의 파일에 sudo 사용…** — 읽기 전용 원격 편집기 제목 줄 버튼 (`activeEditorIsReadonly`), 탐색기 우클릭, 서버 도구 메뉴, 명령 팔레트. 진행 알림 → `sudo -n` → 저장된 SSH 비밀번호 → 입력 (3번까지). 상태 표시줄 **sudo: 호스트** (경고 색, 누르면 끔), 저장이 권한 때문에 실패하면 **sudo 로 저장** 제안 → 켜고 다시 저장. `{ host, password }` 로 창 없이 켜고 결과를 돌려줌

**확인:** 단위 4개 (`test/unit/sudoFs.test.ts`: 명령·표준 입력·쓰기 스크립트 순서·오류 분류), 통합 6개 (`test/integration/sudoFs.test.ts`: 로컬 sh 앞에 가짜 sudo — 비밀번호 확인, 두 방식으로 읽기·목록·쓰기 (0~255 바이트), 제자리 덮어쓰기와 하드 링크, sudo 가 비밀번호 줄을 읽지 않으면 쓰기를 멈추고 비밀번호가 어느 파일에도 없음, 거부 오류), E2E 1단계 (테스트 서버가 쓰기를 거부하는 폴더의 444 파일: 읽기 전용 편집기에 입력 안 됨 → 틀린 비밀번호 거부 → 맞는 비밀번호로 켜면 편집기가 편집 가능 → 저장은 SFTP 거부 뒤 sudo, 권한 그대로 → 일반 파일은 SFTP → 끄면 다시 읽기 전용). Docker 시나리오 38 (`npm run test:sudofiles`, 실제 sudo: Debian 12·Alpine) 은 test/docker/README.md

## 부록: 0.38.0 — 키워드 강조 — 2026-11-17

**사용자 의견 반영:** Xshell 기능 목록에서 적용할 만한 것 → "Keyword highlighting" (TERM-27)

**설계:**
- `src/terminal/highlight.ts` (vscode 없음): 규칙 → 정규식과 SGR 시퀀스 (`compileHighlights`), 평문 강조 (`highlightText`: 규칙마다 찾고 앞에서 시작한 것 → 앞 규칙 순, 겹치면 건너뜀, 빈 일치는 무시), 터미널마다 하나인 `OutputHighlighter`
- `OutputHighlighter` 는 출력 스트림을 그대로 내보내며 상태만 따라감: 이스케이프 시퀀스 (ESC, CSI, OSC·DCS·SOS·PM·APC 문자열, ESC 중간 바이트, 8비트 C1) 를 조각 경계를 넘어 추적하고, 그 밖의 글자만 모아서 강조. SGR 상태 (굵게·흐리게·기울임·밑줄·깜빡임·반전·숨김·취소선·윗줄·전경·배경, 38/48;5/2 와 콜론 형식) 가 기본이 아니면 강조 안 함 → 프로그램이 입힌 색은 그대로. 강조 끝은 `ESC[0m` (기본 상태에서만 강조하므로 맞음). 대체 화면 (`?47`·`?1047`·`?1049`) 동안은 아무것도 안 바꿈, `ESC c` 는 초기화. 강조가 꺼져 있어도 상태는 계속 따라가서 도중에 켜도 맞음
- 단어 전체는 `` 대신 `(?<![p{L}p{N}_])…(?![p{L}p{N}_])` + `u` 플래그 → 한글도 단어 단위. 대소문자 무관이 기본
- 출력을 붙잡아 두지 않음 (입력 echo 가 늦어지지 않게): 두 조각에 걸친 단어는 강조 안 됨. 32 KB 조각 기준 1 MB 에 15~26 ms
- `sshPty.ts`: 화면에 쓰는 셸 출력 (stdout·stderr·끝 조각) 만 `show()` 로 강조. 로그·알림·포트 감지·sudo 감지·로그인 스크립트는 원래 텍스트. 새 셸마다 상태 초기화. 규칙은 훅 `highlights` 로 받음
- UI (`src/ui/terminalHighlight.ts`): 설정 `dari.terminal.highlight.enabled` (기본 켜짐)·`dari.terminal.highlight.rules` (기본 2개, package.json 기본값과 코드가 같은지 단위 테스트). 설정이 바뀌면 다시 컴파일, 쓸 수 없는 규칙은 로그 + 경고 (설정 열기). 명령 **키워드 강조 켜기/끄기** (터미널 탭 메뉴·팔레트, `{ enabled }` 면 메시지 없이 설정하고 상태를 돌려줌), **키워드 강조 규칙 편집** (settings.json 의 그 설정으로)

**확인:** 단위 9개 (`test/unit/highlight.test.ts`: 기본 규칙·단어 전체·한글·정규식 아닌 글자, 규칙 순서·빈 일치, 쓸 수 없는 규칙, 색 있는 글자·256색·트루컬러·콜론 형식·반전, 제목·하이퍼링크·커서 이동 안은 그대로, 조각에 걸친 시퀀스, 대체 화면·초기화, 꺼진 동안 상태 유지, package.json 기본값), E2E 1단계 (확장이 VS Code 터미널에 쓰는 출력을 API `terminalOutput` 으로 받아서 확인: failed·error 굵은 빨강, warnings 노랑, error.log 의 error 는 강조하고 errorless 는 그대로 → 프로그램이 입힌 색 (`ESC[32m`) 은 그대로 → 내 규칙 (#00ff00 밑줄) 이 기본 규칙을 대신하고 잘못된 색은 problems 로 → 끄면 그대로 → 로그에 색 코드 없음). 실제 화면의 색은 수동 체크리스트로

## 부록: 0.39.0 — 출력 트리거 — 2026-11-17

**사용자 의견 반영:** Xshell 기능 목록에서 적용할 만한 것 → "Triggers" (TERM-28)

**설계:**
- `src/terminal/triggers.ts` (vscode 없음): 규칙 → 정규식 (`compileTriggers`: 쓸 수 없는 규칙은 이유와 함께 건너뜀, `enabled: false` 는 조용히 건너뜀), `send` 글자의 `\r`·`\n`·`\t`·`\e`·`\\` 풀기와 Enter 붙이기, 호스트 글롭 (이름·id·주소, 대소문자 무관), 터미널마다 하나인 `TriggerMatcher`·`TriggerGuard`
- `TriggerMatcher`: 이스케이프 시퀀스와 대체 화면은 `OutputHighlighter` (TERM-27) 의 상태 추적을 그대로 씀 — `feed()` 에 평문을 받는 콜백을 더했고 (대체 화면 동안은 안 줌, 화면이 바뀌면 줄바꿈으로 줌), 강조 결과는 바뀌지 않음. `\r`·`\n` 에서 줄을 끊고, 조각마다 지금 줄 (끝나지 않은 줄 포함) 을 맞춰 봄 → 줄바꿈 없는 프롬프트도 맞음. 규칙마다 줄 안에서 마지막으로 맞은 곳 다음부터 찾으므로 같은 글자는 한 번만. 백스페이스는 한 글자 지움, 그 밖의 제어 문자는 버림, 4096 자가 넘는 줄은 끝만 둠
- `TriggerGuard`: 규칙·터미널마다 쿨다운 (`cooldownSeconds`, 기본 1초), 터미널마다 `send` 는 10초에 5번까지 — 넘으면 그 입력은 보내지 않고 그 터미널의 트리거를 끄고 경고 (규칙 편집 버튼). 제안의 "초당 횟수 제한" 대신 10초 창: 쿨다운 1초인 규칙이 초당 한 번씩 도는 느린 반복도 잡기 위해
- 출력은 `sshPty.ts` 를 바꾸지 않고 기존 `output` 훅 (세션 로그·활동 알림과 같은 원래 텍스트, 강조 전) 으로 받음. `send` 는 `handleInput(text, false)` — 스니펫처럼 그 터미널에만 (동시 입력으로 퍼지지 않음), 셸이 열려 있고 ZModem 전송 중이 아닐 때만. 새 셸 (다시 연결) 이면 줄 상태 초기화
- UI (`src/ui/terminalTriggers.ts`): 설정 `dari.terminal.triggers.enabled` (기본 켜짐)·`dari.terminal.triggers` (기본 없음). 설정이 바뀌면 다시 컴파일, 쓸 수 없는 규칙은 로그 + 경고 (설정 열기). 실행된 트리거는 출력 채널에 규칙 번호·맞은 글자로 기록 (보낸 글자는 길이만). 명령 **이 터미널의 출력 트리거 켜기/끄기** (터미널 탭 메뉴·팔레트, `{ terminal, enabled }` 면 메시지 없이, `{ status: true }` 는 상태와 실행 기록만), **출력 트리거 켜기/끄기 (모든 터미널)** (설정), **출력 트리거 규칙 편집** (settings.json 의 그 설정으로, 탭 메뉴에도)
- `text` 는 설정에 평문 → 비밀번호 금지를 README·설정 설명에 적음. sudo 비밀번호는 TERM-25

**확인:** 단위 10개 (`test/unit/triggers.test.ts`: 규칙 컴파일·escape·Enter, 잘못된 규칙 7가지, 호스트 글롭, 조각과 이스케이프 시퀀스에 걸친 줄바꿈 없는 프롬프트, 같은 글자 한 번·새 줄에서 다시, 한 줄 여러 일치, 대체 화면, 백스페이스·긴 줄, 쿨다운·입력 횟수 제한, 강조기의 평문 콜백), E2E 1단계 (테스트 서버의 `trigger-ask`: 줄바꿈 없이 굵은 글씨가 섞인 `[y/N]` 프롬프트 → send 규칙이 `y` 를 한 번 입력하고 서버가 받음 → `deploy finished` 에 notify 규칙 → 다른 호스트용 규칙·잘못된 규칙은 빠짐 → 이 터미널에서 끄면 답하지 않음 → 자기 echo 에 다시 맞는 send 규칙은 5번 뒤 멈추고 터미널의 트리거가 꺼짐). 실제 서버의 프롬프트는 수동 체크리스트로
## 부록: 0.39.0 — 천천히 보내기 (텍스트 파일 보내기·천천히 붙여넣기) — 2026-11-17

**사용자 의견 반영:** Xshell 기능 목록에서 적용할 만한 것 → "Send ASCII file" 과 지연 붙여넣기 (TERM-29)

**설계:**
- `src/terminal/pacedSend.ts` (vscode 없음): `splitLines` (줄 끝 `\r\n`·`\n`·`\r` → 모두 `\r`, UTF-8 BOM 제거, 줄바꿈 없이 끝나는 마지막 줄은 `\r` 없이 — 붙여넣기처럼 입력만), `PacedSender` (줄 사이 `lineDelayMs`, 글자 사이 `charDelayMs`, 줄마다 프롬프트 정규식 대기와 시간 제한). 타이머와 쓰기 함수를 주입받아 가짜 시계로 테스트. 쓰기 전마다 터미널이 열려 있는지 확인. 결과는 `done` / `cancelled` / `closed` / `timeout` 과 다 보낸 줄 수 (글자 지연 중 멈춘 줄은 세지 않음)
- 프롬프트 대기: 그 줄을 쓰기 직전부터의 출력 (끝 4 KB) 에서 이스케이프 시퀀스를 뺀 뒤 정규식 비교 → 키워드 강조의 색 코드나 프롬프트 색이 있어도 맞음. 시간 안에 안 나오면 멈춤 (계속 보내면 장비가 엉뚱한 모드에 있을 때 위험). 줄바꿈 없는 마지막 줄 뒤에는 기다리지 않음
- 입력 경로는 스니펫과 같음: `pty.handleInput(data, false)` → 이 터미널에만 입력, 브로드캐스트로 퍼지지 않음, bracketed paste 없음. 출력은 `pty.onDidWrite` 를 구독해서 받으므로 `sshPty.ts`·`terminalSession.ts` 는 바꾸지 않음 (TERM-28 과 겹치지 않게). 출력이 올 때 셸이 닫혀 있으면 (`isOpen` false: 끊김·재연결 대기) 바로 멈추고, `onDidCloseTerminal` 로 닫힘도 감지
- UI (`src/ui/pacedSend.ts`): **텍스트 파일을 터미널로 보내기…** (파일 선택 → `workspace.fs.readFile` 이라 `sftp://` 파일도 가능, NUL 바이트가 있으면 바이너리로 보고 거절), **천천히 붙여넣기** (클립보드 / 편집기 선택 영역, 둘 다 있고 다르면 선택), **텍스트 보내기 중지**. 대상은 지정한 터미널 → 활성 SSH 터미널 → 연결된 것이 하나면 그것 → 고르기. 터미널마다 한 번에 하나. 진행 알림 (`n / 전체 줄`, 취소), `warnSizeKb` (기본 256) 보다 크면 예상 시간과 함께 확인. 설정 5개 `dari.terminal.send.*`. SSH 터미널 우클릭 메뉴와 SSH 터미널이 활성일 때 명령 팔레트, 보내는 중일 때만 중지 명령 (`dari.pacedSending` 컨텍스트 키)

**확인:** 단위 9개 (`test/unit/pacedSend.test.ts`: 줄 나누기·줄 끝·BOM·탭, 예상 시간·프롬프트 설정, 줄 지연 시각, 글자 지연 (한글 한 글자 단위), 프롬프트 대기 (echo 는 프롬프트 아님, 이스케이프 무시, 이전 출력은 안 셈), 시간 초과, 쉬는 중·프롬프트 대기 중·글자 사이 취소와 타이머 정리, 닫힘·끊김, 한 번만 실행), E2E 1단계 (가짜 서버가 받은 입력으로 확인: BOM·CRLF·빈 줄이 섞인 파일이 줄마다 한 번씩 `\r` 로 순서대로, 100 ms 지연 → 300 ms 이상, 프롬프트 대기와 시간 초과, 중지 명령 뒤 더 오는 입력 없음, 터미널을 닫으면 `closed`). 실제 느린 장비·시리얼 콘솔·REPL 에서의 동작은 수동 체크리스트로
## 부록: 0.39.0 — 인증 프로필 — 2026-11-17

**사용자 의견 반영:** Xshell 기능 목록에서 적용할 만한 것 → "User authentication profiles" (DATA-28)

**설계:**
- 설정 `dari.authProfiles` (scope `application`, `dari.hosts` 처럼 사용자 설정에서만 읽음): `{ id, name, user?, auth?, privateKeys?, agentForward? }` 목록. 호스트는 `authProfile: <id>` 로 가리킴. `privateKeys` 는 호스트와 같은 경로 목록 (키 관리자 SEC-13 과 무관하게 동작)
- 합치기는 vscode 없는 `src/config/authProfiles.ts`: `loadHostEntry` = 기본값 ← `dari.hostDefaults` ← 인증 프로필 ← 호스트 (`applyAuthProfile` 로 호스트가 비운 `user`·`auth`·`privateKeys`·`agentForward` 만 채운 뒤 `applyHostDefaults` → `normalizeProfile`). `ProfileStore` 는 이것만 부르므로 연결·인증 선택 (`authSelection.ts`)·내보내기·서버 상태 등은 합쳐진 `HostProfile` 만 봄
- `HostProfile` 에 `authProfile` (id), `authProfileName` (찾았을 때만), `authProfilePassword` (호스트에 자기 `user` 가 없거나 프로필과 같을 때 true) 추가
- 비밀번호: SecretStorage 키 `dari:password:authProfile:<id>` (`authProfilePasswordKey`). `hostPasswordKey(profile, user)` 가 `authProfilePassword` 면 이 키, 아니면 기존 `user@host:port` 키. 연결 (저장된 비밀번호 사용, 실패 시 삭제 DATA-20, 입력한 비밀번호 저장 제안), 비밀번호 저장/삭제 명령, sudo·터미널 sudo 제안, 키 로그인 설정이 모두 이 함수를 씀. 키 로그인 설정은 공유 비밀번호 삭제를 제안하지 않음, 호스트 삭제 (DATA-21) 도 프로필 비밀번호는 지우지 않음
- 없는 id: 호스트는 목록에 남고 (편집할 수 있게), 로그 + 경고 (같은 목록이면 다시 띄우지 않음). 연결은 아무것도 보내기 전에 "인증 프로필 … 을(를) 찾을 수 없습니다" 오류. 다른 로그인 정보로 넘어가지 않음
- 검증: 목록이 아님·id 없음·id 중복·잘못된 auth 는 그 항목 제외 + 경고, 이름 중복 (대소문자 무관) 은 남기고 경고. 편집기는 이름 중복·빈 이름을 막음. 호스트 편집기 저장은 없는 id 를 막음
- UI (`src/ui/authProfiles.ts`): 명령 **인증 프로필 관리…** (`dari.manageAuthProfiles`, 팔레트·호스트 목록 … `2_misc@1`) — 목록 (설명: 사용자·방식·키 수, 사용하는 호스트 수) → 추가 (이름·사용자·방식 3단계) / 항목 메뉴 (이름 바꾸기, 사용자, 방식, 키 파일, 에이전트 포워딩, 비밀번호 저장·삭제, 사용하는 호스트 → 호스트 편집기, 삭제). 삭제할 때 쓰는 호스트가 있으면 이름을 보여 주는 모달: **호스트에 복사하고 삭제** (프로필 값과 비밀번호를 호스트로 옮김, `detachAuthProfile`) 또는 **삭제** (참조만 뺌). 인자 `{ action: 'add' | 'update' | 'setPassword' | 'forgetPassword' | 'delete', … }` 면 묻지 않고 실행 (테스트·키 바인딩), 프로필 id 를 돌려줌
- 호스트 편집기 (Webview) 일반 탭에 **인증 프로필** 선택 (없는 id 는 "(없음)" 으로 보임) + **관리…** 버튼, 빠른 편집 (Quick Pick) 에 같은 항목. `hostForm` 에 `authProfile` 필드
- 내보내기 (DATA-26): 합쳐진 사용자·키·방식이 그대로 나가고, `# Dari: login details from the authentication profile "…"` 주석. 없는 프로필이면 그 주석

**확인:** 단위 15개 (`test/unit/authProfiles.test.ts`: 목록 검증·이름 검사·패치, 합치는 순서·사용자 없는 프로필·호스트 자기 사용자·없는 프로필·배열 복사, 비밀번호 키, 사용하는 호스트·떼어내기 (복사 포함), 호스트 폼, 내보내기), 통합 4개 (`test/integration/connection.test.ts`: 프로필 비밀번호로 묻지 않고 로그인, 실패한 프로필 비밀번호만 삭제, 입력한 비밀번호를 프로필에 저장, 없는 프로필은 아무것도 보내기 전에 거절), E2E 1단계 (명령으로 프로필 + 비밀번호 추가 → 사용자·비밀번호 없는 호스트가 그 값으로 로그인 (가짜 서버가 `pw`/password 확인), 설정에 비밀번호 없음 → 없는 id 는 id 가 든 오류, 서버에 인증 시도 없음 → 복사하고 삭제 후 호스트에 사용자·방식이 남고 비밀번호도 옮겨져 다시 로그인). 편집기 화면 조작은 수동 체크리스트로
## 부록: 0.39.0 — 사용자 키 관리 — 2026-11-17

**사용자 의견 반영:** Xshell 기능 목록에서 적용할 만한 것 → "User Key Manager" (SEC-13). 모두 이 PC 에서만, 서버에는 아무것도 설치하지 않음

**설계:**
- `src/ssh/keyManager.ts` (vscode 없음): 키 폴더 (`~/.ssh`, 테스트는 `DARI_TEST_SSH_DIR`) 훑기 — `.pub` 가 짝인 파일과 처음 200바이트가 개인 키 형식 (OpenSSH·PEM·PKCS#8·PuTTY) 인 파일, `known_hosts`·`config`·`authorized_keys` 와 64 KB 넘는 파일은 제외. 호스트가 가리키는 키 (`~`·`%h`·`%r` 을 연결과 같이 풀어서) 를 더해 목록
- 암호 없이 읽기: OpenSSH 형식은 머리 부분의 공개 키·cipher 를 직접 읽고 (암호화돼도 지문을 앎), PuTTY 는 `Encryption`·`Comment`·`Public-Lines`, 암호 없는 PEM 은 ssh2 로, 암호화된 PEM 은 `.pub` 로. 종류·크기·지문은 authorized_keys 관리자의 `parseKeyLine` 그대로 (`ssh-keygen -l` 과 같은 글자). `.pub` 가 다른 키면 표시. 저장된 암호는 DATA-19 의 `passphraseKey` (파일 내용 해시)
- 누가 쓰는지는 한 함수 `keyUsers(path, users)` 에서: `KeyUser` (지금은 호스트, 다른 종류는 같은 모양으로 추가) 의 키 경로와 같은 파일, 또는 키를 지정하지 않고 auto / publicKey 인 호스트에게는 `~/.ssh/id_ed25519`·`id_ecdsa`·`id_rsa` (연결이 시도하는 기본 키) 를 "기본 키" 로. Windows·macOS 는 대소문자 무시
- 합칠 때 인증 프로필 (DATA-28) 연결: `authProfileKeyUsers` 로 프로필도 `KeyUser` (`kind: 'authProfile'`) 로 더함. 목록에 "이름 (인증 프로필)" 로 표시, 삭제 확인 창에도. `%h`·`%r` 이 든 경로는 호스트마다 달라서 프로필 쪽에서는 빼고 (그 프로필을 쓰는 호스트가 풀어서 셈), 키가 없는 프로필은 기본 키 사용자로 치지 않음
- 만들기: keySetup 의 `generateKey` (ssh2 로 만들고 다시 읽어 확인) 에 종류별 생성기 `keyGenerator` (ed25519, RSA 4096, ECDSA 256/384/521) 추가. 파일은 0600 (`.pub` 0644), 폴더 0700, `wx` 로 덮어쓰지 않음. 가져오기도 확인 후 0600 복사, `.pub` 가 없으면 키에서 씀
- 암호 변경: ssh2 에 기존 키를 다시 암호화하는 API 가 없어서, ssh2 로 복호화 → `getPrivatePEM` → Node crypto JWK → OpenSSH 개인 키 필드 (ed25519: 공개·seed+공개, RSA: n e d iqmp p q, ECDSA: 곡선·점·d) 로 다시 조립하고 bcrypt_pbkdf (16 rounds, ssh2 가 이미 쓰는 `bcrypt-pbkdf` 를 직접 의존성으로) + aes256-ctr 로 암호화 (`ssh-keygen -p` 와 같은 형식). 결과를 다시 읽어 같은 공개 키인지 확인, 같은 폴더의 임시 파일 → rename. 로컬 `ssh-keygen` 은 쓰지 않음 (없어도 됨). PEM 키는 OpenSSH 형식으로 바뀜 (확인 창), PuTTY 키·보안 키(sk) 는 이 동작을 숨김. 저장된 암호가 있었으면 새 내용의 키로 옮김
- UI (`src/ui/keyManager.ts`): QuickPick (항목 버튼: 공개 키 복사·삭제, 선택하면 동작 메뉴). 삭제는 `workspace.fs.delete(useTrash)` 로 휴지통, 쓰는 호스트를 확인 창에 표시, 저장된 암호도 지움. 서버에 설치는 기존 "키로 로그인하도록 설정" (`{ keyPath }` 인수 추가) 과 "Authorized Keys" (`add`) 로 넘김. 명령 인수 `{ action, … }` 는 화면 없이 결과를 돌려줌

**확인:** 단위 17개 (`test/unit/keyManager.test.ts`: 형식 판별, ed25519·RSA·ECDSA 의 암호 있음/없음 — 암호 없이 종류·크기·지문, 암호화된 PEM 은 `.pub` 로, 다른 키의 `.pub`, 암호화된 PuTTY 의 공개 부분, 깨진 파일·공개 키·잘린 키, 폴더 훑기와 제외 파일, 폴더 밖·없는 키, 0600·덮어쓰지 않음·이름 고르기, 가져오기, 쓰는 호스트 (`~`·`%r_%h`·기본 키·인증 방식·대소문자), 암호 걸기·바꾸기·없애기와 틀린 암호, 다시 쓴 키로 서명 확인, PEM → OpenSSH, 로컬 `ssh-keygen -y` 가 다시 쓴 키를 읽는지 (있을 때만)), E2E 1단계 (테스트 키 폴더에 명령 인수로 ed25519 만들기 → 목록에 같은 지문 → 같은 이름은 거부 → 공개 키 복사 (클립보드)·내보내기 → 호스트에서 쓰기 → 쓰는 호스트에 표시 → 암호 없애기 → 휴지통으로 삭제 → 목록에서 사라짐 → 화면 열고 닫기). E2E 는 `runTest.ts` 가 임시 user-data 폴더의 `ssh` 를 `DARI_TEST_SSH_DIR` 로 넘겨 실제 `~/.ssh` 를 건드리지 않음

## 부록: 0.40.0 — 끌어다 놓아 업로드 — 2026-11-18

**사용자 의견 반영:** "터미널에서 파일이나 폴더를 드래그해서 넣으면 해당 주소가 복사되는 게 말고, 해당 터미널에 연결된 서버의 포커스된 위치에 업로드" (TERM-30). 서버에 설치하는 것 없음 (SFTP 만)

**설계:**
- VS Code 는 터미널에 놓은 파일을 그 로컬 경로를 입력한 것으로 보냄. 확장 터미널이면 그 입력이 `handleInput` 으로 오므로, 새 훅 `drop` 이 입력 한 덩어리가 **있는 로컬 파일·폴더의 절대 경로로만** 이루어졌는지 봄 (`src/terminal/dropUpload.ts`, vscode 없음). 공백으로 나뉜 여러 경로 (따옴표 없이 공백이 든 이름도 — 위치마다 긴 후보부터 실제로 있는지 확인), `'…'`·`"…"` 따옴표, POSIX 의 `\ ` 이스케이프, bracketed paste, Windows 의 `C:/…`·`C:\…`·UNC. 줄바꿈·제어 문자·없는 경로·상대 경로가 있으면 평소처럼 셸로. 확장이 직접 입력하는 것 (스니펫·브로드캐스트·천천히 보내기) 은 보지 않음
- 올릴 폴더: 셸이 OSC 7 로 알려 준 폴더 (셸이 열린 뒤 한 번이라도 알려 줬을 때만 — 처음 `cd` 한 폴더는 그 뒤 `cd` 를 모르므로 쓰지 않음), 없으면 창 제목 `user@host: dir` (Debian·Ubuntu 기본 PS1). `~` 는 제목의 사용자가 로그인 사용자일 때만 SFTP 의 홈으로. 둘 다 없으면 원격 폴더 고르기
- 올리기는 탐색기 업로드와 같은 `copyAll` (덮어쓰기 질문, 진행 알림·취소), 파일이 많은 폴더는 기존 tar 묶음 제안 (`offerArchiveUpload`). 완료 알림과 로그
- `dari.terminal.dropUpload`: `upload` (기본) / `ask` (여기에 올리기 / 다른 폴더 / 경로 입력) / `off`. 있는 로컬 파일의 경로를 붙여넣어도 놓은 것으로 봄 (구별할 방법이 없음) → README 와 설정 설명에 적음

**확인:** 단위 7개 (`test/unit/dropUpload.test.ts`: 경로 하나·여럿·공백·따옴표·이스케이프·bracketed paste·Windows 슬래시·드라이브·UNC, 명령·Enter·없는 경로·상대 경로·너무 긴 입력은 그대로, 창 제목 읽기, `~`, 원격 경로), E2E 1단계 (가짜 셸이 OSC 7 로 폴더를 알림 → 공백 든 파일과 폴더를 함께 놓음 → 그 폴더에 내용까지 같게 올라가고 셸에는 경로가 안 감 → OSC 7 없는 새 터미널에서 창 제목의 폴더로 → 경로가 든 명령은 그대로 입력 → `off` 면 경로 입력)
- 합친 E2E 의 사용자 키 관리 단계가 테스트 시작 때 읽어 둔 설정으로 호스트 목록을 되돌려 E2E 호스트가 사라지던 것도 고침 (마지막 단계라 드러나지 않았음)

## 부록: 0.41.0 — FTP / FTPS 호스트 — 2026-11-18

**사용자 의견 반영:** "FTP 도 지원되고 있는지 확인해줘" → 지원하지 않음 → "Yes, add FTP/FTPS" (CONN-35). 서버에 설치하는 것 없음 (FTP 서버만)

**설계:**
- 호스트 목록에 같이: `protocol` 필드 (`ssh` 기본 / `ftps` / `ftps-implicit` / `ftp`), 기본 포트는 22 / 21 / 990 / 21. 이름·설명은 `ftps://user@host`. 호스트 편집기 **일반** 탭에 **프로토콜**
- 파일은 기존 sftp:// 파일 시스템 그대로: `RemoteFs` 의 새 구현 `FtpRemoteFs` (`src/ftp/ftpSession.ts`, vscode 없음, 클라이언트는 `basic-ftp` MIT, 의존성 없음). 그래서 탐색기·편집·업로드/다운로드·끌어다 놓기·변경 감지 (같은 주기 확인) 가 바뀌지 않고 됨
  - FTP 는 한 연결에 명령 하나씩 → 작업을 줄 세움. 서버가 쉬는 연결을 끊으면 다음 작업 때 다시 연결 (한 번)
  - stat: MLST 가 있으면 MLST, 없으면 위 폴더 목록에서. LIST 날짜 (`Nov 18 10:05` / `Mar  3  2024` / DOS) 읽기. 심볼릭 링크는 CWD 로 폴더인지 확인
  - 저장은 제자리 (FTP 는 이름 바꾸기로 바꾼 파일의 권한을 지킬 수 없음). MKD 는 있는 폴더면 먼저 "이미 있음". 이름 바꾸기에 덮어쓰기면 대상 먼저 삭제
  - FTP 응답 → 기존 SFTP 오류 코드 (없음 / 권한 / 이미 있음 / 연결 끊김) 로 바꿔 파일 시스템의 오류 처리를 그대로 씀. Windows 서버의 `\` PWD 도 서버 경로로 (로컬 경로가 되지 않게)
- 연결 (`src/ftp/ftpConnections.ts`): 사용자·비밀번호는 SSH 와 같은 키 (`hostPasswordKey`, 인증 프로필 포함) 와 같은 질문 창, 저장 제안. 530 이면 저장된 비밀번호 지우고 다시 물음. 암호화 없는 FTP 는 창마다 한 번 경고
  - FTPS 인증서: TLS 를 맺은 뒤 **로그인 전에** 확인 — 시스템이 신뢰하고 이름이 맞으면 그대로, 아니면 이유·주체·발급자·기간·SHA-256 지문을 보여 주고 신뢰하면 `globalState` 에 지문 기억, 바뀌면 강한 경고. `dari.ftp.trustedCertificates` (application) 로 미리 고정
- SSH 기능: `ConnectionManager.acquire` 가 FTP 호스트면 "FTP 호스트는 터미널·포워딩·서버 도구에 SSH 가 필요" 로 거부 → 모든 SSH 기능이 한곳에서 이유를 알림. 트리 항목은 `ftp.<source>` 컨텍스트라 메뉴에는 원격 폴더·파일 열기, 편집, 삭제, 그룹 이동, 비밀번호, 연결 끊기만. tar 묶음 제안은 FTP 호스트에서 건너뜀
- 연결 끊기 / 모두 끊기에 FTP 연결 포함, 트리에 연결 상태 (구름 아이콘)

**확인:** 단위 6개 (`test/unit/ftp.test.ts`: protocol·기본 포트·이름, 호스트 편집기, LIST 날짜, 목록 → stat, FTP 응답 → 오류, 서버 경로), 통합 8개 (`test/integration/ftp.test.ts`, 프로세스 안 FTP 서버 `ftp-srv` (개발용): 목록·stat·읽기, 쓰기 (한글·공백)·폴더·이름 바꾸기 (덮어쓰기/거부)·재귀 삭제, 없는 파일, 동시에 12개 → 줄 세움, 서버가 끊은 뒤 다시 연결, 틀린 비밀번호, 끊은 뒤에는 연결 없음, 명시적·암시적 TLS 에서 신뢰하지 않은 인증서는 **비밀번호를 보내기 전에** 묻고 거절하면 로그인 시도 없음, 신뢰하면 TLS 데이터 연결로 읽고 쓰기), E2E 1단계 (FTPS 호스트를 설정에 → 트리에 `ftp.settings`·`ftps://` → 고정한 인증서와 인증 프로필의 비밀번호로 묻지 않고 연결 (로그인 1번) → 목록·읽기·쓰기·폴더·이름 바꾸기·stat·재귀 삭제·없는 파일 FileNotFound → 이 PC 파일 복사 → 터미널은 "FTP 호스트" 라고 거부 → 연결 끊기)

## 부록: 0.42.0 — 명령 추천 — 2026-11-18

**사용자 의견 반영:** "터미널에서 글자를 입력하면 추천 명령어나 키워드를 띄워서 편의성을 키우고 싶어" → 1단계 (Ctrl+Space 목록) + 2단계 (흐린 글자), "→ 대신 Tab 으로 받아들이면 안 되나?" → Tab·→ 모두, 흐린 글자가 보일 때만 가로채고 Shift+Tab 은 셸 자동 완성 (TERM-31)

**확인한 제약:** VS Code 1.146 의 정식 API 에 확장 터미널용 추천 API 가 없음 (`TerminalCompletionProvider` 는 아직 제안 단계), 기본 터미널 추천은 셸 통합이 필요하고 경로를 이 PC 에서 찾음, 커서 옆 팝업 API 없음 → 목록은 QuickPick, 입력 중 표시는 터미널에 직접 그리는 흐린 글자

**설계:**
- `src/terminal/suggest.ts` (vscode 없음): `InputLine` 이 입력한 키로 줄을 따라감 — 글자·Backspace·Ctrl+W·Ctrl+U·Ctrl+C·Enter 는 알고, 셸이 직접 처리하는 키 (ESC 시퀀스, Tab, 다른 제어 문자) 뒤에는 다음 Enter 까지 "모름". 한 줄 붙여넣기 (bracketed paste) 는 입력으로, 여러 줄은 모름
  - 에코 확인: 입력한 글자가 **바로, 한 덩어리로** 출력에 돌아와야 함 (ESC 시퀀스 제외). 다른 것이 먼저 오면 그 줄은 기록하지 않음 → 비밀번호처럼 에코가 없는 입력은 그 글자가 나중 출력에 우연히 섞여도 기록되지 않음. Enter 와 함께 한 번에 보낸 줄은 Enter 뒤 첫 출력이 그 줄이어야 기록 (3초)
  - 공백으로 시작하는 줄, 비밀번호·토큰이 든 것 같은 줄 (`looksSecret`: `password=`, `--token`, `mysql -pX`, `sshpass`, `user:pass@`, `-u a:b`) 은 기록 안 함
  - `CommandHistory`: 호스트별, 같은 명령은 횟수·마지막 시각만 갱신, 개수 제한. 흐린 글자 = 같은 글자로 시작하는 가장 최근 명령, 목록 = 시작이 같은 것 먼저, 그다음 사용 횟수 / (1 + 지난 일수/7)
  - 흐린 글자: `ESC 7` (커서·속성 저장) + 줄바꿈 끔 (`?7l`, 오른쪽 끝을 넘으면 잘림) + 회색 + 원래대로 + `ESC 8`. 셸 출력이 오면 먼저 `ESC[K` 로 지움. 출력이 입력한 글자의 에코로 끝났을 때만 (커서가 줄 끝), 전체 화면 프로그램 (키워드 강조의 대체 화면 판별) 에서는 안 그림. 세션 로그·키워드 강조·트리거는 흐린 글자를 보지 않음
- `sshPty.ts`: 훅 `suggest` (설정, 흐린 글자 계산, 기록, 목록 열기). 흐린 글자가 보일 때만 Tab / → 를 가로채 나머지를 입력 (브로드캐스트에도), Shift+Tab (`ESC[Z`) 은 흐린 글자를 지우고 Tab 을 셸로. Ctrl+Space 는 터미널이 보내는 NUL 을 받아 목록 (VS Code 단축키가 아니라서 터미널 포커스와 무관하게 동작). 확장이 직접 입력한 것 (스니펫·천천히 보내기) 과 브로드캐스트로 받은 입력은 줄을 "모름" 으로
- `src/ui/terminalSuggest.ts`: 기록은 `globalState` (`dari.commandHistory`, 2초 뒤 저장). 목록 출처: 기록, 이 호스트의 스니펫 (고르면 입력한 것을 지우고 스니펫 실행), `src/terminal/commandCatalog.ts` 의 자주 쓰는 명령 110여 개 (영어·한국어 한 줄 설명, `git`·`docker`·`systemctl`·`apt` 등 하위 명령), 서버 명령 (`compgen -c`, 없으면 PATH 폴더 `ls`, 호스트마다 한 번), 파일·폴더 (SFTP, 셸의 현재 폴더 = 끌어다 놓아 업로드의 `currentFolder`, `~/`·`/` 경로도). 고르면 입력한 글자에 이어서 나머지만 입력, 다르면 지우고 입력, 줄을 모르면 커서 위치에 입력
- 설정 `dari.terminal.suggest.inline` (0.42.0 은 기본 꺼짐, 사용자 요청으로 그다음부터 **기본 켜짐** — 꺼 두었던 이유: 오른쪽 프롬프트·줄을 다시 그리는 셸 플러그인에서 화면이 어긋날 수 있어서), `acceptKey` (`both` 기본), `ctrlSpace`, `history`, `historySize` (500). 명령: 명령 추천 보기, 흐린 글자 추천 켜기/끄기 (터미널 메뉴), 명령 기록 지우기

**확인:** 단위 13개 (`test/unit/suggest.test.ts`: 줄 따라가기, Enter 시점·Enter 뒤 에코로 기록, 에코 없는 비밀번호, 비밀번호 글자가 나중 출력에 섞여도 기록 안 함, 공백·비밀 값, 셸이 처리하는 키, 붙여넣기, 흐린 글자 조건, 기록 순위·개수·저장 형식, 비밀 값 판별, 흐린 글자 시퀀스, 명령 목록), E2E 1단계 (가짜 셸에 진짜 셸 같은 에코와 에코 없는 비밀번호 프롬프트 추가 → 한 글자씩 실행한 명령 기억 → 비밀번호는 기억 안 함 → 흐린 글자 → Tab 으로 나머지만 셸에 (Tab 자체는 안 감) → Shift+Tab 은 셸에 Tab → 목록에 기록·설명 있는 명령 → 고르면 나머지만 입력 → 현재 폴더의 파일 이름 완성 → 끄면 흐린 글자 없음 → 기록 지우기)

## 부록: 0.43.0 — 새 그룹·그룹 삭제 — 2026-11-18

**사용자 요청:** SSH 호스트 목록 우클릭 메뉴에 **새 그룹…** — 빈 곳·"내 호스트" (`view/title` 메뉴와 `section.settings`), 그룹 위 (하위 그룹), 호스트 위 (그 호스트와 같은 단계) (UI-40)

**지금까지의 제약:** 그룹은 호스트의 `group` 경로 ("Prod/Web") 로만 존재 → 호스트가 없는 그룹은 만들 수 없었음

**설계:**
- 빈 그룹은 새 설정 `dari.hostGroups` (application 범위, 그룹 경로 목록) 에 저장. `dari.hosts` 처럼 사용자 설정에서만 읽음. 트리는 호스트의 그룹 + 이 목록 (상위 경로 포함) 을 합쳐 보여 주고, 자식이 없는 그룹은 펼침 화살표 없이 "호스트 없음" 으로 표시
- `src/config/groupMove.ts` (vscode 없음): `allGroups(hosts, saved)`, `savedChildNames`, `checkNewGroup` (빈 이름 / 앞뒤 `/`·빈 부분 / 이미 있음 → `empty`·`slash`·`exists`, 이름에 `/` 를 넣으면 여러 단계), `pruneSavedGroups` (호스트가 그 그룹이나 아래에 있으면 목록에서 뺌, 중복 제거), `renameSavedGroups`·`moveSavedGroups` (하위 그룹도 따라감, 자기 안으로 이동 거부), `deleteGroup`
- 그룹 삭제: 빈 그룹은 묻지 않고 지움. 호스트가 있으면 호스트 수와 옮겨 갈 곳이 보이는 확인 창 → 호스트와 하위 그룹을 **한 단계 위로** (상위 그룹, 없으면 최상위) 올림. 호스트는 지우지 않음. 지운 그룹의 상위 그룹은 남음
- 그룹으로 이동 (목록에 빈 그룹 포함), 그룹 이름 바꾸기, 끌어서 놓기는 호스트의 `group` 을 바꾼 뒤 `dari.hostGroups` 도 같이 바꾸고 호스트가 채운 항목을 뺌 → 빈 그룹에 호스트가 들어가면 보통 그룹이 됨. 스니펫 편집기의 그룹 목록에도 빈 그룹
- 명령 인자 (E2E·스크립트): `dari.newGroup { parent, name }` → `{ path }` / `{ refused }`, `dari.deleteGroup { path, confirm: false }` → `{ path, movedHosts, movedTo }` / `{ refused: 'notFound' }`, `dari.renameGroup { from, to }` → 새 경로, `dari.moveToGroup { hosts, group }` → 옮긴 호스트 수. API `hostTreeGroups()` (테스트용, 내 호스트의 그룹 행)

**확인:** 단위 7개 (`test/unit/groupMove.test.ts`: 빈 그룹을 포함한 그룹 목록, 바로 아래 하위 그룹, 이름 검사, 호스트가 채운 항목 빼기, 이름 바꾸기·이동, 빈 그룹 삭제 (상위 유지), 호스트가 있는 그룹 삭제 (한 단계 위로)), E2E 1단계 (새 그룹 → 트리에 펼침 없는 "호스트 없음" 행 → 하위 그룹 두 단계, 빈 이름·`/`·중복 거부 → 이름 바꾸기에 하위 그룹이 따라감 → 호스트를 옮기면 설정에서 빠지고 보통 그룹 → 호스트가 있는 그룹 삭제 시 호스트가 한 단계 위로 → 빈 그룹 삭제 → 없는 그룹은 거부)

## 부록: 0.44.0 — 호스트 편집기에서 저장된 비밀번호 보기·바꾸기 — 2026-11-20

**사용자 요청:** "SSH 접속 정보를 암호화해서 저장하잖아? 호스트 편집 페이지에서 비밀번호 다시 확인 가능하게 해줘. 일반적으로는 가려져 있고, 사용자가 눈 표시를 누르면 평문으로 표시되게." (SEC-14)

**설계:**
- 호스트 편집기 일반 탭, 인증 방식 아래에 **비밀번호** 칸 (`type=password`) 과 눈 버튼. 칸 아래에 상태 ("저장된 비밀번호가 있습니다…" / "저장된 비밀번호 없음" / "저장하면 삭제됩니다" 등) 와 저장 위치 안내
- 비밀번호는 여전히 SecretStorage (OS 키체인) 에만. 키는 저장된 호스트 기준 `hostPasswordKey` 와 같음 — `src/config/secrets.ts` 의 `hostPasswordTarget` (vscode 없음): 사용자를 인증 프로필에서 가져오는 호스트는 프로필 키 (`authProfilePasswordKey`), 그 밖에는 `user@host:port`, 사용자 이름이 없으면 (접속할 때 물음) 키 없음 → 칸을 잠그고 "먼저 사용자 이름을 입력하고 호스트를 저장하세요" 안내
- 웹뷰에는 값을 미리 보내지 않음: `init`·`saved` 메시지에는 `{ available, saved, note }` 만, 폼 (`HostForm`) 과 페이지 상태 (`vscode.setState`) 에도 없음. 눈을 누르면 페이지가 `revealPassword` 를 보내고 확장이 그 호스트의 비밀번호 하나만 `password` 메시지로 돌려줌. 다시 누르면 가리고, 보기만 한 값은 페이지에서 지움. 로그·settings.json 에 쓰지 않음
- 보기 전 확인 창은 두지 않음: 사용자가 요청한 것은 눈 버튼 하나이고, 같은 PC 의 같은 VS Code 사용자만 열 수 있는 편집기이며, 값은 클릭할 때만 보냄
- 저장: 칸을 건드리지 않으면 아무 변화 없음, 입력하면 호스트를 저장한 뒤 새 키에 저장 (`clearDeclined` 도), 비우면 모달 확인 후 삭제 — 취소하면 호스트도 저장하지 않고 페이지는 그대로 (`passwordChange`: `keep` / `set` / `delete`). 저장 후에도 사용자 이름이 없으면 비밀번호 칸에 오류
- 편집기 위쪽의 **비밀번호 저장…** / **저장된 비밀번호 삭제** 링크는 이 칸으로 대신하므로 뺌 (명령·우클릭 메뉴는 그대로)
- 테스트용 API `hostEditorMessage(hostId, message, { confirm })`: 열려 있는 호스트 편집기에 페이지가 보낸 것처럼 메시지를 넣고 답을 돌려줌 (확인 창 답을 대신 줄 수 있음)

**확인:** 단위 9개 (`test/unit/hostPassword.test.ts`: `user@host:port` 키, 환경 변수 사용자, 사용자 없음, 인증 프로필 키, 자기 사용자가 있는 호스트, 건드리지 않음·입력·비움, 폼에 비밀번호 없음), E2E 1단계 (편집기 열기 → 저장된 것 없음 → 건드리지 않고 저장 → 입력해 저장, settings 에 없음 → 다시 연 `init` 에 값 없음 → `revealPassword` 로만 값 → 비우고 저장에 "아니요" 면 그대로 → "예" 면 삭제)
- 배포 전 보완: 테스트용 `hostEditorMessage` 는 확장 API (다른 확장도 부를 수 있음) 라서 저장된 비밀번호를 읽는 길이 될 수 있었음 → 확장 테스트 모드 (`ExtensionMode.Test`) 에서만 내보냄

## 부록: 0.45.0 — 접속 정보 보기 (보조 사이드바) — 2026-11-22

**사용자 요청:** "왼쪽의 서버 접속 정보를 누르면 오른쪽 사이드바에 접속 정보가 나오면 좋을 것 같아. 이름, ip, 계정, 비밀번호(인증키) — 접속에 필수 요소들. 상세는 기존 정보 확인으로 보면 될 것 같아서." (UI-41)

**어디에 여는가:**
- 확장이 보조 사이드바 (Secondary Side Bar) 에 뷰 컨테이너를 넣는 기여점 `viewsContainers.secondarySidebar` 는 VS Code 1.104 에 제안 API (`contribSecondarySideBar`) 로 들어와 **1.106 에서 정식** 이 됨. 이 확장의 `engines.vscode` 는 `^1.90.0` 이라 그대로 쓰면 1.106 미만에서는 컨테이너가 없어 뷰가 탐색기로 떨어짐 (VS Code 의 대체 동작)
- 그래서 같은 웹뷰 뷰를 두 곳에 선언하고 컨텍스트 키 `dari.hostDetailsLocation` 으로 하나만 보이게 함: 1.106 이상은 `secondary` → 보조 사이드바의 컨테이너 `dari-details` 의 `dari.hostDetails`, 미만은 `side` → 기존 SSH 컨테이너의 `dari.hostDetailsSide` (호스트·스니펫 아래). 활성화 전 (키 없음) 에는 둘 다 숨김. 버전 판별은 `supportsSecondarySidebar(vscode.version)`
- `engines.vscode` 를 1.106 으로 올리는 방법은 지원 범위가 바뀌므로 쓰지 않음. 웹뷰 패널을 편집기 옆에 여는 방법은 편집기 영역을 차지하고 탭이 늘어나서 쓰지 않음

**설계:**
- `src/config/hostDetails.ts` (vscode 없음): `authUses` (인증 방식이 쓰는 것 — 연결 코드와 같은 규칙: auto = 에이전트·키·비밀번호, keyboardInteractive 도 저장된 비밀번호를 씀, FTP·FTPS 는 비밀번호만), `buildHostDetails` (화면에 보낼 행·키·비밀번호 상태, 값 없음), `keyNote` (키 파일 상태: 없음·키 아님·암호 없음·암호 저장됨·연결할 때 물음), `detectAgent` (`dari.agentPath` → Windows OpenSSH 파이프 → `SSH_AUTH_SOCK`), `parseDetailsMessage` (페이지 메시지 검사), `userAtHost` (IPv6 는 대괄호)
- `src/ui/hostDetails.ts`: `WebviewViewProvider`. 호스트 목록의 `onDidChangeSelection` (마우스·키보드) 에서 호스트 하나가 선택되면 그 호스트로 바꿈 — 그룹·포워딩·여러 개 선택은 그대로. 같은 뷰를 계속 쓰고 새로 열지 않음. 선택은 연결하지 않음 (호스트 행에는 원래 `command` 가 없어 클릭 = 선택만, 인라인 버튼은 그대로)
  - 설정 `dari.hostDetails.openOnSelect` (기본 켬): 선택할 때 뷰를 열고, 호스트 목록의 포커스는 그대로 (`show(true)`, 아직 만들어지지 않았으면 `.focus` 뒤 `dari.hosts.focus`). 끄면 열려 있을 때만 따라감. 우클릭 **접속 정보 보기** (`dari.showHostDetails`, 명령 팔레트에서는 호스트 고르기) 는 항상 엶
  - 설정·호스트가 바뀌거나 (`store.onDidChange`) 키체인이 바뀌면 (`context.secrets.onDidChange`) 다시 그림. 호스트가 지워지면 빈 안내
- 비밀번호 (SEC-14 와 같은 규칙): 처음 보내는 `host` 메시지에는 `{ available, saved, note }` 만. 눈을 누르면 페이지가 `revealPassword { hostId }` 를 보내고, 확장은 **지금 보이는 호스트** 이고 그 인증 방식이 비밀번호를 쓸 때만 `hostPasswordTarget` (= `hostPasswordKey`, 인증 프로필 비밀번호 포함) 으로 읽어 `password` 로 답함. 다시 누르면 페이지에서 지움. 로그에 쓰지 않음, `vscode.setState` 없음
- 키 인증: 키 파일 경로 (설정에 적은 그대로, 없으면 있는 기본 키) 와 상태만. 파일은 암호 저장 여부를 알기 위해서만 읽음 (`loadKeyFile` → `passphraseKey`), 내용은 보내지 않음
- 페이지 (`media/hostDetails.js`·`.css`): nonce CSP (`default-src 'none'`), `innerHTML` 없이 `textContent`/속성만, 눈 아이콘·버튼 모양은 호스트 편집기와 같음. 복사는 페이지가 값을 보내지 않고 `copy { hostId, what: address | user | userAtHost }` 만 보내면 확장이 아는 값을 복사. **호스트 편집…** (`~/.ssh/config` 호스트는 **내 호스트로 복사**)
- 테스트용 API `hostDetailsMessage(message)` 는 `ExtensionMode.Test` 에서만 (저장된 비밀번호를 읽을 수 있으므로). 확인을 건너뛰는 명령 인자는 없음

**확인:** 단위 15개 (`test/unit/hostDetails.test.ts`: 인증 방식별 사용 항목, FTP, 행·복사 버튼, 사용자 없음, 인증 프로필 (없는 것 포함), 에이전트, FTP 행, IPv6, 비밀번호 값 없음, 키 상태, 기본 키 안내, 에이전트 판별, 메시지 검사 (허용·거부), 1.106 판별), E2E 1단계 (접속 정보 보기 → 보조 사이드바 뷰 id → 주소·포트·프로토콜·사용자·키 "암호 없음"·비밀번호 없음, 키 내용 없음 → 호스트 편집기에서 비밀번호 저장 → `host` 에 값 없음 → `revealPassword` 로만 값 → 복사는 확장이 아는 값 (페이지가 보낸 값 무시) → 잘못된 메시지·다른 호스트 id 는 답 없음 → 다른 호스트로 바뀌면 앞 호스트 비밀번호는 답 없음 → 연결되지 않음)
- 자동으로 못 보는 것: 실제 클릭·방향키로 선택이 따라가는지, 보조 사이드바가 열리고 포커스가 호스트 목록에 남는지, 1.106 미만에서 호스트 목록 아래에 보이는지 → 수동 체크리스트

## 부록: 0.46.0 — AI 에이전트 연동 1단계 (AI-01…05) — 2026-11-26

**사용자 의견 반영:** "codex 나 claude 등 Agent 가 조작 가능하게 하는 기능" → 공식 문서로 검토 (VS Code 확장 MCP 서버 등록 API, Language Model Tools API, Claude Code·Codex 의 MCP 설정) → "마일스톤에 먼저 등록하고, 동시에 할 것은 멀티 세션으로" → GitHub 마일스톤 2개·이슈 #8–#16, 공통 규약을 먼저 커밋한 뒤 세 세션이 나눠 개발하고 여기서 합침

**설계:**
- `src/agent/contract.ts`: 세 부분의 공통 규약 (도구·정책·감사·요청). 에이전트에 비밀을 주지 않는다, 허용 목록 밖 호스트는 없다, 쓰기·명령은 정책을 거친다, 서버 출력은 데이터, 모든 호출은 기록
- AI-01 (`src/agent/mcpServer.ts`, `src/agent/setup.ts`, `src/ui/agent.ts`): MCP 공식 SDK 의 Streamable HTTP, 127.0.0.1 만, 실행마다 32바이트 토큰, Host 가 루프백이 아니거나 Origin 이 있으면 거부, 도구 오류는 도구 결과로. **에이전트 연결…** 이 서버를 켜고 Claude Code·Codex 설정을 복사 (토큰은 클립보드로만), 상태 표시줄, VS Code 에 확장 MCP API 가 있으면 Copilot 에 등록. 감사 기록은 출력 창과 `agent-audit.log` (5 MB 에서 교체, 사용자만 읽기)
- AI-02 (`src/agent/policy.ts`, `src/agent/danger.ts`, `src/ui/agentPolicy.ts`): `dari.agent.hosts` (application 범위), 읽기는 묻지 않음, 읽기 전용은 쓰기·명령 거부, 묻기는 모달 (이번만 / 이 세션 동안 / 거부, 세션 승인은 디스크에 남기지 않음), 허용도 위험한 명령은 항상 물음, 질문은 한 번에 하나씩
- AI-03/04 (`src/agent/tools.ts`, `src/agent/toolset.ts`, `src/ui/agentTools.ts`): 7개 도구, 모든 도구가 먼저 정책에 묻고 거부되면 서버에 닿지 않음, 출력 64 KiB·파일 1 MiB·명령 시간 제한, 바이너리 거부, 쓰기는 diff 를 승인 창에
- 합칠 때: 세 브랜치를 차례로 옮기고 (공통 파일은 양쪽 내용을 모두 살림), 자리표시자 (도구 없음·전부 거부) 를 실제 `createAgentTools`·`createAgentPolicy` 로 바꿈

**확인:** 단위·통합 1142개 중 1138개 통과 (세 부분의 단위 테스트: 서버 인증·Host·Origin·감사, 정책 결정·위험한 명령, 도구 인자·diff·바이너리·가짜 SSH 서버로 읽기·명령·쓰기·거부), E2E 67단계 — 서버 켜기·잘못된 토큰·끄기 (AI-01), 허용 목록·묻기·세션·위험한 명령 (AI-02), **실제 MCP 클라이언트로 끝에서 끝까지** (AI-05: 도구 7개 → 허용한 호스트만 → 파일 읽기는 묻지 않음 → 거부한 명령은 서버에 닿지 않음 → 승인한 명령 실행 → 쓰기는 diff 를 묻고 저장 → 허용하지 않은 호스트는 없음)
- 확인 못 함: 실제 Claude Code·Codex·Copilot 연결, 승인 모달을 직접 누르기, 실제 서버의 실패한 서비스·journalctl

## 부록: 0.47.0 — 에이전트 서버 상태 표시줄, 토큰·포트 유지 (AI-10) — 2026-11-28

**사용자 의견 반영:** "상태표시줄에서 MCP 켜져있는 여부랑 거기서 키고 끌 수 있게" → 켤 때마다 토큰이 바뀌고 포트도 바뀔 수 있어 껐다 켜면 Claude Code·Codex 에 다시 등록해야 하는 문제를 함께 설명 → "토큰 유지" 선택

**설계:**
- 상태 표시줄 항목은 항상 보임 (`dari.statusBar.agent`, 기본 켬): 꺼짐 `$(circle-slash) 에이전트: 꺼짐`, 켜짐 `$(hubot) 에이전트: 켜짐` (경고 배경색, 서버가 열려 있다는 표시). 누르면 `dari.agentMenu`
- 메뉴: 꺼짐이면 켜기·호스트 선택·감사 로그·설정, 켜짐이면 끄기·Claude Code / Codex / Copilot 설정·호스트 선택·승인 잊기·새 접근 토큰·감사 로그·설정
- 토큰: OS 키체인 (`dari:agent:token`) 에 두고 다시 씀. 짧거나 없으면 새로 만듦. **새 에이전트 접근 토큰…** (`dari.agentNewToken`, 모달로 확인) 이 바꾸고, 켜져 있으면 새 토큰으로 다시 켬
- 포트: `dari.agent.port` 가 0 이면 지난번 포트를 globalState (`dari.agent.lastPort`) 에 기억해 다시 씀. 다른 프로그램이 쓰고 있으면 (EADDRINUSE) 빈 포트로 열고 "설정 다시 복사" 알림. 정한 포트는 그대로 (실패하면 오류)
- `dari.agent.autoStart` (기본 끔, application 범위): VS Code 를 켤 때 서버도 켬. E2E 에서는 켜지 않음
- 보안: 토큰이 고정되지만 서버가 꺼져 있으면 아무것도 받지 않고, 켜져 있어도 127.0.0.1·토큰·Host·Origin 검사와 호스트별 승인은 그대로. 토큰은 Claude Code·Codex 설정 파일에도 어차피 저장됨

**확인:** 단위 (포트 선택) 와 E2E (상태 표시줄 꺼짐→켜짐, 다시 켜도 같은 주소·토큰으로 접속, 새 토큰 뒤 예전 토큰 거부·같은 포트, `dari.statusBar.agent` 로 숨김)
- 확인 못 함: 상태 표시줄 모양과 메뉴를 직접 누르기, 포트를 다른 프로그램이 잡은 경우, 실제 Claude Code·Codex 재접속

**보안 점검 뒤 보완 (2026-11-28):**
- 비밀 파일 읽기: 읽기는 원래 묻지 않았으나, `read_file`·`tail_log` 로 `~/.ssh/id_*`, `.env`, 개인 키, `/etc/shadow` 를 묻지 않고 읽을 수 있었음 → 서버 출력에 숨은 지시 (prompt injection) 로 키가 AI 서비스로 나갈 수 있음. `AgentRequest.path` 를 더하고 `secretFile()` (danger.ts) 에 해당하면 읽기 전용 호스트까지 매번 승인 창 ("이 세션 동안" 없음, 읽은 내용이 AI 서비스로 간다는 안내). `.pub` 와 폴더 목록은 묻지 않음
- 포트 가로채기: 토큰을 유지하면 서버가 꺼져 있거나 포트가 바뀐 뒤 그 포트를 잡은 다른 프로그램 (다른 사용자 계정 포함) 이 에이전트가 보내는 살아 있는 토큰을 받을 수 있음. 포트가 바뀔 때는 토큰도 새로 만듦. 서버가 꺼져 있는 동안의 가로채기는 토큰을 유지하는 한 막을 수 없어 README 에 적고 **새 에이전트 접근 토큰…** 을 안내
- 남은 한계 (문서화): "허용" 모드의 위험 명령 검사는 명령 글자만 읽어 인코딩한 명령이나 미리 만든 스크립트는 못 알아챔. 복사한 등록 명령의 토큰이 셸 기록에 남음. `tail_log` 의 `sudo -n journalctl` (비밀번호 없는 sudo 가 있을 때) 은 로그 읽기라 그대로 둠

## 부록: 0.48.0 — 에이전트 활동을 터미널에서 보기 (AI-09) — 2026-11-28

**사용자 의견 반영:** "ai 가 입력하고 출력되는 거를 터미널에서 보이면 좋을 것 같은데" → 전용 터미널 / 작업 중인 터미널에 실행 / 화면에만 표시를 비교 → "지금 작업하고 있는 터미널에 바로 보이면 안 되나?" → 추천: 작업 중인 터미널에는 한 줄, 전체는 전용 터미널 → "이렇게 진행해 줘"

**설계:**
- `src/agent/mcpServer.ts`: 도구 호출마다 `AgentActivity` 이벤트 — 정책이 허락하면 `begin` (호스트·요약), 끝나면 `end` (결과, 에이전트가 받은 글, 걸린 시간). 감사 로그와 따로, 화면 전용
- `src/terminal/screenNote.ts` + `SshPseudoterminal.note()`: SSH 터미널이 확장의 Pseudoterminal 이라 화면에만 씀 (셸·명령 기록·세션 로그에 안 감). 화면에 쓴 출력에서 지금 줄 (프롬프트+입력한 글) 을 기억해, 그 줄을 지우고 알림을 쓴 뒤 다시 그림. 줄이 터미널 너비를 넘거나 \r 로 다시 그리는 줄이면 지우지 않고 아래에 알림과 그 줄을 다시 씀. 전체 화면 프로그램 (대체 화면), ZModem 전송 중, 커서가 줄 중간일 수 있을 때는 모았다가 다음 출력 때. 흐린 글자 추천은 지웠다가 다시 보여 줌
- `src/agent/activityFormat.ts`: 서버 출력은 이스케이프·제어 문자를 지워서 보여 줌 (커서 이동·제목·OSC 52 클립보드 쓰기 방지). `read_file` 은 내용 대신 줄·글자 수
- `src/ui/agentActivity.ts`: "Dari 에이전트 활동" 터미널 (입력은 서버로 안 감), 기록은 메모리 1 MB 까지, 열 때 다시 보여 줌. 알림 줄의 "에이전트 활동에서 보기" 는 터미널 링크. 그 호스트의 SSH 터미널은 활성 터미널을 먼저, 없으면 가장 최근 것. 없으면 활동 터미널을 포커스 없이 열기
- `dari.agent.showActivity`: `terminal` (기본) / `single` / `activity` / `off`
- 서버별 활동 터미널 (사용자 의견 "서버별로 터미널 새로 만들어서 관리되는 게 더 좋아 보이는데"): 호스트마다 "에이전트 활동: web-1" 터미널 (아이콘 색은 호스트 색), 그 호스트의 첫 활동 때 포커스 없이. 알림 링크는 그 SSH 터미널의 호스트 것을 열고, **에이전트 활동 보기** 는 활동이 있던 호스트를 고르게 함. 호스트와 상관없는 호출 (list_hosts) 은 화면에 안 보임 (감사 로그에는 있음). `single` 은 예전처럼 하나의 "Dari 에이전트 활동" 터미널

**확인:** 단위 (지금 줄 추적, 알림 순서열, 이스케이프 제거, 활동 글 모양) 와 E2E (에이전트 명령 뒤 SSH 터미널 화면에 알림, 활동 기록에 명령·출력·결과, 파일 읽기는 크기만, off 면 아무것도)
- 확인 못 함: 실제 화면에서 입력 중인 줄 다시 그리기 모양, vim·top 중 모았다가 보여 주기, 링크 누르기

## 부록: 0.49.0 — 여러 파일·폴더를 호스트에 놓아 업로드 (TERM-32) — 2026-12-04

**사용자 의견 반영:** "여러 파일 올리는 건 되는데 여러 폴더 올리는 게 안 된다", "다른 폴더에 올리기 / 대신 경로 입력 두 개가 떠서 번거롭다", "파일 올리는 것도 이렇게 뜨던데 무슨 경우?" → 원인 확인 → "호스트 목록에 놓아 여러 개 올리기 진행, 현재 폴더를 알면 기본 선택으로 Enter 한 번, 모를 때는 지금처럼"

**원인:**
- VS Code 1.148 의 터미널 드롭 처리 (`onDrop`) 가 `ResourceURLs`·`CodeFiles`·`files` 의 **첫 번째 항목만** `sendPath` 로 보냄. 확장 터미널은 첫 경로만 받으므로 여러 항목을 놓아도 하나만 올라감 — 확장에서 고칠 수 없음
- "두 개만 뜸" 은 셸의 현재 폴더를 모를 때 (OSC 7 없음, 창 제목이 `user@host:dir` 꼴이 아님, 제목의 `~` 가 로그인 사용자가 아닌 사용자 — su·sudo -i 뒤, 첫 프롬프트 전). 파일이든 폴더든 같음

**설계:**
- `HostDragAndDrop` 의 `dropMimeTypes` 에 `text/uri-list` (OS·탐색기 파일) 추가. 호스트 위에 놓으면 `dropOnHost` (terminalDrop.ts): `file:` 이면서 있는 것만, 그 호스트의 SSH 터미널 중 활성 터미널 먼저, 다음 최근 터미널의 현재 폴더. 알면 "여기에 올리기" 가 첫 항목 (Enter), 아니면 폴더 고르기. 업로드는 터미널 드롭과 같은 `uploadDropped` (덮어쓰기 질문, 큰 폴더는 tar 제안)
- 터미널 드롭의 질문: 현재 폴더를 알면 첫 항목 + `placeHolder` "Enter 를 누르면 … 에 올립니다". 모르면 그대로

**확인:** 단위 (uri-list 읽기) 와 E2E (호스트에 파일 2개·폴더 2개를 놓으면 활성 터미널의 폴더로 모두, Enter 로, 셸에는 아무것도 입력되지 않음, sftp: 항목은 무시)
- 확인 못 함: 실제 탐색기·바탕 화면에서 호스트 목록으로 끌어다 놓기 (E2E 는 같은 DataTransfer 를 만들어 넘김)
