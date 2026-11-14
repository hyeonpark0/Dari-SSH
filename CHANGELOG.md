# Changelog

## 0.12.0

- **Tabby에서 가져오기**: Tabby 의 `config.yaml` 에서 SSH 프로필을 그룹(중첩 포함)·점프 호스트(새 id 로 연결)·프록시·포트 포워딩·로그인 스크립트·키·알고리즘·세션 옵션과 함께 가져오기. 이미 있는 호스트는 건너뜀, 암호화된 설정은 안내
- 알고리즘 설정 (`algorithms`, 호스트 편집 화면): 오래된 장비용 `+추가` / `-빼기` / `^맨 앞` (OpenSSH 문법), 지원하지 않는 이름은 경고 후 무시. `~/.ssh/config` 의 `KexAlgorithms`·`HostKeyAlgorithms`·`Ciphers`·`MACs`·`Compression` 도 읽음. 연결 로그에 협상된 알고리즘 기록
- PuTTY 키(.ppk v2) 동작 확인
- 원격 폴더가 열린 상태에서 연결 끊기·모두 끊기 → 확인 창
- 호스트를 삭제할 때 같은 계정(user@host:port)을 쓰는 다른 호스트가 있으면 저장된 비밀번호를 지우지 않음
- 현재 경로 추적 설정 예에 zsh·fish 추가
- 함께 포함되는 라이브러리의 라이선스를 THIRD_PARTY_NOTICES.md 에 추가

## 0.11.0

- SFTP 가 없는 서버 지원: SFTP 를 열 수 없으면 셸 명령(`stat -c`, `cat`, `mv`, `rm`, `mkdir`, `chmod`)으로 자동 전환해 원격 폴더·파일 편집, 업로드·다운로드, 권한 변경, 서버 변경 감지가 그대로 동작 (한 번 알림)
  - 저장은 SFTP 와 같게 임시 파일 + `mv`, 권한 유지, 폴더에 쓰기 권한이 없으면 제자리 저장, 심볼릭 링크는 링크를 유지
  - 파일 내용은 SSH 채널로 바이트 그대로 (한글·바이너리 확인)
- 실제 BusyBox 서버에서 sshd 의 SFTP 를 끈 컨테이너로 확인 (Docker 시나리오 10)

## 0.10.0

- X11 포워딩 (호스트의 `x11`, `~/.ssh/config` 의 `ForwardX11 yes`, 호스트 편집 화면 → 연결): VcXsrv·Xming·XQuartz 등 이 PC의 X 서버로 원격 GUI 프로그램 창을 띄움
  - OpenSSH 와 같은 가짜 쿠키 방식: 서버에는 임의 쿠키, 접속 시 `xauth` 의 진짜 쿠키로 교체(없으면 인증 없이 — 접근 제어를 끈 X 서버용), 쿠키가 다른 접속은 거부
  - `dari.x11Display` (비우면 `$DISPLAY`, Windows 는 `localhost:0.0`), `:0`·`host:0.0`·XQuartz 소켓 경로 지원
  - 서버가 거부하면(`X11Forwarding no`, xauth 없음) 이유를 보여 주고 X11 없이 터미널 열기, X 서버가 없으면 한 번만 안내
- 실제 OpenSSH 서버(Docker 시나리오 9)에서 xdpyinfo 접속이 이 PC로 오고 쿠키가 바뀌는 것 확인

## 0.9.0

- 호스트 편집 화면 (Webview): 일반 / 연결 / 터미널 / 포트 포워딩 / 로그인 스크립트 탭, VS Code 테마 색, 키보드(←/→ 로 탭 이동, Ctrl+S 저장), 항목별 오류 표시와 오류가 있는 탭 표시, 키 파일 고르기, 비밀번호 저장·삭제 버튼. 기본값과 같은 값은 settings.json 에서 빼서 짧게 유지
- 기존 항목별 편집은 **호스트 편집 (목록)…** 으로 남김
- 포워딩 포트가 사용 중이면 다음 빈 포트를 이번에만 쓸지 제안 (접속할 때 자동 시작하는 포워딩, 포워딩 추가 모두)

## 0.8.0

- sudo 비밀번호 제안: 터미널에서 `[sudo] password for 사용자:` 를 감지하면 저장된 로그인 비밀번호 입력을 알림으로 제안. 누르기 전에는 입력하지 않고, 그 사이 터미널에 입력·출력이 있으면 입력하지 않음. sudo 가 거부하면 그 터미널에서는 다시 제안하지 않음 (`dari.terminal.sudoPassword`)
- 창을 다시 로드한 뒤 열려 있던 SSH 터미널 다시 열기 (같은 폴더에서, `dari.terminal.restore`: ask / always / never)
- 마지막 폴더 기억 (`rememberCwd`, 호스트 편집에도 추가)
- 빠른 연결 터미널 탭 우클릭 → **호스트로 저장**
- Docker 테스트 서버에 sudo 추가 (시나리오 8: 실제 sudo 프롬프트 감지·입력)

## 0.7.0

- 원격 폴더·파일 열기, 서버 검색 폴더 고르기: 경로를 입력하는 대신 서버 폴더 목록에서 고르기 (`..`, 홈, 입력해서 걸러 내기, `/절대`·`~/`·`../` 경로 입력 후 Enter로 이동)
- 원격 폴더·파일이 열린 상태에서 연결이 끊기면 알림과 **다시 연결** 버튼 (창을 닫을 때는 알리지 않음)
- `dari.hostDefaults`: 내 호스트 모두에 적용할 기본값 (사용자, 포트, 인증, 키, keepalive, 세션 종료 동작 등). 호스트 값이 우선
- 새 호스트 id 를 이름 기반으로 (`web-1-3fa2`), `sftp://` 주소가 탭 툴팁 등에서 `id:/경로` 로 표시
- 활성화 시간을 출력 창에 기록 (측정: 약 33ms, 번들 455KB)

## 0.6.0

- 다국어: 영어(기본) / 한국어. VS Code 표시 언어가 한국어이면 한국어로 표시
  - 명령 이름·설정 설명·환영 화면: `package.nls.json` / `package.nls.ko.json`
  - 알림·입력창·터미널 안내·오류 메시지: `l10n/bundle.l10n.ko.json` (378개)
  - 한국어로 쓰려면 "Korean Language Pack for Visual Studio Code" 설치 후 "Configure Display Language" 에서 한국어 선택
- 영어 README (Marketplace용), 한국어는 README.ko.md
- 번역 누락·자리표시자 불일치·코드에 남은 한국어를 잡는 테스트 추가

## 0.5.0

- 서버에서 텍스트 검색 / 파일 이름 검색: 원격 폴더 우클릭 또는 명령 팔레트. 서버의 `grep`·`find` 를 실행해 파일을 내려받지 않음 (GNU·BusyBox 확인, `/정규식/`, 대소문자 자동 구분, `dari.search.exclude`·`dari.search.maxResults`)
- 쓰기 권한이 없는 원격 파일은 읽기 전용으로 열림 (서버의 `id` 로 내 uid/그룹 확인, 실패하면 권한 비트로 판단)
- 탐색기 속도: 폴더 목록·파일 정보를 짧게 기억 (`dari.sftp.cacheSeconds`, 기본 3초). 에디터에 열린 파일은 항상 서버에서 확인해 저장 충돌 감지는 그대로
- 상태 표시줄에 연결된 호스트, 눌러서 터미널 열기·연결 끊기 ("연결된 호스트 보기")
- 최근 접속 호스트 표시 개수 설정 `dari.recentHostsCount`
- CI에 `npm audit` (런타임 의존성) 추가

## 0.4.0

- 이름 확정: **Dari SSH** (확장 id `idevel.dari-ssh`, 설정 접두어 `dari.`)
- 이전 설정 `sshTool.*` 을 처음 실행할 때 `dari.*` 로 자동으로 옮김 (알림에서 이전 설정 지우기 가능)
- 확장 id가 바뀌어 OS 키체인에 저장한 비밀번호·키 암호, "저장 안 함"·ProxyCommand 승인 기록은 이어지지 않음 → 한 번 다시 입력
- 이전 확장(`idevel.vscode-ssh-tool`)은 제거하세요 (둘 다 설치하면 사이드바가 두 개 보임)
- GitHub 저장소, CI(GitHub Actions), 커밋 규칙(CONTRIBUTING.md) 추가

## 0.3.0

- SOCKS5 / HTTP CONNECT 프록시 경유 접속 (`proxy`), 호스트 이름은 프록시가 해석
- 에이전트 포워딩 (`agentForward`, `~/.ssh/config` 의 ForwardAgent). 요청하지 않은 에이전트 채널은 거부
- 세션 종료 동작 `onSessionEnd`: auto / keep / close / reconnect(1·2·5·10·20초 간격 자동 재연결)
- `~/.ssh/config` 의 `Include` (상대 경로·~·와일드카드, 포함된 파일 변경도 감지)
- SFTP 동시 요청을 호스트당 16개로 제한
- 저장 충돌: 서버에서 바뀐 파일을 덮어쓰지 않음을 E2E로 확인 (VS Code가 "File Modified Since" 로 거부)
- 호스트 편집에 프록시 / 에이전트 포워딩 / 연결이 끝났을 때 항목 추가

## 0.2.2

- 점프 호스트 실패 안내를 원인별로 구분 (실제 OpenSSH 서버로 확인): 응답 없음(방화벽·주소) / 연결 거부(해당 주소에 SSH 서버 없음) / 포워딩 금지(sshd AllowTcpForwarding)
- Docker OpenSSH 테스트 추가 (test/docker)

## 0.2.1

- 점프 호스트에서 대상 서버로 연결이 안 될 때 무한정 기다리던 문제: 연결 제한 시간(readyTimeout, 기본 20초) 안에 응답이 없으면 원인과 확인 방법(nc -vz)을 보여 주고 중단
- 점프 호스트를 거쳐 연결하는 중에도 Ctrl+C로 취소 가능
- 터미널에 "점프 호스트 X 에서 host:port 로 연결 중…" 표시, 로그에 점프 호스트 줄이 두 번 찍히던 문제 수정

## 0.2.0

- 점프 호스트: `jumpHost` (호스트 이름/id/`user@host:port`, 여러 단계), `~/.ssh/config` 의 ProxyJump. 같은 점프 호스트 연결을 공유
- ProxyCommand (`%h %p %r`, 처음 실행 시 확인, 셸 연산자 거부)
- 포트 포워딩 Local / Remote / Dynamic(SOCKS5): 추가 마법사, 호스트 설정에 저장, 접속 시 자동 시작, 사이드바 상태 표시, 포워딩만 연결
- 탐색기 우클릭(sftp): 다운로드, 파일/폴더 업로드, 권한 변경, 원격 경로 복사, 여기서 SSH 터미널 열기
- 서버 쪽 파일 변경 감지 (`sshTool.sftp.watchInterval`, 기본 5초), 큰 파일 열기 전 확인 (`sshTool.sftp.largeFileWarningMB`)
- 터미널: 현재 경로 추적(OSC 7), 동적 제목(선택), 로그인 스크립트, Backspace 설정, 탭 우클릭 메뉴(다시 연결 / 현재 경로 열기·복사), 터미널 `+` 메뉴에 SSH
- 호스트 편집 화면, `~/.ssh/config` 호스트를 내 호스트로 복사, 최근 접속 호스트를 먼저 표시
- 오류 알림에 "다시 시도" 버튼
- 키바인딩에서 `"args": "호스트 이름"` 으로 특정 호스트 연결

## 0.1.1

- 비밀번호·키 암호 입력창 아래에 `☐ 비밀번호 저장` / `☑ 비밀번호 저장` 표시 (오른쪽 위 버튼으로 켜고 끄기)
- 저장을 켜지 않고 로그인에 성공하면 "비밀번호를 저장할까요? [저장] [저장 안 함]" 알림. "저장 안 함"은 그 호스트(키)에 대해 기억하고, "SSH: 비밀번호 저장" 명령으로 언제든 저장 가능
- 비밀번호를 틀리면 최대 3번까지 다시 입력 (이전에는 한 번 틀리면 접속 실패)
- 실제로 로그인에 성공한 비밀번호만 저장 (틀린 비밀번호가 저장될 수 있던 문제 수정)

## 0.1.0 — MVP

- 사이드바 호스트 목록 (settings + ~/.ssh/config, 그룹)
- SSH 터미널 (Pseudoterminal, UTF-8, 창 크기, 연결 재사용, 종료 후 Enter로 다시 연결)
- 인증: none / 에이전트 / 개인 키(암호 포함, 저장) / 비밀번호(저장) / keyboard-interactive / 2단계 인증
- 호스트 키 확인 (~/.ssh/known_hosts, 변경된 키 거부)
- sftp:// 파일 시스템: 탐색기에서 원격 폴더 열기, 에디터에서 편집·저장 (임시 파일 + rename, 권한 유지)
- 빠른 연결 (user@host:port), 호스트 추가 마법사
- settings.json 평문 비밀번호를 OS 키체인으로 옮기기
