<h1 align="center">Dari SSH</h1>

<p align="center">
  <b>서버에 아무것도 설치하지 않고, VS Code 안에서 SSH 터미널과 원격 파일 편집</b>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh"><img src="https://img.shields.io/visual-studio-marketplace/v/kopensource.dari-ssh?label=VS%20Code%20Marketplace&color=0047A0" alt="VS Code Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh"><img src="https://img.shields.io/visual-studio-marketplace/i/kopensource.dari-ssh?color=0047A0" alt="Installs"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh&ssr=false#review-details"><img src="https://img.shields.io/visual-studio-marketplace/r/kopensource.dari-ssh?color=CD2E3A" alt="Rating"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-CD2E3A" alt="MIT license"></a>
  <a href="https://github.com/sponsors/hyeonpark0"><img src="https://img.shields.io/github/sponsors/hyeonpark0?label=Sponsor&logo=githubsponsors&color=EA4AAA" alt="Sponsor"></a>
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="#설치">설치</a> ·
  <a href="#빠른-시작">빠른 시작</a> ·
  <a href="SUPPORT.md">지원</a> ·
  <a href="#후원">후원</a> ·
  <a href="CONTRIBUTING.md">기여</a> ·
  <a href="CHANGELOG.md">변경 기록</a>
</p>

[K-OpenSource](#라이선스) 프로젝트입니다. [Tabby](https://github.com/Eugeny/tabby)의 SSH 기능 설계를 참고해 만들었습니다.

- SSH 터미널: VS Code 터미널 그대로 (한글, 창 크기 변경, 같은 연결로 터미널 여러 개), 출력의 `error`·`warning` 같은 키워드 강조
- 입력하는 동안 명령 추천: 그 호스트에서 실행한 명령을 커서 뒤에 흐리게 (Tab 으로 받아들임), Ctrl+Space 로 목록
- 원격 파일 편집: `sftp://` 로 원격 폴더를 탐색기에 열고 VS Code 에디터로 수정·저장
- 호스트 관리: 사이드바에 내 호스트 + `~/.ssh/config` 호스트 표시
- 인증: 비밀번호 / 개인 키(암호 포함) / SSH 에이전트 / 대화형(OTP, 2단계 인증)
- SSH 가 없는 서버를 위한 FTP / FTPS 호스트: 파일을 같은 방식으로 열고 편집하고 올리고 받기 (파일만)
- AI 에이전트 (Claude Code, Codex, Copilot) 가 로컬 MCP 서버로 호스트를 다룸: 허용한 호스트만, 바꾸는 작업은 모두 직접 승인, 비밀 정보는 넘기지 않음
- 점프 호스트(ProxyJump, 여러 단계) / ProxyCommand / SOCKS5·HTTP 프록시
- 에이전트 포워딩, 끊기면 자동 다시 연결(선택)
- 포트 포워딩: Local(-L) / Remote(-R) / Dynamic SOCKS5(-D), 사이드바에서 상태 확인
- 탐색기 우클릭: 다운로드 / 업로드 / 권한 변경 / 원격 경로 복사 / 여기서 터미널 열기
- 파일이나 폴더를 SSH 터미널에 끌어다 놓으면 셸이 있는 폴더에 업로드
- 서버에서 바뀐 파일을 자동 감지해 에디터에 반영, 쓰기 권한이 없는 파일은 읽기 전용으로 열기 — 또는 서버의 `sudo` 로 편집
- 서버에서 바로 검색: 텍스트(`grep`) / 파일 이름(`find`) — 파일을 내려받지 않아 빠름
- 상태 표시줄에 연결된 호스트 표시
- 비밀번호·키 암호는 OS 키체인(VS Code SecretStorage)에 저장, 호스트 키는 `~/.ssh/known_hosts` 로 확인

Remote-SSH와 달리 서버에 VS Code Server를 설치하지 않습니다. 서버에 필요한 것은 SSH뿐입니다. 파일은 SFTP(OpenSSH 기본 포함)로, SFTP가 없는 서버에서는 셸 명령으로 다룹니다.

### 왜 "다리(Dari)" 인가요?

**Dari** 는 한국어 **"다리"** 에서 왔습니다.
Dari SSH 는 내 VS Code 와 서버를 잇는 **다리** 입니다. SSH 로 서버와 연결하고,
그 다리를 건너 서버의 파일과 터미널을 오갑니다. 건너편(서버)에는 아무것도 짓지 않습니다 —
서버에 설치하는 것 없이, 다리는 모두 내 쪽에서 놓습니다.

## 설치

- **VS Code 마켓플레이스**: 확장 보기에서 **Dari SSH** 를 검색하거나 [마켓플레이스 페이지](https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh) 를 엽니다.
- 명령줄: `code --install-extension kopensource.dari-ssh`
- 오프라인: [Releases](https://github.com/hyeonpark0/Dari-SSH/releases) 페이지에서 버전의 `.vsix` 를 받아 확장 보기 → `…` → **VSIX에서 설치…**

VS Code 1.90 이상이 필요합니다. 서버에는 SSH (또는 FTP/FTPS) 만 있으면 됩니다.

## 빠른 시작

1. 왼쪽 Activity Bar의 **SSH** 아이콘을 누릅니다.
2. **+ (호스트 추가)** 로 주소·사용자·포트·인증 방식을 입력합니다. 또는 **빠른 연결**에서 `user@host:port` 를 바로 입력합니다.
3. 호스트 옆 버튼
   - **터미널 열기**: SSH 터미널
   - **원격 폴더 열기**: 서버 폴더를 목록에서 골라(또는 `/var/www`, `~/app`, `../log` 처럼 경로 입력) 탐색기에 추가 → 파일을 열어 편집·저장
4. 처음 접속하는 서버는 호스트 키 지문을 확인하는 창이 뜹니다. **신뢰하고 저장**을 누르면 `~/.ssh/known_hosts` 에 기록됩니다.
5. 그룹 정리: 호스트(Ctrl/Shift 로 여러 개)나 그룹을 다른 그룹·호스트·"내 호스트" 위로 끌어다 놓습니다. 키보드로는 우클릭 → **그룹으로 이동…** / **그룹 이름 바꾸기…**. **새 그룹…** (호스트 목록 **…** 메뉴, 또는 "내 호스트"·그룹·호스트 우클릭) 으로 호스트가 없어도 그룹을 먼저 만들 수 있습니다: 우클릭한 그룹 안에, 또는 우클릭한 호스트와 같은 단계에. 빈 그룹은 호스트가 들어갈 때까지 "호스트 없음" 으로 목록에 남습니다 (`dari.hostGroups` 에 저장). **그룹 삭제** 는 빈 그룹이면 바로 지우고, 호스트가 있으면 먼저 물은 뒤 호스트와 하위 그룹을 한 단계 위로 옮깁니다 — 호스트는 지우지 않습니다.
6. **접속 정보**: 호스트를 클릭하면 (방향키로 옮겨도) 오른쪽 **접속 정보** 뷰에 로그인에 필요한 것이 보입니다: 이름, 주소와 포트, 프로토콜, 사용자, 인증 방식, 개인 키 파일 (암호가 저장됐는지도 — 키 내용은 보이지 않음), SSH 에이전트, 인증 프로필, 그룹. 주소·사용자·`user@host` 복사 버튼이 있습니다. 저장된 비밀번호는 **눈 아이콘** 을 누르기 전까지 가려져 있습니다 (그때만 OS 키체인에서 읽음). 나머지는 **호스트 편집…** 으로 엽니다. 호스트를 선택하기만 해서는 연결하지 않습니다. VS Code 1.106 이상은 **보조 사이드바** 에, 그 이전 버전은 호스트 목록 아래에 보입니다 (원하는 곳으로 끌어 옮길 수 있음). 선택할 때 뷰가 열리지 않게 하려면 `dari.hostDetails.openOnSelect` 를 끕니다. 우클릭 → **접속 정보 보기** 는 항상 엽니다.

### 키 로그인으로 바꾸기

호스트 우클릭 → **키로 로그인하도록 설정…**: `~/.ssh` 의 키를 고르거나 새 ed25519 키를 만듭니다 (암호 선택). 지금 로그인으로 서버의 `~/.ssh/authorized_keys` 에 키를 추가하고 (`ssh-copy-id` 처럼, 설치 없음), 키만으로 로그인이 되는지 확인한 뒤에 호스트를 그 키로 바꿉니다. 그다음 저장된 비밀번호를 지울 수 있습니다.

### 사용자 키

`SSH: 사용자 키 관리…` (호스트 목록의 `...` 메뉴에도 있음) 는 이 PC 의 SSH 키 쌍을 보여 주고 관리합니다. 모두 이 PC 안에서만 합니다:

- 목록: `~/.ssh` 의 개인 키 (`.pub` 가 있는 파일, 또는 개인 키처럼 시작하는 파일) 와 호스트가 가리키는 모든 키 파일 (`dari.hosts` 의 `privateKeys`, `~/.ssh/config` 의 `IdentityFile`. `~/.ssh` 밖에 있거나 없는 파일도). 키마다 종류와 크기 (ED25519 256, RSA 4096…), SHA256 지문 (`ssh-keygen -l` 과 같은 형식), 주석, 암호화 여부와 저장된 암호, 그 키를 쓰는 호스트. 키를 지정하지 않은 호스트는 `~/.ssh/id_ed25519`, `id_ecdsa`, `id_rsa` 를 쓰는 것으로 셉니다 ("기본 키"). 암호화된 키도 암호를 묻지 않고 읽습니다. 입력해서 거르기.
- **새 키 만들기…**: ED25519 (권장), RSA 4096, ECDSA 256 중에서 고르고 파일 이름, 주석, 암호 (선택). 소유자만 읽을 수 있게 (0600) `.pub` 와 함께 쓰며 있는 파일은 덮어쓰지 않습니다. **키 파일 가져오기…** 는 개인 키 (OpenSSH, PEM, PuTTY `.ppk`. 암호화돼 있어도 됨) 를 확인한 뒤 `.pub` 와 함께 `~/.ssh` 로 복사합니다.
- 키마다: **공개 키 복사**, **공개 키 내보내기…**, **호스트에서 쓰기…** (호스트의 `privateKeys` 에 추가), **서버에 키 로그인 설정…** (이 키로 "키로 로그인하도록 설정…") 또는 **서버의 authorized_keys에 추가…**, **암호 걸기 / 바꾸기 / 없애기…** (ED25519, RSA, ECDSA 키. `ssh-keygen -p` 처럼 확장 안에서 하므로 로컬 `ssh-keygen` 이 없어도 됨. 옛 PEM 키는 물어본 뒤 OpenSSH 형식으로 다시 씀. 저장된 암호도 따라 바뀜), **저장된 암호 지우기**, **파일 탐색기에서 보기**, **삭제…** (아직 쓰는 호스트를 알려 주는 확인 뒤 키와 `.pub` 를 휴지통으로).
- 스크립트용: `executeCommand('dari.manageKeys', { action: 'list' | 'generate' | 'import' | 'copyPublicKey' | 'exportPublicKey' | 'changePassphrase' | 'forgetPassphrase' | 'useInHost' | 'delete', … })` 는 `list`·`copyPublicKey` 이면 화면 없이 결과를 돌려줍니다. 다른 동작은 목록에서와 같은 단계를 보여 줍니다 (묻지 않고 실행하는 것은 확장 자체 테스트에서만).

### 비밀번호 저장

- 비밀번호 입력창 아래에 `☐ 비밀번호 저장` 이 보입니다. 입력창 **오른쪽 위 ○ 버튼**을 누르면 `☑ 비밀번호 저장` 으로 바뀌고, 로그인에 성공하면 OS 키체인에 저장되어 다음부터 묻지 않습니다.
- 켜지 않고 로그인하면 오른쪽 아래에 **"비밀번호를 저장할까요? [저장] [저장 안 함]"** 알림이 뜹니다. "저장 안 함"을 누르면 그 호스트는 다시 묻지 않습니다 (나중에 호스트 우클릭 → "비밀번호 저장"으로 저장 가능).
- 비밀번호를 틀리면 3번까지 다시 입력할 수 있습니다. 실제로 로그인에 성공한 비밀번호만 저장됩니다.
- 암호가 걸린 개인 키의 암호도 같은 방식으로 저장합니다.
- **저장된 비밀번호 보기·바꾸기**: 호스트 우클릭 → **호스트 편집** → 일반 → **비밀번호**. 평소에는 가려져 있고 저장된 비밀번호가 있는지만 보여 줍니다. **눈 아이콘** 을 누르면 평문으로 보이고 (그때만 OS 키체인에서 읽음), 한 번 더 누르면 다시 가립니다. 새 비밀번호를 입력하고 **저장** 하면 바뀌고, 칸을 비우고 **저장** 하면 삭제합니다 (먼저 묻습니다). 손대지 않으면 그대로입니다. 사용자 이름이 없는 호스트는 여기서 비밀번호를 저장할 수 없습니다 (접속할 때 둘 다 물음). 사용자를 인증 프로필에서 가져오는 호스트는 프로필의 비밀번호를 보여 주고 바꿉니다 — 그 프로필을 쓰는 모든 호스트가 함께 씁니다.

## 설정 예시 (`settings.json`)

```jsonc
{
  "dari.hosts": [
    {
      "id": "6f1c2a4e-…",            // 자동 생성 (sftp://<id>/경로 에 사용)
      "name": "웹서버-1",
      "group": "운영/웹",            // 사이드바 폴더
      "host": "10.0.0.11",
      "port": 22,
      "user": "deploy",              // 비우면 접속할 때 묻습니다. "$USER" 처럼 환경 변수 가능
      "auth": "publicKey",           // auto | password | publicKey | agent | keyboardInteractive
      "privateKeys": ["~/.ssh/id_ed25519"],
      "remotePath": "/var/www",      // 터미널 시작 위치이자 "원격 폴더 열기" 기본 경로
      "icon": "server",              // codicon 이름
      "color": "terminal.ansiGreen"
    }
  ],
  "dari.verifyHostKeys": true,
  "dari.importSshConfig": true
}
```

- **비밀번호를 `settings.json`에 쓰지 마세요.** `password` 항목이 있으면 OS 키체인으로 옮기라는 안내가 뜹니다.
- 보안을 위해 이 확장의 설정은 **사용자 설정에서만** 읽습니다. 프로젝트의 `.vscode/settings.json` 에 넣은 값은 무시됩니다.
- `auth`가 `auto`(기본)이면 Tabby와 같은 순서로 시도합니다: SSH 에이전트 → 개인 키 → 저장된 비밀번호 → 대화형 → 비밀번호 입력.
- `privateKeys`가 비어 있으면 `~/.ssh/id_ed25519`, `id_ecdsa`, `id_rsa` 를 찾아 사용합니다.
- 모든 호스트에 같은 값은 `dari.hostDefaults` 에 씁니다. 호스트에 직접 적은 값이 우선합니다. `dari.hosts` 의 호스트에 적용됩니다 (`~/.ssh/config` 호스트는 그 파일의 `Host *` 를 쓰세요):
  ```jsonc
  "dari.hostDefaults": { "user": "deploy", "privateKeys": ["~/.ssh/work_ed25519"], "onSessionEnd": "reconnect" }
  ```
- **인증 프로필**: 여러 호스트가 함께 쓰는 이름 붙은 로그인 정보 — 사용자, 인증 방식, 개인 키, 에이전트 포워딩, 저장된 비밀번호 (Xshell 의 사용자 인증 프로필과 같음). **SSH: 인증 프로필 관리…** (호스트 목록 **…** 메뉴에도 있음) 로 만들고, 호스트 편집기의 **인증 프로필** 에서 고릅니다. 프로필을 바꾸면 그 프로필을 쓰는 모든 호스트가 바뀝니다. 호스트에 직접 적은 값이 여전히 우선합니다 (순서: 기본값 ← `dari.hostDefaults` ← 프로필 ← 호스트). 프로필 비밀번호는 OS 키체인에 저장되고, 사용자를 프로필에서 가져오는 호스트가 씁니다. 호스트가 쓰고 있는 프로필을 지우면 그 호스트들을 보여 주고 먼저 묻습니다. **호스트에 복사하고 삭제** 를 고르면 호스트가 계속 연결됩니다. 없는 프로필을 가리키는 호스트는 연결하지 않고 이유를 알려 줍니다. **호스트를 SSH config로 내보내기…** 는 합쳐진 사용자와 키를 씁니다.
  ```jsonc
  "dari.authProfiles": [{ "id": "ops-3f2a", "name": "Ops", "user": "deploy", "auth": "publicKey", "privateKeys": ["~/.ssh/ops_ed25519"] }],
  "dari.hosts": [{ "id": "web-1-9c1d", "host": "10.0.0.11", "authProfile": "ops-3f2a" }]
  ```
- 원격 폴더·파일이 열린 상태에서 연결이 끊기면 **다시 연결** 버튼이 있는 알림이 뜹니다.
- Dari 는 서버에 접속 프로그램을 알립니다: SSH 버전 문자열이 `SSH-2.0-Dari_<버전>` 이고, 터미널·명령 채널에 `GMT_CLIENT=dari/<버전>` 을 보냅니다. GMTerminal 같은 배스천 서버는 이를 감사 로그에 보여 줍니다. 변수는 답을 기다리지 않고 보내므로, 받지 않는 서버 (`AcceptEnv` 에 없는 OpenSSH) 는 무시합니다. 둘 다 끄려면 `"dari.sendClientName": false`.
- 키보드 대화형 로그인의 안내문에 웹 링크가 있으면 (예: 배스천이 브라우저에서 로그인을 승인하라고 할 때) 입력창 오른쪽 위에 **브라우저에서 열기** 버튼이 생깁니다. 열기 전에 전체 주소와 호스트를 보여 줍니다. 입력창은 그대로이니 브라우저에서 승인한 뒤 Enter 를 누르세요. 로그인 질문에 답하는 시간은 연결 시간 제한 (`readyTimeout`) 에 들어가지 않습니다.

## 점프 호스트 / ProxyCommand

```jsonc
{ "name": "bastion", "host": "bastion.example.com", "user": "admin", "id": "…" },
{ "name": "db-server", "host": "10.0.0.20", "user": "deploy", "jumpHost": "bastion", "id": "…" }
```

- `jumpHost` 에는 다른 호스트의 **이름 또는 id**, 또는 `user@host:port` 를 씁니다. 여러 단계는 `"a,b"` (먼저 접속할 호스트부터).
- `~/.ssh/config` 의 `ProxyJump`, `ProxyCommand` 도 그대로 사용합니다.
- 같은 점프 호스트를 쓰는 서버 여러 대는 점프 호스트 연결 하나를 같이 씁니다.
- 프록시: `"proxy": { "type": "socks5", "host": "127.0.0.1", "port": 1080 }` 또는 `"type": "http"`. 호스트 이름은 프록시가 찾으므로 내부 이름도 됩니다.
- `proxyCommand` 는 이 PC에서 프로그램을 실행하므로 **처음 실행할 때 확인 창**이 뜹니다. 셸 연산자(`&&`, `|`)는 쓸 수 없습니다.

## 포트 포워딩

호스트 우클릭 → **포트 포워딩 추가** 에서 종류·포트·대상을 고르면 바로 시작되고, 호스트 아래에 상태(연결 수)가 표시됩니다. "호스트 설정에 저장"을 누르면 다음 접속 때 자동으로 시작합니다.

| 종류 | 의미 | 예 |
|---|---|---|
| Local (-L) | 내 PC 포트로 접속 → 서버에서 대상으로 | 내 PC `localhost:15432` → 서버 쪽 `db:5432` |
| Remote (-R) | 서버 포트로 접속 → 내 PC에서 대상으로 | 서버 `localhost:8080` → 내 PC `localhost:3000` |
| Dynamic (-D) | 내 PC에 SOCKS5 프록시 | 브라우저 프록시를 `127.0.0.1:1080` 으로 |

```jsonc
"forwards": [
  { "type": "Local", "port": 15432, "targetAddress": "db.internal", "targetPort": 5432, "description": "Postgres" },
  { "type": "Dynamic", "port": 1080 }
]
```

- 기본으로 `127.0.0.1` 에만 열어 이 PC에서만 접속할 수 있습니다. 다른 PC에 공개하려면 `"host": "0.0.0.0"` (경고 표시).
- 터미널 없이 포워딩만 쓰려면 호스트 우클릭 → **포워딩만 연결**.
- 내 PC의 포워딩 포트를 이미 다른 프로그램이 쓰고 있으면 다음 빈 포트를 이번에만 쓸지 묻습니다 (설정은 바뀌지 않음).

## 터미널

- **로그 따라가기**: 원격 파일 우클릭(탐색기나 편집기 탭) → **로그 따라가기 (tail -f)**, 또는 `SSH: 로그 따라가기` 로 호스트와 파일 고르기. 터미널 탭에 마지막 200줄과 새로 쓰이는 줄이 이어서 나옵니다 (`tail -F` 라 로그 교체도 따라감). 키: **/** 필터 — 텍스트 또는 `/정규식/`, 일치 부분 강조; **Enter** 시각 표시선; **c** 지우기; **Ctrl+C** 중지 (Enter 다시 따라가기, **q** 닫기). 탭을 닫으면 서버의 `tail` 도 끝납니다.
- **여러 호스트에서 명령 실행**: 그룹 우클릭(또는 호스트 여러 개 선택, 스니펫 우클릭) → **여러 호스트에서 명령 실행…**. 터미널 없이(`ssh 호스트 "명령"` 처럼) 최대 5개씩 동시에 실행하고, 호스트별 출력·종료 코드·시간을 한 문서로 보여 줍니다 (실패한 호스트가 위에). 진행 알림에서 취소할 수 있습니다.
- **여러 터미널에 동시 입력** (broadcast): SSH 터미널 탭 우클릭 → **여러 터미널에 동시 입력…** (또는 `SSH: 여러 터미널에 동시 입력…`) → 입력을 함께 받을 연결된 SSH 터미널을 고르고 (지금 터미널은 미리 선택) 목록을 확인하면 시작합니다. 그다음부터 그중 어느 터미널에 입력하거나 붙여 넣어도 (Ctrl+C 포함) 모두에 똑같이 입력됩니다. 켜져 있는 동안 상태 표시줄에 **⇉ 터미널 N개에 동시 입력 중 — 클릭하면 중지**, 탭 이름 앞에 **⇉**, 시작·중지할 때 각 터미널에 안내 줄이 나옵니다. 상태 표시줄 항목 클릭, 탭 메뉴나 명령 팔레트의 **동시 입력 중지**, 또는 명령을 한 번 더 실행하면 멈추고, 연결된 터미널이 하나만 남으면 (닫히거나 끊긴 터미널은 빠짐) 저절로 멈춥니다. 확장이 직접 입력하는 것은 퍼뜨리지 않습니다: sudo 비밀번호 제안·로그인 스크립트·서버 도구가 여는 명령은 그 터미널에만, 동시 입력 중인 터미널에서 스니펫을 실행하면 **…에서만** / **동시 입력 중인 터미널 N개 모두** 중에서 고릅니다. 터미널이 스스로 보내는 응답 (커서 위치, 포커스, 색 질의, 마우스 클릭) 도 복사하지 않습니다. **단축키 Ctrl+Alt+Shift+B** (macOS: Cmd+Alt+Shift+B): 연결된 **모든** SSH 터미널에서 바로 동시 입력을 켭니다 (고르기·확인 없음). 한 번 더 누르면 끕니다. 터미널에 포커스가 있어도 동작합니다 (확장이 `terminal.integrated.commandsToSkipShell` 에 명령을 넣음 — 이 설정을 직접 바꿔 두었다면 `dari.terminalBroadcastToggle` 을 추가하세요). 키는 바로 가기 키 설정에서 **SSH: 여러 터미널 동시 입력 켜기/끄기 (모든 SSH 터미널)** 로 바꿀 수 있습니다. 다른 단축키 예: `{ "command": "dari.terminalBroadcast", "args": { "terminals": "all" } }` (`terminals`: `"all"` 또는 탭 이름 목록, `action`: `"start"` / `"stop"`; `dari.runSnippet` 은 `"broadcast": false` 이면 그 터미널에만, `true` 는 그래도 물어봄). VS Code 가 단축키와 다른 확장을 구분해 주지 않아서 `dari.terminalBroadcast` 의 확인은 인자로 건너뛸 수 없습니다. 확인 없이 시작하려면 위 단축키를 쓰세요.
- **보고 있지 않은 터미널 알림**: SSH 터미널 탭 우클릭 → **새 출력 알림** (새 출력이 나오면 바로 알림) 또는 **출력이 멈추면 알림** (나오던 출력이 5초 동안 멈추면 알림 — 오래 걸리는 빌드·복사가 끝남. `"dari.terminal.notifyQuietSeconds"` 로 시간 변경). 둘 다 명령 팔레트에도 있고 (지금 SSH 터미널), 함께 켤 수 있으며, 켜져 있는 동안 탭 이름 앞에 **🔔** 가 붙습니다. 끄기는 같은 메뉴의 **새 출력 알림 끄기** / **출력 멈춤 알림 끄기**. 그 터미널이 지금 터미널이 아니거나 VS Code 창에 포커스가 없을 때 나온 출력만 셉니다. 알림은 한 번만 나오고 **보기** 버튼으로 그 터미널을 앞으로 가져오며, 터미널을 한 번 본 뒤에야 다시 알립니다. 이스케이프 시퀀스만 있는 출력 (제목 바꾸기, 커서 이동), 확장이 터미널에 쓰는 안내 줄, 다른 곳으로 옮긴 직후 1초 동안의 다시 그리기 (전체 화면 프로그램은 포커스를 잃으면 화면을 다시 그림) 는 세지 않습니다. 단축키 예: `{ "command": "dari.terminalNotifyActivity", "args": { "enabled": true } }` (`terminal`: 지금 터미널 대신 탭 이름, `enabled` 가 없으면 켜고 끄기를 번갈아, `dari.terminalNotifyQuiet` 도 같음).
- **키워드 강조**: SSH 터미널 출력의 단어에 색을 입힙니다. 기본은 `error`, `failed`, `fatal`, `denied`, `refused` 등이 굵은 빨강, `warning`, `deprecated` 가 노랑입니다 (단어 전체, 대소문자 무관). 색이 없는 글자만 바꿉니다: 프로그램이 이미 색을 입힌 글자 (`ls --color`, `grep --color`, 컴파일러 메시지) 는 그대로이고, 전체 화면 프로그램 (vim, less, top) 이 실행 중일 때는 아무것도 바꾸지 않습니다. 저장되는 세션 로그에는 이 색이 들어가지 않습니다. 터미널 탭 메뉴나 `SSH: 키워드 강조 켜기/끄기` 로 켜고 끄며, `SSH: 키워드 강조 규칙 편집` 은 `settings.json` 의 규칙을 엽니다:
  ```jsonc
  "dari.terminal.highlight.rules": [
    { "text": "error|failed", "regex": true, "color": "red", "bold": true },
    { "text": "배포 완료", "color": "#00c853", "underline": true },
    { "text": "10\.0\.\d+\.\d+", "regex": true, "wholeWord": false, "background": "brightBlue" }
  ]
  ```
  `color` / `background`: `black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white` 와 `bright…` (터미널 색 테마를 따름) 또는 `#rrggbb`. 그 밖에 `bold`, `italic`, `underline`, `caseSensitive`, `wholeWord` (기본 `true`. 한글도 단어 단위라 `오류` 는 `오류가` 에 맞지 않음 — 그럴 때는 `false`). 규칙은 위에서부터 보고 먼저 맞는 것이 이깁니다. 쓸 수 없는 규칙 (모르는 색, 잘못된 정규식) 은 경고와 함께 건너뜁니다. 출력 두 조각에 걸쳐 나뉜 단어는 색이 입혀지지 않습니다 (나머지를 기다리느라 출력을 붙잡아 두지 않음).
- **출력 트리거**: SSH 터미널 출력이 규칙과 맞으면 동작합니다 (Xshell 의 트리거와 같음). `notify` 는 알림을 띄우고, `send` 는 그 터미널에 글자를 입력합니다 (예: `[y/N]` 질문에 답하기). `SSH: 출력 트리거 규칙 편집` 은 `settings.json` 의 규칙을 엽니다:
  ```jsonc
  "dari.terminal.triggers": [
    { "pattern": "Do you want to continue? [Y/n]", "action": "send", "text": "y" },
    { "pattern": "Build (finished|failed)", "regex": true, "action": "notify", "hosts": ["build-*"] },
    { "pattern": "--More--", "action": "send", "text": " ", "enter": false }
  ]
  ```
  `pattern` 은 글자, `"regex": true` 면 정규식입니다 (`caseSensitive` 가 아니면 대소문자 무관). `send` 는 `text` 뒤에 Enter 를 누릅니다 (`"enter": false` 이거나 이미 줄바꿈으로 끝나면 누르지 않음). 글자로 쓴 `\r`, `\n`, `\t`, `\e` (Esc) 도 됩니다. `notify` 는 `text` (없으면 맞은 글자) 를 **보기** 버튼과 함께 알립니다. `hosts` 는 규칙을 호스트 이름·호스트 id·주소로 제한합니다 (`*`, `?` 사용 가능). 색은 무시하고, 아직 줄바꿈이 없는 프롬프트에도 맞으며, 같은 글자로는 한 번만 실행되고, 전체 화면 프로그램 (vim, less, top) 이 실행 중일 때는 보지 않습니다. 반복 방지 (`send` 의 echo 가 다시 맞는 경우): 규칙은 한 터미널에서 `cooldownSeconds` (기본 1초) 에 한 번까지만 실행되고, 트리거가 10초에 5번 넘게 입력하면 경고와 함께 그 터미널의 트리거를 끕니다. 실행된 트리거는 출력 패널에 기록합니다 (입력한 글자는 기록하지 않음). 터미널 하나는 탭 메뉴의 **이 터미널의 출력 트리거 켜기/끄기**, 전체는 `SSH: 출력 트리거 켜기/끄기 (모든 터미널)` (`"dari.terminal.triggers.enabled"`) 로 끄고, 규칙 하나는 `"enabled": false` 로 끕니다. **`text` 는 설정에 평문으로 저장되니 비밀번호를 넣지 마세요.** sudo 는 sudo 가 비밀번호를 물을 때 저장된 로그인 비밀번호를 제안하는 기능이 이미 있습니다 (아래, 클릭해야 입력).
- **ZModem 파일 전송 (`sz` / `rz`)**: SSH 터미널에서 `sz 파일…` 을 실행하면 이 PC 의 어디에 저장할지 묻습니다 (작업 영역 폴더나 다운로드 폴더에서 여는 저장 창. 여러 파일이면 폴더를 고르고, 이미 있는 파일은 **바꾸기 / 둘 다 유지 / 건너뛰기** — 묻지 않고 덮어쓰지 않음). `rz` 를 실행하면 파일 고르기 창이 열리고 고른 파일을 보냅니다. 서버에 이미 있는 파일은 `rz` 가 받지 않습니다 (건너뜀으로 표시). 진행 알림에 파일·크기·속도와 **취소** 버튼, 터미널의 **Ctrl+C** 로도 취소하며, 전송 중에 입력한 것은 셸로 가지 않습니다. 끝나면 터미널에 요약 한 줄. 서버가 보낸 이름은 정리합니다 (폴더·`..` 없음). 터미널 탭 메뉴의 **파일 보내기 (ZModem rz)** / **파일 받기 (ZModem sz)** 로도 시작합니다. 서버에 `lrzsz` 가 있어야 하며 아무것도 설치하지 않습니다 (없으면 셸이 `rz: not found` 라고 할 뿐). `"dari.terminal.zmodem": false` 로 감지를 끕니다. 인자를 받는 명령 (단축키·테스트): `dari.zmodemSend` `{ terminal?, files: [경로] }`, `dari.zmodemReceive` `{ terminal?, paths: [서버 파일], folder, onExists?: "ask" | "replace" | "rename" | "skip" }`, `dari.zmodemCancel` `{ terminal? }` — 결과 (파일, 크기, 상태) 를 돌려줌. `files`·`folder`·`onExists` 로 창을 건너뛰는 것은 확장 자체 테스트에서만.
- **출력 저장**: 상태 표시줄에 지금 SSH 터미널의 저장 상태가 보입니다 (**⏺ 로그 저장 중** / **○ 로그**, 누르면 시작·중지·로그 열기). 터미널 탭 메뉴 → **출력을 파일로 저장 시작** 은 색 코드를 뺀 출력을 `~/dari-ssh-logs/<호스트>_<시각>.log` 에 저장합니다. `"dari.terminal.saveLogs": true` 는 모든 SSH 터미널에, `dari.terminal.logDirectory` 는 폴더 변경.
- **서버의 포트**: 터미널에 서버의 로컬 웹 주소(예: 개발 서버의 `http://localhost:5173/`)가 나오면 그 포트를 이 PC로 포워딩하고 열지 알림으로 제안합니다. 끄려면 `"dari.terminal.detectPorts": "off"`.
- **스니펫**: 호스트 목록 아래 **스니펫** 목록에 자주 입력하는 명령을 모아 둡니다. **+** 를 누르면 입력 화면(이름, 명령, 사용할 호스트)이 열리고, 스니펫을 클릭하면 SSH 터미널에서 실행합니다 (열린 SSH 터미널이 없으면 터미널·호스트 선택). ✎ 로 편집, 끌어서 순서 바꾸기. 실행할 때마다 물어볼 값은 `{{이름}}` 또는 `{{이름:기본값}}` 으로 적으며, 입력 화면에 물어볼 값이 바로 표시됩니다. 터미널 탭 메뉴(**스니펫 실행…**)에도 있고, 설정 `dari.snippets` 에 저장됩니다.
- **텍스트 파일 보내기 / 천천히 붙여넣기**: **텍스트 파일을 터미널로 보내기…** 는 이 PC 의 파일을 SSH 터미널에 한 줄씩 입력하고, **천천히 붙여넣기** 는 클립보드나 편집기에서 선택한 텍스트를 같은 방식으로 보냅니다 (둘 다 있으면 어느 것인지 물음). 느린 장비, 콘솔 서버 뒤의 시리얼 콘솔, 한꺼번에 붙여넣으면 입력을 놓치는 REPL 용입니다. SSH 터미널 안에서 우클릭하거나, SSH 터미널이 활성일 때 명령 팔레트에서 실행합니다. 줄 끝은 모두 Enter (`\r`) 로 보내고 bracketed paste 로 감싸지 않습니다. 줄바꿈 없이 끝나는 마지막 줄은 입력만 하고 실행하지 않습니다. 설정: `dari.terminal.send.lineDelayMs` (한 줄 뒤 쉬는 시간, 기본 50 ms), `dari.terminal.send.charDelayMs` (글자 사이 쉬는 시간, 기본 0), `dari.terminal.send.waitForPrompt` (한 줄 보낸 뒤 출력에서 기다릴 정규식, 예: `[$#>] $`. 이스케이프 시퀀스는 무시) 와 `dari.terminal.send.promptTimeoutMs` (기본 5000 — 프롬프트가 안 나오면 멈춤), `dari.terminal.send.warnSizeKb` (256 KB 보다 크면 예상 시간과 함께 물음). 알림에 보낸 줄 수와 **취소** 버튼이 있고 (**텍스트 보내기 중지** 명령도 있음), 터미널을 닫거나 연결이 끊기면 멈춥니다. 입력 브로드캐스트 중이어도 그 터미널에만 보냅니다. NUL 바이트가 있는 파일은 보내지 않습니다 (바이너리 파일은 ZModem 이나 SFTP 로). 인자를 받는 명령 (단축키·테스트): `dari.terminalSendFile` `{ path, terminal? }`, `dari.terminalPasteSlowly` `{ text, terminal? }` — `{ status: "done" | "cancelled" | "closed" | "timeout", sent, total }` 를 돌려줌. 이렇게 넘긴 텍스트나 파일은 먼저 보여 주고, 확인해야 입력합니다.
- **끌어다 놓아 업로드**: 탐색기, 바탕 화면, 파일 관리자에서 파일이나 폴더를 SSH 터미널에 끌어다 놓으면 로컬 경로가 입력되는 대신 셸이 있는 폴더에 SFTP 로 올라갑니다. 폴더는 셸이 알려 주는 곳 (아래 **현재 경로 추적**), 또는 창 제목이 `user@host: ~/dir` 형식이면 (Debian·Ubuntu 기본 프롬프트) 그 폴더이고, 둘 다 모르면 폴더를 고릅니다. 같은 이름의 파일이 있으면 덮어쓸지 묻고, 파일이 많은 폴더는 tar 묶음 하나로 보낼지 묻습니다. 있는 로컬 파일의 경로를 붙여넣어도 끌어다 놓은 것으로 보고 셸이 알려 주는 폴더는 서버가 정하기 때문에, 올리기 전에 항상 묻습니다. 현재 폴더를 알면 그 항목이 맨 위에 선택돼 있어 Enter 만 누르면 올라갑니다. VS Code 는 터미널에 여러 개를 놓으면 첫 번째만 넘겨주므로, **파일과 폴더 여러 개를 한 번에 올리려면 SSH 호스트 목록의 호스트 위에 놓으세요**: 그 호스트의 열린 터미널의 현재 폴더 (Enter), 또는 고른 폴더에 모두 올라갑니다. `"dari.terminal.dropUpload"`: `ask` (기본: 현재 폴더에 올리기, 다른 폴더에 올리기, 경로 입력 중에서 고름) / `upload` (항목과 폴더를 보여 주는 확인 한 번, Enter 로 올림) / `off` (VS Code 처럼 경로 입력).
- **명령 추천**: SSH 터미널은 실행한 명령을 호스트별로 이 컴퓨터에 기억합니다.
  - **입력하는 동안 흐린 글자** (기본 켜짐. 끄려면 터미널 메뉴의 **흐린 글자 추천 켜기/끄기**, 또는 `"dari.terminal.suggest.inline": false`): 그 호스트에서 마지막으로 실행한, 입력한 글자로 시작하는 명령이 커서 뒤에 흐리게 보입니다. **Tab** 이나 **→** 로 나머지를 입력합니다 (`dari.terminal.suggest.acceptKey`: `both` / `tab` / `right`). 다른 키는 평소대로입니다. 흐린 글자가 보일 때 셸 자동 완성은 **Shift+Tab**, 흐린 글자가 없으면 Tab 은 늘 셸의 것입니다. Enter 는 대신 누르지 않습니다.
  - **Ctrl+Space** (또는 **명령 추천 보기**) 로 입력 중인 것에 맞는 목록: 이 호스트에서 실행한 명령, 스니펫, 한 줄 설명이 있는 자주 쓰는 명령, 서버의 명령 (`compgen -c`, 호스트마다 한 번), 하위 명령 (`git`, `docker`, `systemctl`, `apt` …), 셸이 있는 폴더의 파일·폴더 이름 (끌어다 놓아 업로드와 같은 방법으로 폴더를 앎). 고르면 입력한 것을 완성합니다. `"dari.terminal.suggest.ctrlSpace": false` 면 Ctrl+Space 는 셸로 갑니다.
  - 셸이 화면에 다시 찍어 준 줄만 기억하므로 프롬프트에서 입력한 비밀번호는 저장되지 않습니다. 공백으로 시작하는 줄, 비밀번호·토큰이 든 것 같은 줄 (`--password=…`, `TOKEN=…`, `user:pass@` …) 도 저장하지 않습니다. 기억을 끄려면 `"dari.terminal.suggest.history": false`, 지우려면 **명령 기록 지우기…**, `dari.terminal.suggest.historySize` (호스트마다 500).
  - 줄은 입력한 키로 따라갑니다. 셸이 직접 처리하는 키 (화살표, Tab, 기록 검색) 뒤에는 다음 Enter 까지 추천하지 않고, 목록에서 고른 것은 커서 위치에 입력합니다. 전체 화면 프로그램 (vim, less, top) 에서는 흐린 글자가 없습니다. 오른쪽 프롬프트 (zsh `RPROMPT`) 는 흐린 글자가 보이는 동안 사라질 수 있습니다. 서버에 설치하는 것은 없습니다.
- 터미널 탭 우클릭: **다시 연결**, **현재 원격 경로를 탐색기에 열기**, **현재 원격 경로 복사**, 빠른 연결 터미널은 **호스트로 저장**
- 터미널 패널의 `+` 옆 메뉴에서 **SSH** 를 고르면 호스트를 골라 바로 엽니다.
- 로그인 스크립트: 출력에 특정 문자열이 나오면 자동 입력 (`sudo su -` 후 비밀번호 등)
  ```jsonc
  "loginScripts": [ { "expect": "$ ", "send": "sudo -i" }, { "expect": "password for", "send": "…" } ]
  ```
- 연결이 끝났을 때 (`onSessionEnd`): `auto`(기본) / `keep` / `close` / `reconnect` (끊기면 1·2·5·10·20초 간격으로 자동 재연결)
- 에이전트 포워딩 (`agentForward: true`, `~/.ssh/config` 의 `ForwardAgent yes`): 서버에서 내 키를 씁니다. 믿을 수 있는 서버에서만 켜세요.
- 원격에서 Backspace 가 `^H` / `^?` 로 찍히면 호스트 편집 → **Backspace 키** 를 바꿉니다.
- **현재 경로 추적**: 원격 셸이 OSC 7 로 현재 경로를 알려 주면 "현재 원격 경로" 기능이 따라갑니다. bash 예:
  ```bash
  PROMPT_COMMAND='printf "\033]7;file://%s%s\007" "$HOSTNAME" "$PWD"'
  ```
  zsh (`~/.zshrc`): `precmd() { printf '\e]7;file://%s%s\a' "$HOST" "$PWD" }` · fish (`~/.config/fish/config.fish`): `function __osc7 --on-variable PWD; printf '\e]7;file://%s%s\a' (hostname) "$PWD"; end`
- **마지막 폴더 기억** (`rememberCwd: true`, 호스트 편집에도 있음): 새 터미널을 그 호스트의 마지막 터미널이 있던 폴더에서 시작합니다. 현재 경로 추적이 필요합니다.
- **sudo 비밀번호**: `sudo` 가 로그인한 사용자의 비밀번호를 묻고 그 호스트의 비밀번호가 저장되어 있으면 알림으로 입력을 제안합니다. **비밀번호 입력** 을 눌러야만, 그 사이 터미널에 아무 일이 없었을 때만 입력합니다. sudo 가 거부하면 그 터미널에서는 다시 묻지 않습니다. 끄려면 `"dari.terminal.sudoPassword": "never"`.
- **창을 다시 로드한 뒤**: SSH 터미널은 다시 로드하면 닫히므로, 열려 있던 터미널을 다시 열지 묻습니다 (알고 있으면 같은 폴더에서). `"dari.terminal.restore"`: `ask`(기본) / `always` / `never`.

## Tabby에서 가져오기

호스트 목록 → **…** → **Tabby에서 가져오기…** 는 Tabby 의 `config.yaml` (자동으로 찾거나 파일 선택)을 읽어 SSH 프로필을 추가합니다: 그룹, 점프 호스트, 프록시, 포트 포워딩, 로그인 스크립트, 키, 알고리즘, 세션 옵션. 이미 목록에 있는 프로필은 건너뜁니다. 비밀번호는 Tabby 에 남아 있으므로 처음 접속할 때 한 번 입력합니다. Tabby 설정이 암호화(vault)되어 있으면 Tabby 에서 먼저 끄세요.

## Ansible 인벤토리 / CSV에서 가져오기

**Ansible 인벤토리 / CSV에서 호스트 가져오기…** (명령 팔레트, 호스트 목록 → **…**, 또는 그룹·"내 호스트" 우클릭) 는 호스트 여러 개를 한 번에 추가합니다. 파일을 고르거나, 클립보드에서 붙여넣거나, 지금 편집기 (선택한 부분, 없으면 문서 전체) 를 씁니다. 형식은 파일 이름이나 내용으로 알아냅니다.

- **Ansible INI** — `[web]` 그룹, `[prod:children]`, `[prod:vars]`, `[all:vars]`, 호스트 범위 (`web[01:03].example.com`, `db-[a:c]`, `[1:9:2]`), `host:port`, 줄 안의 변수.
- **Ansible YAML** — `all:` / `children:` / `hosts:` / `vars:` (안전한 스키마로 읽음, `!vault` 값은 알아보기만 하고 풀지 않음).
- **CSV** — 머리글 줄과 `name`, `host`, `port`, `user`, `group`, `identityFile`, `jumpHost`, `proxyCommand` 같은 열 (`hostname`, `username`, `key`, `proxyJump` 같은 흔한 이름도 됨). 구분자 `,` `;` 탭, 따옴표 칸, BOM.

미리 보기에 들어갈 그룹별로 호스트가 나옵니다 (`user@host:port`, 점프 호스트, 키, "이미 호스트 목록에 있음", 뺀 값 개수). 원하지 않는 것은 선택을 끄고, 가져올 그룹을 고르면 인벤토리 그룹은 그 아래 하위 그룹이 됩니다 (`[prod:children] web` → `<그룹>/prod/web`). 그룹에서 시작하면 바로 그 그룹 아래로 갑니다.

옮기는 변수: `ansible_host`, `ansible_port`, `ansible_user`, `ansible_ssh_private_key_file`, 그리고 `ansible_ssh_common_args` / `ansible_ssh_extra_args` 중 Dari 에 있는 옵션 (`-o ProxyJump=…` / `-J`, `-o ProxyCommand=…`, `-i`, `-p`, `-l`, `-A`). 우선순위는 Ansible 과 같습니다: `all:vars` < 상위 그룹 < 하위 그룹 < 호스트. `ansible_connection` 이 SSH 가 아닌 호스트 (예: `local`) 는 뺍니다. **비밀 값은 절대 저장하지 않습니다** — `ansible_password`, `ansible_become_pass`, vault 값, 비밀번호 열은 건너뛰고, 비밀번호는 처음 접속할 때 묻습니다. 읽기 전용 요약에 건너뛴 것 (이름만, 값은 쓰지 않음), 계산하지 않은 Jinja 템플릿, 그 밖의 ssh 옵션, 잘못된 줄 (줄 번호와 함께) 이 나옵니다.

주소·포트·사용자가 같은 호스트가 이미 목록에 있으면 건너뛰거나, 한 번 물은 뒤 갱신합니다 (키·점프 호스트·프록시 명령; 이름과 그룹은 그대로). `ansible-vault` 로 암호화한 인벤토리는 먼저 복호화하세요. `{ file | text, format, hosts, group, duplicates: "skip" | "update", show }` 로 창 없이 실행하면 추가·갱신·건너뛴 호스트를 돌려줍니다.

## SSH config로 내보내기

**호스트를 SSH config로 내보내기…** (명령 팔레트, 호스트 목록 → **…**, 또는 호스트·그룹·"내 호스트" 우클릭) 는 내 호스트를 OpenSSH `Host` 블록으로 써서, 일반 `ssh web-1`, `scp`, VS Code Remote-SSH 에서도 쓸 수 있게 합니다. 호스트를 고르고 (호스트·그룹에서 시작하면 그 호스트들로 바로), 보낼 곳을 고릅니다.

- **~/.ssh/config 갱신** (`dari.sshConfigPath` 를 바꿨다면 그 파일) / **다른 파일…** — `# >>> Dari SSH >>>` 와 `# <<< Dari SSH <<<` 사이에 씁니다. 다시 내보내면 이 블록만 바뀌고 파일의 나머지·줄 끝 형식·BOM 은 그대로, 이전 파일은 `<파일>.dari-backup` 으로 남습니다. 새 블록은 첫 `Host` / `Match` 구역 위에 넣어서 뒤쪽의 `Host *` 가 값을 덮어쓰지 않습니다. 이 블록의 호스트는 Dari 목록에 두 번 나오지 않습니다.
- **클립보드에 복사** / **새 문서로 열기**.

별칭은 호스트 이름을 소문자로 바꾸고 영문자·숫자·`.`·`_`·`-` 이외는 `-` 로 바꾼 것 (`Web Server 1` → `web-server-1`), 겹치면 번호를 붙입니다. 쓰는 항목: `HostName`, `Port`, `User`, `IdentityFile` ("개인 키" 인증이면 `IdentitiesOnly` 도), 인증 방식을 정했으면 `PreferredAuthentications`, `ProxyJump` (점프 호스트는 내보낸 별칭으로, 고르지 않은 점프 호스트도 함께 내보냄), `ProxyCommand`, `ForwardAgent`, `ForwardX11`, `LocalForward` / `RemoteForward` / `DynamicForward`, `ServerAliveInterval` / `ServerAliveCountMax`, `ConnectTimeout`, `KexAlgorithms` / `Ciphers` / `HostKeyAlgorithms` / `MACs`, `Compression`. OpenSSH 로 나타낼 수 없는 것은 `# Dari: …` 주석으로 남깁니다: SOCKS/HTTP 프록시 (내 PC 에 OpenBSD netcat 이 있을 때 쓸 수 있는 `ProxyCommand nc -X …` 줄을 주석으로), 시작 폴더 (scp·Remote-SSH 가 안 되므로 `RemoteCommand` 를 주석으로), 로그인 스크립트, 터미널 옵션. 비밀번호는 절대 쓰지 않습니다. `~/.ssh/config` 에서 온 호스트는 이미 그 파일에 있으므로 선택되어 있지 않습니다.

## FTP / FTPS 호스트

FTP 만 열려 있는 서버 (웹 호스팅, NAS, 장비) 는 `"protocol": "ftps"` 로 호스트를 추가하거나 호스트 편집기에서 **프로토콜** 을 고릅니다. 이런 호스트는 **파일만** 됩니다: **원격 폴더 열기**, **원격 파일 열기**, 편집과 저장, 탐색기의 업로드·다운로드, 원격 폴더에 파일 끌어다 놓기. 터미널, 포트 포워딩, 서버 도구, 묶음 (tar) 전송은 SSH 가 필요해서 메뉴에 없습니다 (다른 길로 시작하면 이유를 알려 줌). 서버에 설치하는 것은 없고 FTP 서버만 있으면 됩니다.

```jsonc
"dari.hosts": [
  { "id": "web-ftp", "name": "웹 호스팅", "host": "ftp.example.com", "protocol": "ftps", "user": "web", "remotePath": "/public_html" }
]
```

- `protocol`: `ftps` — 명시적 TLS (AUTH TLS, 포트 21, 권장), `ftps-implicit` — 처음부터 TLS (포트 990), `ftp` — 암호화 없음 (포트 21). 암호화 없는 FTP 는 비밀번호와 파일이 네트워크에서 보일 수 있어서 창마다 한 번 묻고 연결합니다.
- 비밀번호: 처음 쓸 때 묻고 SSH 비밀번호처럼 OS 키체인에 저장합니다 (**비밀번호 저장** / **비밀번호 삭제** 도 됨). 인증 프로필도 쓸 수 있습니다.
- 인증서: 시스템이 신뢰하는 인증서는 묻지 않습니다. 아니면 (자체 서명, 이름 불일치, 만료) SHA-256 지문을 보여 주고 한 번 정하게 합니다 — 비밀번호를 보내기 전에. 미리 고정하려면 `"dari.ftp.trustedCertificates": { "ftp.example.com:21": "AA:BB:…" }` (사용자 설정).
- 신뢰한 인증서와 다른 인증서는 SSH 호스트 키가 바뀐 경우처럼 **연결을 거부**합니다. 비밀번호를 보내지 않고, 대화상자에 신뢰 버튼이 없습니다. 바뀐 이유를 알면 (예: 인증서 갱신) **신뢰한 FTPS 인증서 교체…** 를 실행합니다 (호스트 목록에서 FTPS 호스트 우클릭, 명령 팔레트, 또는 그 대화상자의 버튼). 로그인하지 않고 인증서를 다시 받아 와서 신뢰한 지문과 새 SHA-256 지문을 보여 주고, 확인해야 새 인증서를 신뢰합니다. `dari.ftp.trustedCertificates` 에 고정한 지문은 여기서 바꾸지 않으니 설정을 고치세요. `executeCommand('dari.replaceFtpCertificate', { profileId, action: 'check' })` 는 서버가 보여 주는 인증서만 알려 줍니다.
- 패시브 모드만 (NAT·대부분의 방화벽 뒤에서 됨). 파일은 제자리에 저장해 서버의 권한을 유지합니다. 서버에서 바뀐 것은 SFTP 와 같은 주기 확인으로 반영합니다. 서버가 쉬는 연결을 끊으면 다음 파일 작업 때 다시 연결합니다.

## GMTerminal (SSH 배스천)

서버가 GMTerminal 배스천 뒤에 있으면 **GMTerminal 자산** 뷰가 그곳에서 열 수 있는 것을 보여 주고, 셀렉터나 비밀번호를 입력하지 않고 엽니다. 서버나 배스천에 설치하는 것은 없습니다. GMTerminal 의 self API 와 SSH 리스너만 씁니다.

1. **GMTerminal 서버 추가…** (뷰의 **+**): 서버 주소 (`https://gmt.example.com`) 와 웹 콘솔 (내 계정 → API 토큰) 에서 만든 개인 API 토큰. 자산 목록에는 `self.read` 범위가 필요하고, 비밀번호 없이 로그인하려면 `self.connect` 도 넣습니다. 서버에 확인한 뒤 OS 키체인에 보관합니다 (설정에는 저장하지 않음).
2. 뷰는 서버마다 지금 규칙이 허용하는 자산을 **그룹 → 자산 → 계정** 으로 보여 줍니다. 여러 그룹에 든 자산은 그룹마다 보입니다. **새로 고침** 으로 다시 불러옵니다.
3. 계정을 누르면 배스천을 거쳐 SSH 터미널이 열립니다. 메뉴에는 **원격 폴더 열기…** (`sftp://`, 규칙이 업로드나 다운로드를 허용할 때), **포트 포워딩 추가…** (포워딩을 허용할 때), **SSH 사용자 이름 복사** (`alice#ops#<자산 ID>`, OpenSSH 용) 도 있습니다.

로그인 방식:

- 호스트는 `GET /api/v1/self/connect` (배스천 호스트·포트) 와 셀렉터 `user#account#assetId` 로 그때그때 만들고, 호스트 목록에는 넣지 않습니다. 여기서 연 원격 폴더는 창을 다시 열어도 다시 열립니다.
- `self.connect` 가 있으면 로그인할 때마다 (재접속 포함) 서버에 **일회용 연결 토큰** (1회, 1분) 을 받아 비밀번호로 씁니다. 저장하거나 로그에 남기지 않습니다. 범위가 없거나 토큰을 받지 못하면 GMTerminal 의 질문 (비밀번호, OTP, 승인) 이 나옵니다.
- 배스천의 호스트 키는 서버가 (TLS 연결로) 알려 준 키와 비교하므로 "이 키를 신뢰할까요?" 질문이 없고, 목록에 없는 키는 거부합니다.
- 오류는 서버 아래 줄로 보입니다: 만료·폐기된 토큰 (눌러서 새 토큰 설정), 연결할 수 없는 서버, 신뢰할 수 없는 TLS 인증서 (CA 를 운영체제에 설치하거나 `NODE_EXTRA_CA_CERTS` 설정). 이 컴퓨터가 아닌 곳의 `http://` 는 경고 후에만 받습니다.
- **서버 제거…** 는 키체인에서 토큰을 지우고, **제거하고 토큰 폐기** 는 서버에서도 토큰을 폐기합니다.

### 웹 콘솔에서 여는 링크

GMTerminal 은 링크로 자산을 VS Code 에서 열 수 있습니다:

```
vscode://kopensource.dari-ssh/connect?server=https%3A%2F%2Fgmt.example.com&asset=web01&account=ops
```

`asset` 과 `account` 는 이름이나 ID. `account` 가 없으면 하나뿐인 계정 (또는 고르기). 이런 링크는 어떤 웹 페이지든 열 수 있으므로:

- 링크에는 비밀 값이 들어가지 않습니다. 토큰·비밀번호 매개변수가 있는 링크는 거부합니다. 연결 토큰은 키체인의 API 토큰으로 Dari SSH 가 직접 받습니다.
- 등록하지 않은 서버는 주소를 보여 주고, 사용자가 원할 때만 (API 토큰을 입력해) 등록합니다
- 매번 계정과 자산을 확인한 뒤에야 접속합니다

## AI 에이전트 (Claude Code, Codex, Copilot)

Dari SSH 는 VS Code 안의 **로컬 MCP 서버** 로 AI 에이전트가 서버를 다루게 할 수 있습니다. 에이전트는 비밀번호나 키를 받지 않습니다: 호스트 이름만 말하면 Dari SSH 가 키체인에 저장된 것으로, 점프 호스트와 호스트 키 확인을 평소처럼 거쳐 접속합니다.

1. **SSH: 에이전트가 쓸 호스트 선택…** — 에이전트에 보일 호스트와 모드를 고릅니다: **읽기 전용**, **묻기** (명령·파일 변경마다 물음), **허용** (묻지 않고 실행하지만 `rm -rf`, `shutdown`, `mkfs`, `DROP DATABASE` 같은 위험한 명령은 여전히 물음). 고르지 않은 호스트는 에이전트에 보이지 않습니다. 설정: `dari.agent.hosts`.
2. **SSH: 에이전트 연결…** — `127.0.0.1` 에서 서버를 켜고, 다음 설정을 복사합니다:
   - Claude Code: `claude mcp remove dari --scope user; claude mcp add --scope user --transport http dari <url> --header "Authorization: Bearer <토큰>"` — user 범위라 어느 폴더에서든 보이고, 토큰이 연결할 때마다 바뀌므로 예전 등록을 지우고 다시 등록
   - Codex: `~/.codex/config.toml` 에 넣을 `[mcp_servers.dari]` (`url`, `http_headers`)
   - Copilot (에이전트 모드) 은 확장 MCP 서버를 지원하는 VS Code 버전에서 스스로 찾습니다.
3. 에이전트에게 부탁합니다. 예: "web-1 의 디스크와 실패한 서비스 확인해 줘". 승인 창에는 클라이언트, 호스트, 정확한 명령 (파일 쓰기면 바뀌는 내용) 이 보이고 **한 번 허용 / 이 세션 동안 허용 / 거부** 를 고릅니다 (위험한 명령에는 "이 세션 동안" 이 없음). **SSH: 에이전트 연결 끊기** 로 서버를 끄고, **SSH: 에이전트 승인 잊기** 로 "이 세션 동안" 답을 지웁니다.

에이전트가 하는 일은 실시간으로 보입니다: 그 호스트의 SSH 터미널에 흐린 한 줄 알림 (화면에만 보이고 셸에는 가지 않음), 명령·출력·결과 전체는 그 호스트의 활동 터미널에 (**에이전트 활동: web-1**) — 알림의 "에이전트 활동에서 보기" 를 누르거나 **SSH: 에이전트 활동 보기**. `dari.agent.showActivity`: `terminal` (기본), `single` (모든 호스트를 하나의 활동 터미널에), `activity` (활동 터미널만), `off`. 저장하지 않습니다.

상태 표시줄에 **에이전트: 켜짐 / 꺼짐** 이 보이고, 누르면 서버를 켜고 끄거나 설정 복사, 호스트 선택, 감사 로그를 열 수 있습니다 (`dari.statusBar.agent` 로 숨김). 서버는 VS Code 창 하나에서 켜집니다: 다른 창은 그 포트의 서버를 찾으면 (같은 토큰으로만 답할 수 있는 질문으로 확인, 토큰은 보내지 않음) 상태 표시줄에 **에이전트: 다른 창** 을 보여 주고 서버를 하나 더 켜지 않습니다. 접근 토큰은 OS 키체인에 두고 포트도 다시 쓰므로, 한 번 등록한 에이전트는 서버나 VS Code 를 다시 켜도 그대로 접속합니다. **SSH: 새 에이전트 접근 토큰…** 은 토큰을 바꿉니다 (그 뒤 에이전트에 설정을 다시 등록). `dari.agent.autoStart` 를 켜면 VS Code 와 함께 서버가 켜집니다.

도구: `list_hosts`, `server_status`, `list_dir`, `read_file`, `tail_log` (읽기: 묻지 않음. 다만 키나 비밀번호가 들어 있을 수 있는 파일 — SSH·클라우드 키, `.env`, 개인 키, `/etc/shadow` 등 — 은 읽기 전용 호스트에서도 매번 물음) 와 `run_command`, `write_file` (승인 필요). 서버에 설치하는 것은 없습니다.

- 서버는 `127.0.0.1` 에서만 듣고, 토큰 (OS 키체인에 보관, 로그에 남지 않음) 이 있어야 하며, 브라우저 요청 (`Origin`) 과 다른 `Host` 헤더를 거부합니다. `dari.agent.port` 로 포트를 고정할 수 있습니다 (기본: 빈 포트를 골라 다음에도 다시 씀).
- 모든 요청을 기록합니다 — 클라이언트, 도구, 호스트, 결과 — "Dari SSH" 출력 창과 확장 저장소의 `agent-audit.log` 에. 출력 내용이나 비밀은 남기지 않습니다.
- 서버 출력은 에이전트에 데이터로만 갑니다. 에이전트가 속아서 낸 명령도 사용자의 승인을 통과해야 합니다.
- **허용** 은 그 호스트에서 에이전트를 믿는다는 뜻입니다: 위험한 명령 검사는 명령 글자만 읽으므로 모든 우회 (인코딩한 명령, 먼저 만들어 둔 스크립트) 를 알아채지는 못합니다. 중요한 서버는 **묻기** 를 쓰세요.
- 기억한 포트를 다른 프로그램이 쓰고 있거나 Windows 가 예약했으면 (Hyper-V·WSL·Docker 가 부팅할 때 포트 범위를 예약함) 빈 포트와 새 토큰으로 엽니다 (예전 포트로 등록된 에이전트가 그 프로그램에 토큰을 보낼 수 있으므로). 복사한 등록 명령에는 토큰이 들어 있어 셸 기록에도 남습니다. 토큰이 노출됐다고 생각되면 **새 에이전트 접근 토큰…** 으로 바꾸세요.
- `sudo` 비밀번호는 넣지 않습니다: 비밀번호가 필요한 명령은 안내와 함께 실패합니다.
- VS Code 가 켜져 있어야 합니다: 서버가 확장 안에 있습니다.

## 오래된 장비 (알고리즘)

일부 공유기·임베디드 장비는 오래된 알고리즘만 지원합니다. 호스트마다 추가합니다 (호스트 편집 → 연결, 또는 설정). OpenSSH 문법: `+` 기본값에 추가, `-` 빼기, `^` 맨 앞에:

```jsonc
"algorithms": { "kex": "+diffie-hellman-group1-sha1", "serverHostKey": "+ssh-rsa", "cipher": "+aes128-cbc" }
```

`~/.ssh/config` 의 `KexAlgorithms`, `HostKeyAlgorithms`, `Ciphers`, `MACs`, `Compression` 도 읽습니다. PuTTY 키(`.ppk`, 버전 2)도 OpenSSH 키처럼 쓸 수 있습니다.

## X11 포워딩

SSH 터미널에서 실행한 GUI 프로그램(`xeyes`, `gedit`, `wireshark` 등)의 창이 이 PC에 뜹니다.

1. 이 PC에서 X 서버를 실행합니다: Windows 는 **VcXsrv** 또는 **Xming** ("Disable access control" 을 켜고 시작), macOS 는 **XQuartz**, Linux 데스크톱은 이미 있습니다.
2. 호스트의 **X11 포워딩** 을 켭니다 (호스트 편집 → 연결, 또는 `"x11": true`. `~/.ssh/config` 의 `ForwardX11 yes` 도 됩니다).
3. 서버에는 sshd_config 의 `X11Forwarding yes` 와 `xauth` 프로그램이 필요합니다 (OpenSSH 서버의 일반 설정이며 이 확장용으로 설치하는 것은 없음). 서버가 거부하면 이유를 보여 주고 X11 없이 터미널을 엽니다.

- X 서버 위치는 `dari.x11Display`, 없으면 `$DISPLAY`, Windows 에서는 `localhost:0.0` 입니다.
- OpenSSH 와 같이 서버에는 임의의 쿠키만 보내고, 프로그램이 접속할 때 `xauth` 의 진짜 쿠키로 바꿉니다. 그 쿠키를 내지 않는 프로그램은 거부합니다.
- 원격 프로그램이 그 창에 입력하는 내용을 볼 수 있습니다. 믿을 수 있는 서버에서만 켜세요.

## root 권한이 필요한 파일 (sudo)

로그인한 계정이 쓸 수 없는 파일 (예: `/etc/nginx/nginx.conf`) 은 읽기 전용으로 열립니다. 고치려면 **이 호스트의 파일에 sudo 사용…** 을 켜세요. 읽기 전용 원격 편집기 위쪽의 🔓 버튼, 탐색기에서 원격 파일·폴더 우클릭, 호스트의 **서버 도구** 메뉴, 명령 팔레트에서 켤 수 있습니다. 쓸 수 없는 파일을 저장하면 **sudo 로 저장** 도 제안합니다.

- 로그인한 계정으로 안 되는 작업만 sudo 로 합니다. 읽고 쓸 수 있는 파일은 지금처럼 내 계정의 SFTP 로 다룹니다. root 만 읽을 수 있는 폴더 (예: `/root`) 도 목록을 보고 열 수 있습니다.
- 서버에 이미 있는 `sudo` 로, SFTP 가 없는 서버에서 쓰는 셸 명령 (`sh`, `stat -c`, `cat`, `mv`) 을 실행합니다. 설치하는 것은 없습니다. 비밀번호 없이 쓸 수 있는 sudo 는 그대로 씁니다. sudo 가 비밀번호를 원하면 로그인한 계정의 저장된 SSH 비밀번호를 먼저 써 보고, 안 되면 물어봅니다. 비밀번호는 메모리에만 두고 (저장하지 않음) sudo 의 표준 입력으로만 보냅니다 (명령줄에는 절대 넣지 않음).
- 저장은 새 내용을 다 받은 뒤 (그동안 `/tmp` 에 새로 만든 root 전용 임시 파일에 둠) 기존 파일에 그대로 덮어써서, 소유자·그룹·권한·ACL·SELinux 레이블이 그대로 남습니다 (`sudoedit` 와 같음). 새 파일은 root 소유, 권한 644 로 만듭니다.
- 심볼릭 링크인 파일은 sudo 로 저장하지 않습니다. root 가 링크가 가리키는 파일에 쓰게 되고, 그 폴더를 바꿀 수 있는 사람은 링크를 `/etc/sudoers` 로 돌려 놓을 수도 있기 때문입니다. 오류에 링크 대상이 나오니 대상 경로를 열어 저장하세요 (`sudoedit` 도 링크를 거부함).
- 켜져 있는 동안 상태 표시줄에 **sudo: <호스트>** 가 보입니다. 누르거나 **파일에 sudo 사용 중지** 를 실행하면 끄고, 파일은 다시 읽기 전용으로 열립니다. 호스트 연결을 끊거나 창을 닫아도 끝납니다.
- 비밀번호가 필요한 sudo 는 root 가 필요한 파일 작업마다 비밀번호를 다시 확인해서 (`sudo -k`) 서버의 인증 로그에 하나씩 남습니다. root 만 읽을 수 있는 폴더 안의 변경은 자동 변경 감지로는 보이지 않고, 새로 고치면 보입니다. sudoers 에 `requiretty` 가 있는 서버는 쓸 수 없습니다 (그 서버의 sudo 는 터미널에서만 실행됨). 그때는 터미널에서 `sudoedit` 를 쓰세요.
- 다른 확장·작업: `executeCommand('dari.useSudo', { host: 'web' })` 는 그 호스트에서 켜고 (저장된 비밀번호가 맞지 않으면 sudo 비밀번호를 물음) `{ ok, mode, problem }` 를 돌려줍니다. `dari.stopSudo` 에 `{ host }` 를 주면 끕니다.

## 로컬 폴더 ↔ 서버 폴더

로컬에서 작업하고 서버 폴더를 최신으로 유지합니다:

1. 탐색기 → 로컬 폴더 우클릭 → **서버 폴더와 연결…** → 호스트와 서버 폴더 선택.
2. **저장할 때 업로드** (추천): 저장한 파일을 바로 올리고, 상태 표시줄에 잠깐 **업로드함** 이 보입니다 (오류는 남아 있음).
3. 파일·폴더 우클릭: **서버로 업로드**, **서버에서 다운로드** (덮어쓰기 전에 확인), **서버 버전과 비교** (비교 화면).

`.git`, `node_modules`, `.vscode`, `.DS_Store` 는 건너뜁니다 (연결마다 `ignore`). 연결은 사용자 설정(`dari.sync`)에 저장되므로, 연 저장소가 파일을 올릴 곳을 정할 수 없습니다. 호스트 목록 메뉴의 **연결된 폴더…** 에서 관리합니다.

연결된 폴더는 탐색기에서 눈에 띕니다: 파란 이름, 배지 **⇅** (저장할 때 업로드) 또는 **↑** (직접 업로드), 툴팁에 호스트와 서버 폴더. 색은 `workbench.colorCustomizations` → `"dari.linkedFolderForeground"` 로 바꿀 수 있습니다.

## 폴더를 압축해서 주고받기 (tar)

작은 파일이 많은 폴더 (`node_modules`, 로그, 소스 트리) 는 파일마다 요청하는 SFTP 로는 느립니다. 이 명령은 폴더 전체를 tar 한 흐름으로 SSH 연결에 실어 보냅니다. 서버에 원래 있는 `tar` (GNU, BusyBox, bsdtar — 설치하는 것 없음) 를 쓰고, 서버에 gzip 이 있으면 압축합니다:

- **압축해서 내려받기…**: 탐색기 → 원격 폴더 우클릭. **내 PC 폴더에 풀기…** (다운로드와 같은 결과) 또는 **.tar.gz 파일로 저장…**.
- **서버로 압축해서 올리기…**: 탐색기 → 로컬 폴더 우클릭 → 호스트와 넣을 서버 폴더 선택. 원격 폴더의 **폴더 업로드…** 도 고른 폴더에 파일·폴더가 200개 이상이면 이 방법을 제안합니다.
- `.git`, `node_modules`, `.vscode`, `.DS_Store` 는 골라서 뺄 수 있습니다. 심볼릭 링크는 링크로, 권한과 수정 시각은 그대로 (Windows 에서 올리면 파일 644, 폴더 755). 이미 있는 폴더에는 확인한 뒤에만 합칩니다.
- 알림에 지금까지 받은/보낸 크기와 항목 수, **취소** 하면 채널을 닫습니다 (이미 쓴 파일은 남음).
- 내 PC 에 풀 때 안전하지 않은 압축 (절대 경로, `..`, 심볼릭 링크를 거쳐 쓰기) 은 멈춥니다. Windows 에서 심볼릭 링크는 개발자 모드나 관리자 권한이 필요하고, 만들지 못한 링크는 알려 줍니다.
- 서버에 `tar` 가 없거나 tar 가 실패하면 파일 하나씩 SFTP 로 보내기를 제안합니다. 디스크가 가득 찬 경우 (서버·내 PC) 와 권한 문제는 그렇다고 알려 줍니다.

스크립트·다른 확장: `executeCommand('dari.downloadArchive', sftpUri, undefined, { to: 'C:\\work', exclude: ['node_modules'] })` (또는 `saveAs: 'C:\\work\\x.tar.gz'`), `executeCommand('dari.uploadArchive', 로컬폴더Uri, undefined, { host: 'web', remote: '/srv' })` 는 요약 (파일 수, 크기, 시간) 을 돌려줍니다. 폴더·파일 이름·`exclude`·`merge` 로 창을 건너뛰는 것은 확장 자체 테스트에서만이고, `host` 는 언제나 호스트를 고릅니다.

## 호스트 간 비교

서버 사이의 설정 차이를 찾습니다 — 예: web1 과 web2 의 `/etc/nginx/nginx.conf`.

- **파일**: 탐색기에서 `sftp://` 파일 우클릭 (또는 편집기 탭 메뉴) → **다른 호스트와 비교…** → 다른 호스트 선택 → 같은 경로 그대로 또는 다른 경로 고르기 → VS Code 비교 화면이 `nginx.conf (web1 ↔ web2)` 제목으로 열립니다. 명령 팔레트에서는 첫 번째 호스트, 파일, 두 번째 호스트 순서로 고릅니다.
- **폴더**: `sftp://` 폴더에서 같은 명령 → 한쪽에만 있는 파일, 다른 파일, 같은 파일 수를 보여 줍니다. 먼저 크기와 시각을 읽고 (`find`, GNU·BusyBox), 크기와 시각이 같으면 같은 파일로 보며 (rsync 처럼), 크기만 같은 파일은 각 서버에서 구한 내용 해시로 비교합니다 (`sha256sum`, 없으면 `sha1sum`·`md5sum`·`cksum` 중 두 서버에 모두 있는 것). 내려받는 파일은 없습니다. 파일을 고르면 비교 화면 (목록은 열린 채로), **보고서를 텍스트로 열기** 로 전체 보기. `.git`·`node_modules` 는 건너뛰고 10단계보다 깊은 폴더는 들어가지 않습니다 (설정 `dari.hostDiff.exclude`, `dari.hostDiff.maxDepth`). 한쪽에 최대 20,000개 파일.
- **여러 호스트**: 파일 우클릭 → **모든 호스트에서 비교…** → 그 그룹의 호스트가 골라져 있음 (더하거나 빼기) → 읽기 전용 보고서가 내용이 같은 호스트끼리 묶어 가장 많은 버전부터 보여 줘서 혼자 다른 서버가 눈에 띕니다. 파일이 없거나 접속하지 못한 호스트는 따로 표시합니다.

계정이 읽을 수 없는 파일은 "비교하지 못함" 으로 표시합니다 (`sudo` 는 쓰지 않음). 다른 확장이나 작업에서: `executeCommand('dari.compareWithHost', { hostA: 'web1', pathA: '/etc/nginx', hostB: 'web2', pathB: '/etc/nginx', action: 'report' })` 는 차이 (파일이면 두 해시) 를, `executeCommand('dari.compareOnAllHosts', { host: 'web1', path: '/etc/nginx/nginx.conf', hosts: ['web2', 'web3'], action: 'report' })` 는 묶음을 화면 없이 돌려줍니다.

## 서버 상태

호스트 우클릭 → **서버 도구** → **서버 상태** (또는 `SSH: 서버 상태`): CPU, 메모리, 스왑, 평균 부하, 가동 시간, 디스크, 많이 쓰는 프로세스를 패널이 보이는 동안 3초마다 갱신합니다 (**일시 정지** 로 멈춤). 갱신마다 짧은 명령 하나로 `/proc` 를 읽고 `df` 를 실행할 뿐이라 서버에 설치할 것이 없고, BusyBox 서버에서도 됩니다. Linux `/proc` 가 없는 서버(macOS, BSD)는 디스크만 보입니다.

상태 표시줄에는 **지금 서버** — 활성 SSH 터미널이나 `sftp://` 파일의 호스트 — 의 상태가 한눈에 보입니다: `CPU 23%  MEM 54%  DISK 71%` (루트 파일 시스템). 90% 이상이면 강조, 툴팁에 자세히, 누르면 패널. 연결된 호스트만 읽고(5초마다, VS Code 가 뒤에 있으면 30초) 스스로 연결하지 않습니다. 로컬 터미널이거나 터미널이 없으면 대신 **내 PC** 상태를 보여 줍니다 (모니터 아이콘, 시스템 디스크). 설정: `dari.statusBar.serverStatus`, `dari.statusBar.localStatus`.

호스트 목록에는 **연결된 모든 호스트** 옆에 같은 숫자가 보입니다: `● CPU 12% · MEM 40% · DISK 71%` (처음엔 MEM·DISK, 두 번째 측정부터 CPU). 90% 이상인 호스트는 경고 아이콘과 색(테마 색 `dari.hostStatusWarningForeground`)으로 강조되고, 툴팁에 메모리 사용/전체, 디스크, 측정 시각이 나옵니다. VS Code 가 활성일 때 연결된 호스트마다 약 30초에 짧은 명령 하나 (뒤에 있으면 2분), 연결되지 않은 호스트는 읽지 않습니다. 설정: `dari.hostList.showStatus`.

## 호스트 현황 한눈에 보기

여러 호스트의 상태를 표 하나로: 명령 팔레트 **SSH: 호스트 현황 한눈에 보기…** (또는 호스트 목록의 **…** 메뉴) → 호스트, 그룹 (하위 그룹 포함), **모든 호스트** 중에서 고르기. 그룹을 우클릭하면 바로 그 그룹을 확인합니다. **여러 호스트에서 명령 실행** 처럼 공유 연결로 최대 5개씩 동시에, 호스트마다 읽기만 하는 짧은 스크립트 하나 (서버 상태 스크립트 + `date`, `systemctl list-units --state=failed`, 재부팅 표시). 서버에 설치하는 것 없음, BusyBox 서버와 systemd 없는 서버도 됩니다.

읽기 전용 탭에 호스트마다 한 줄, **나쁜 것 먼저**: OS, 가동 시간, CPU 수 대비 부하, 메모리·스왑 사용률, 가장 찬 파일 시스템, 실패한 systemd 유닛, 재부팅 필요 (`/var/run/reboot-required` 와 그것을 요청한 패키지, openSUSE 의 `/run/reboot-needed`, 더 새 RPM 커널, Arch 에서 실행 중인 커널이 지워짐), 서버 시계가 이 PC 와 얼마나 다른지. 나쁜 값에는 `!` (경고), `!!` (심각) 표시 — 디스크·메모리 80/90%, 스왑 50/80%, CPU 당 부하 1/2, 시계 5/60초, 실패한 유닛이나 재부팅 필요는 경고 — 와 **자세히** 에 설명. 읽지 못한 호스트는 실행을 멈추지 않고 이유 (**인증 실패**, **시간 초과**, **연결 안 됨**) 와 함께 한 줄로 나옵니다. 진행 알림에서 취소할 수 있습니다.

탭의 **새로 고침** 단추는 같은 호스트를 다시 읽고, **호스트 서버 상태 열기…** 는 줄 목록에서 고른 호스트의 [서버 상태](#서버-상태) 패널을 엽니다. 스크립트나 다른 확장에서: `executeCommand('dari.fleetOverview', { hosts: ['web1', 'web2'] })` (이름이나 id; `profileIds`, `group: 'Prod'`, `all: true`, 탭 없이 `show: false` 도) 는 줄들을 나쁜 것 먼저 돌려줍니다.

## Docker 컨테이너

호스트 우클릭 → **서버 도구** → **Docker 컨테이너…**: 서버의 컨테이너 목록 (실행 중인 것 먼저, 이미지·상태·포트). 하나를 고르면:

- **로그 따라가기** — 터미널 탭에 `docker logs -f`. 로그 따라가기와 같은 키 (**/** 필터, **Enter** 표시선, **Ctrl+C** 중지)
- **컨테이너 안에서 셸 열기** — `docker exec -it` (bash 가 있으면 bash, 없으면 sh)
- **시작 / 중지 / 재시작** (중지·재시작은 먼저 확인), **상세 정보** (`docker inspect` JSON, 읽기 전용 탭), **컨테이너 ID 복사**

목록의 줄 오른쪽 버튼으로 로그나 셸을 바로 열 수도 있습니다. 서버에 있는 `docker` 명령을 쓰고, 계정에 Docker 소켓 권한이 없으면 비밀번호 없는 `sudo -n docker` 를 시도합니다. 그것도 안 되면 권한을 주는 방법을 안내합니다. 단축키로 바로 실행할 수도 있습니다: `{ "command": "dari.dockerContainers", "args": { "host": "web", "container": "nginx", "action": "logs" } }` (action: logs, shell, start, stop, restart, inspect, copyId). start·stop·restart 는 목록에서처럼 그 컨테이너의 동작 메뉴를 엽니다.

## Docker Compose 프로젝트

호스트 우클릭 → **서버 도구** → **Docker Compose 프로젝트…** (또는 Docker 컨테이너 목록의 레이어 버튼): 서버의 compose 프로젝트 목록. compose 가 컨테이너에 붙이는 라벨로 찾으므로 compose 명령이 없어도 목록이 나옵니다. 프로젝트마다 서비스, 실행 중인 컨테이너 수 (`3/4 실행 중`), unhealthy 컨테이너, compose 파일 경로를 보여 줍니다. 하나를 고르면:

- **compose 파일 열기** — `sftp://` 편집기로 열어 바로 고치고 저장
- **올리기** (`up -d`), **재시작**, **이미지 받기** (`pull`), **상태** (`ps`) — 진행 알림과 함께 실행하고 compose 출력은 읽기 전용 탭에
- **로그 따라가기** — 터미널 탭에 `logs -f --tail 200` (**Ctrl+C** 로 중지, 컨테이너 로그와 같음)
- **내리기** — 먼저 확인. 컨테이너와 네트워크를 지우고 **볼륨은 남김**
- **내리고 볼륨까지 삭제** (`down -v`) — 따로 있는 동작, 강한 경고 뒤 프로젝트 이름을 입력해야 실행
- 프로젝트의 컨테이너 — 각각 컨테이너 동작 (로그·셸·시작/중지 등)

명령은 프로젝트 폴더에서 그 파일로 실행합니다: 서버에 `docker compose` (v2 플러그인) 가 있으면 그것, 없으면 `docker-compose`, `--project-directory`·compose 파일마다 `-f`·`-p <프로젝트>`. 둘 다 없으면 이유를 알려 주고 읽기 전용으로 보여 줍니다 (서버에 아무것도 설치하지 않음). Docker 권한은 컨테이너 목록과 같게 처리합니다 (docker 그룹, 또는 비밀번호 없는 `sudo -n`). 단축키로 바로 실행할 수도 있습니다: `{ "command": "dari.dockerCompose", "args": { "host": "web", "project": "shop", "action": "logs" } }` (action: open, up, restart, pull, ps, logs, down; `downVolumes` 는 항상 확인). open·ps·logs 밖의 동작은 목록에서처럼 그 프로젝트의 동작 메뉴를 엽니다.

## 서비스 (systemd)

호스트 우클릭 → **서버 도구** → **서비스 (systemd)…**: 서버의 서비스 목록 (실패한 것 먼저, 그다음 실행 중), 설명과 부팅 때 시작 여부. systemd 자체의 꺼진 서비스는 눈 버튼을 누르기 전까지 숨깁니다. 하나를 고르면:

- **저널 따라가기** — 터미널 탭에 `journalctl -f -u`. 로그 따라가기와 같은 키 (**/** 필터, **Enter** 표시선, **Ctrl+C** 중지)
- **상태** — `systemctl status` 를 읽기 전용 탭에 (닫을 때 저장할지 묻지 않음)
- **시작 / 중지 / 재시작 / 설정 다시 읽기**, **사용 / 사용 안 함** (부팅 때 시작 여부) — 중지·재시작·사용 안 함은 먼저 확인, SSH 서버 자체를 중지하려 하면 새 SSH 연결이 안 된다고 경고
- **유닛 파일 보기** (`systemctl cat`), **서비스 이름 복사**

서버에 있는 `systemctl`·`journalctl` 을 씁니다. 목록은 어느 계정이나 볼 수 있고, 바꾸는 것은 root 권한이 필요해서 다른 계정은 비밀번호 없는 `sudo -n` 을 씁니다. sudo 가 비밀번호를 원하면 터미널에서 `sudo systemctl …` 을 실행하도록 제안합니다 (거기서 sudo 가 묻고, 저장한 SSH 비밀번호 입력도 제안됨). `adm`·`systemd-journal` 그룹이 아닌 계정은 가능하면 `sudo -n` 으로 저널을 읽습니다. 단축키로 바로 실행할 수도 있습니다: `{ "command": "dari.services", "args": { "host": "web", "service": "nginx", "action": "restart" } }` (action: journal, status, start, stop, restart, reload, enable, disable, cat, copy). 서비스를 바꾸는 동작은 목록에서처럼 그 서비스의 동작 메뉴를 엽니다.

## 서버의 열린 포트

호스트 우클릭 → **서버 도구** → **서버의 열린 포트…**: 서버에서 프로그램이 열고 있는 TCP 포트 목록. 프로그램 이름(과 명령줄), 누가 접속할 수 있는지(서버 자신만 / 모든 네트워크)가 함께 나옵니다. 포트를 고르면 이 PC 로 포워딩합니다 — 이 PC 에서 같은 번호가 비어 있으면 그 번호, 아니면 다음 빈 번호. 그다음 브라우저로 열거나 주소를 복사할 수 있습니다. 지구본 버튼은 포워딩과 브라우저 열기를 한 번에 하고, 이미 포워딩한 포트는 표시되며 목록에서 포워딩을 멈출 수 있습니다.

포트는 커널(`/proc/net/tcp`)에서 바로 읽어서 `ss`·`netstat`·`lsof` 가 없어도 됩니다 (BusyBox, 최소 컨테이너도 됨). 다른 계정의 프로그램은 root 로 접속하지 않으면 소유자만 보입니다. 단축키로 그 호스트의 목록을 열 수 있습니다: `{ "command": "dari.serverPorts", "args": { "host": "web" } }`. `port` (와 `action`: forward 또는 open) 로 바로 포워딩하고 이 PC 쪽 포트 번호를 돌려주는 것은 확장 자체 테스트에서만.

## 디스크 사용량

탐색기에서 원격 폴더 우클릭(또는 호스트 우클릭 → **서버 도구**) → **디스크 사용량…**: 그 폴더를 무엇이 채우고 있는지 큰 것부터, 비율 막대와 함께 보여 줍니다. 서버에서 `du` 로 재므로 아무것도 내려받지 않습니다. 폴더를 열면 안으로, **..** 로 위로 (목록이 열려 있는 동안 결과를 기억). 맨 위 줄에 전체 크기와 그 폴더가 있는 디스크(사용·전체·남은 공간)가 나오고, 안에 마운트된 다른 디스크는 표시해 둡니다 — 열면 그 디스크를 잽니다.

줄마다 버튼: 그곳에서 터미널 열기, 경로 복사, **삭제** — 크기를 보여 주는 확인 창 뒤에 서버에서 `rm -rf` 로 지웁니다 (휴지통 없음). 삭제는 두 단계 아래부터만 (`/var/log/old` 는 되고 `/var`·`/` 는 안 됨), `/proc`·`/sys`·`/dev`·`/run` 안은 안 됩니다. 계정이 읽을 수 없는 폴더는 크기가 빠지므로 그 개수를 함께 보여 줍니다.

## 프로세스

호스트 우클릭 → **서버 도구** → **프로세스…** (또는 서버 상태 패널의 **모든 프로세스…**): 서버의 모든 프로세스를 바쁜 순으로 — 1초 동안 잰 CPU, 메모리, 사용자, PID, 명령줄. 이름·사용자·명령으로 입력해서 찾고, 위쪽 버튼으로 메모리 순 정렬. 프로세스를 고르면 **끝내기 (SIGTERM)**, **강제 종료 (SIGKILL)**, PID·명령줄 복사. 줄마다 있는 버튼으로 바로 끝낼 수도 있습니다.

끝내기 전에 명령줄을 보여 주며 확인합니다. 신호를 보내기 전에 서버에서 그 PID 가 아직 같은 프로세스인지(PID 는 다시 쓰이므로) 확인하고, 최대 3초 동안 끝나는지 봅니다. 그래도 실행 중이면 SIGKILL 을 제안합니다. 다른 계정의 프로세스는 비밀번호 없는 `sudo -n` 을 쓰고, sudo 가 비밀번호를 원하면 터미널에서 `sudo kill` 실행을 제안합니다. 모두 `/proc` 에서 읽습니다 (GNU·BusyBox 같음). 단축키·다른 확장: `{ "command": "dari.processes", "args": { "host": "web", "pid": 1234, "signal": "TERM" } }` 는 확인한 뒤 그 프로세스를 끝냅니다.

## crontab

호스트 우클릭 → **서버 도구** → **crontab 편집…** → 내 계정, root, 또는 다른 계정 (뒤의 둘은 비밀번호 없는 `sudo -n`): crontab 이 편집기 탭으로 열립니다. 아직 없으면 설명 주석이 든 틀이 열립니다. **저장 (Ctrl+S)** 하면 서버의 `crontab -` 으로 설치합니다.

- 줄마다 위에 다음 실행 시각이 서버 시간대로 나옵니다. 줄에 마우스를 올리면 칸마다 뜻과 다음 다섯 번이 나오고, `@reboot` 줄은 서버가 시작될 때 실행된다고 표시합니다.
- 실수(25시, 명령 없음, 모르는 `@단축`)는 입력하는 동안 밑줄이 생기고 저장도 거부합니다 — BusyBox `crontab` 은 그대로 설치해 버리기 때문입니다.
- 연 뒤에 서버에서 crontab 이 바뀌었으면, 저장할 때 조용히 덮어쓰지 않고 VS Code 의 "디스크의 파일이 더 새롭습니다" 선택(비교 / 덮어쓰기)이 나옵니다.
- 다음 실행·마우스 설명·검사는 다른 crontab 파일에서도 됩니다: SFTP 로 연 `/etc/crontab`·`/etc/cron.d/*` (사용자 칸 포함), 로컬 파일. 색 구분도 됩니다.

BusyBox 서버(Alpine)의 `crontab` 은 root 만 쓸 수 있어서, 그렇다고 안내합니다.

## 타이머 (systemd)

호스트 우클릭 → **서버 도구** → **타이머 (systemd)…**: 서버의 systemd 타이머 — 지난번 서비스 실행이 실패한 것 먼저, 그다음 다음 실행 순 — 와 유닛 파일에 쓴 그대로의 일정 (`OnCalendar=…`, `OnBootSec=…`, `OnUnitActiveSec=…`), 다음 실행과 남은 시간, 마지막 실행, 타이머 enabled 여부, 시작하는 서비스의 마지막 실행 결과 (종료 코드). 로드되지 않은 disabled 타이머도 나옵니다. 하나를 고르면:

- **서비스 상태** (`systemctl status` 를 읽기 전용 탭에), **서비스 저널 따라가기** (`journalctl -f -u`, 로그 따라가기와 같은 키) — 줄마다 버튼으로도
- **지금 실행** — 시작하는 서비스를 바로 시작 (`systemctl start backup.service`), 실패하면 저널·상태 제안
- **타이머 시작 / 중지**, **사용 / 사용 안 함** (부팅 때 시작 여부) — 중지·사용 안 함은 먼저 확인
- **유닛 파일 보기** (타이머와 서비스의 `systemctl cat`), **타이머 이름 복사**

서버에 있는 `systemctl` 을 씁니다 (`list-timers` 의 일반 열과 `systemctl show` 를 읽어서 `-o json` 이 없는 오래된 systemd 도 됨). 목록은 어느 계정이나 볼 수 있고, 바꾸는 것은 root 가 아니면 비밀번호 없는 `sudo -n`, 또는 sudo 가 비밀번호를 물을 수 있는 터미널로 — **서비스** 와 같습니다. 다른 확장·작업: `executeCommand('dari.timers', { host: 'web', action: 'report' })` 는 화면 없이 목록을 돌려주고, `{ host: 'web', timer: 'backup', action: 'status' }` 는 그 동작을 합니다 (action: status, journal, run, start, stop, enable, disable, cat, copy. 타이머를 바꾸는 동작은 목록에서처럼 동작 메뉴를 엶).

## 패키지 업데이트

호스트 우클릭 → **서버 도구** → **패키지 업데이트…**: 새 버전이 있는 패키지 (현재 → 새 버전), 보안 업데이트가 먼저 (apt, dnf), 재부팅이 필요한지, 패키지 목록이 얼마나 오래됐는지. apt, dnf, yum, apk, zypper, pacman 을 지원하고, 보는 데는 root 가 필요 없습니다.

- **패키지 목록 새로 받기** (위쪽 버튼): `apt-get update` / `apk update` / `zypper refresh` 를 root 이거나 비밀번호 없는 `sudo -n` 이면 바로, 아니면 sudo 가 물을 수 있는 터미널에서 실행합니다. dnf·yum 은 내 계정의 캐시로 받습니다.
- **모두 업그레이드** (위쪽 버튼) 나 패키지 하나 (줄 버튼) 는 항상 터미널에서: 패키지 관리자가 무엇을 할지 보여 주고 묻고, 출력도 그대로 보입니다.
- 다른 확장·작업: `executeCommand('dari.packageUpdates', { host: 'web', action: 'report' })` 는 화면 없이 결과를 돌려줍니다.

## 로그인 기록

호스트 우클릭 → **서버 도구** → **로그인 기록…**: 세 부분으로 된 목록 하나, 서버에서는 아무것도 바꾸지 않습니다.

- **지금 접속 중** (`who`): 사용자, 터미널, 주소, 언제부터. 이 연결과 같은 주소에서 온 세션은 표시됩니다.
- **최근 로그인** (`last`, wtmp 파일): 최근 50개와 끝난 시각, 재부팅. 컨테이너나 Alpine 은 wtmp 가 없는 경우가 많고, 그렇다고 알려 줍니다.
- 최근 7일의 **SSH 로그인 실패**, 보낸 주소별: 시도 횟수, 마지막 시각, 시도한 사용자 이름 (상위 20곳; 위쪽 **텍스트로 열기** 에 전부). systemd 저널, 없으면 `/var/log/auth.log`·`/var/log/secure`·`/var/log/messages`, 없으면 `lastb` 에서 읽습니다. 보통 root 나 `adm`·`systemd-journal` 그룹이 필요해서, 먼저 계정 권한으로, 안 되면 비밀번호 없는 `sudo -n` 으로 읽고 (비밀번호는 묻지 않음), 그래도 안 되면 어떤 로그를 못 읽었는지 알려 줍니다.

줄을 고르면 복사합니다 (로그인 실패는 주소). 다른 확장·작업: `executeCommand('dari.loginHistory', { host: 'web', action: 'report' })` 는 화면 없이 읽은 결과를 돌려줍니다.

## 최근 오류 로그

호스트 우클릭 → **서버 도구** → **최근 오류 로그…**: 지난 24시간의 오류 수준 로그 (emerg, alert, crit, err) 를 출처별로 — systemd 유닛, 없으면 프로그램의 syslog 이름, 그리고 커널 — 많은 순으로 묶어 개수·마지막 시각·마지막 메시지를 보여 줍니다. 서버에서는 아무것도 바꾸거나 설치하지 않습니다.

- **기간** (위쪽 버튼): 지난 1시간, 24시간, 7일.
- systemd 저널 (`journalctl -p err`, 커널 메시지도 포함), 없으면 `/var/log/syslog`·`/var/log/messages` (BusyBox syslogd 는 `user.err` 처럼 심각도를 적고, 심각도가 없는 로그는 "error"·"fail"·"fatal" 같은 단어로 찾으며 그렇다고 알려 줌), 없으면 BusyBox `logread` 에서 읽습니다. 저널이 없으면 커널 오류는 `dmesg` 에서. 최근 메시지 5000개까지만 읽습니다.
- 시스템 로그는 보통 root 나 `adm`·`systemd-journal` 그룹이 필요합니다 (다른 계정은 자기 메시지만 보임). 먼저 계정 권한으로, 안 되면 비밀번호 없는 `sudo -n` 으로 읽고 (비밀번호는 묻지 않음), 그래도 안 되면 무엇을 못 읽었는지 알려 줍니다.
- 묶음을 고르면 그 줄 전부를 읽기 전용 탭으로 열고, systemd 유닛이면 **저널 따라가기** 를 제안합니다 (그 줄의 버튼도 같음). 위쪽 **텍스트로 열기** 는 전체를 엽니다.

다른 확장·작업: `executeCommand('dari.recentErrors', { host: 'web', action: 'report', hours: 24 })` 는 화면 없이 읽은 결과를 돌려줍니다.

## TLS 인증서

호스트 우클릭 → **서버 도구** → **TLS 인증서…**: 서버가 쓰는 인증서와 남은 날짜, 빨리 만료되는 것부터 — 30일 미만은 경고, 만료되면 오류. 맨 위 줄에 요약 ("인증서 3개 · 1개가 12일 뒤 만료"). 읽기만 하고, 서버에 아무것도 설치하지 않습니다.

- **포트**: 열린 TCP 포트마다 SSH 연결을 통해 (포워딩처럼) TLS 연결을 해 보고, 인증서는 VS Code 쪽에서 읽어서 서버에는 아무 도구도 필요 없습니다. nginx·Apache 설정과 인증서에 있는 이름을 SNI 로 보내서 같은 포트의 다른 사이트도 찾습니다. 서버가 TCP 포워딩을 허용하지 않으면 서버의 `openssl s_client` 를 쓰고, 둘 다 없으면 포트는 건너뛰고 그렇다고 알려 줍니다.
- **파일**: `/etc/letsencrypt/live/*/cert.pem` 과 `ssl_certificate` (nginx)·`SSLCertificateFile` (Apache) 이 가리키는 파일. Let's Encrypt 폴더는 root 것이라 먼저 계정 권한으로, 안 되면 비밀번호 없는 `sudo -n` (`ls`, `cat`; 비밀번호는 묻지 않음) 으로 읽고, 그래도 안 되면 읽을 수 없다고 표시합니다. CA 저장소(`/etc/ssl/certs`)는 보지 않습니다.
- 줄마다: 이름, 남은 날짜와 만료일, 찾은 곳 (포트·사이트 이름·파일), 발급자 또는 *자체 서명*. 고르면 자세한 내용 (대체 이름·발급자·유효 기간·키·SHA-256·PEM) 이 읽기 전용 탭에 열리고, 위쪽 **텍스트로 열기** 는 전부를 보여 줍니다.

다른 확장·작업: `executeCommand('dari.tlsCertificates', { host: 'web', action: 'report' })` 는 화면 없이 인증서 목록을 돌려줍니다.

## 방화벽

호스트 우클릭 → **서버 도구** → **방화벽…**: 서버가 쓰는 방화벽 — ufw, firewalld, nftables, iptables (legacy 또는 nf_tables) — 과 켜져 있는지, 기본 정책 (들어옴 / 나감), 규칙 (포트·프로토콜, 동작, 출발지, firewalld 영역, IPv6). **전체 규칙 보기** 는 방화벽이 출력한 내용을 읽기 전용 탭으로 엽니다. 서버에서 바꾸거나 설치하는 것은 없습니다.

- 규칙을 읽으려면 root 가 필요합니다. 먼저 계정 권한으로, 안 되면 비밀번호 없는 `sudo -n` 으로 읽고 (비밀번호는 묻지 않음), sudo 가 비밀번호를 원하면 sudo 가 물을 수 있는 터미널에서 읽기 명령 (예: `sudo ufw status verbose`) 을 실행할지 묻습니다.
- **확인할 포트** 는 규칙과 프로그램이 기다리는 포트를 비교합니다: 네트워크에서 기다리는데 방화벽이 막는 (또는 일부 출발지만 허용하는) 포트, 방화벽이 모두에게 열었는데 기다리는 프로그램이 없는 포트. 최선의 추정이라, 읽지 못하는 규칙 (다른 체인으로 jump, 흔하지 않은 조건) 이 걸리면 추측하지 않고 빼 둡니다.
- 바꾸는 명령은 SSH 터미널에 입력만 하고 **실행하지 않습니다**: 명령을 확인하고 Enter 를 누르세요. **포트 허용…** (예: `sudo ufw allow 8080/tcp`, `sudo firewall-cmd --permanent --zone=public --add-port=8080/tcp && sudo firewall-cmd --reload`, `sudo nft insert rule …`, `sudo iptables -I INPUT …`), **이 규칙 삭제** (줄 버튼: `sudo ufw delete 3`, `--remove-port`, `nft delete rule … handle 7`, `iptables -D …`), **ufw 켜기** (SSH 포트를 먼저 허용). SSH 포트를 허용하는 규칙 (또는 이미 맺어진 연결을 유지하는 규칙) 을 지우면 접속이 끊길 수 있어서 먼저 묻습니다. nftables·iptables 변경은 저장하지 않으면 다음 재부팅까지만 유지됩니다.
- 다른 확장·작업: `executeCommand('dari.firewall', { host: 'web', action: 'report' })` 는 화면 없이 읽은 방화벽과 포트 비교 결과를 돌려줍니다.

## 호스트 키

신뢰한 호스트 키는 `ssh` 명령과 함께 쓰는 `~/.ssh/known_hosts` 에 저장됩니다 (그 파일에 쓸 수 없을 때만 확장 저장소). 접속할 때 바뀐 키를 받아들이는 일은 없습니다.

- **호스트 키 관리…** (호스트 목록의 `...` 메뉴, 또는 명령 팔레트): 저장된 키마다 호스트 (`host` 나 `[host]:port`, 해시된 `|1|…` 항목은 일치하는 호스트로 표시), 키 형식, SHA256 지문, 저장 위치 (파일과 줄, 또는 확장 저장소), 그 키를 쓰는 호스트. 입력해서 거르기. 항목마다 **지문 복사**, **지금 다시 확인**, **삭제…**.
- **지금 다시 확인** 은 로그인하지 않고 접속해서 (점프 호스트·프록시도 평소대로) 서버가 보여 주는 키를 저장된 키와 비교합니다. 다르면 (보통 서버를 다시 설치한 경우) 두 지문을 보여 주고, 확인한 뒤에만 **키 교체** 가 그 호스트의 예전 키를 지우고 새 키를 신뢰합니다.
- **호스트 키 삭제** (호스트 우클릭): `ssh-keygen -R` 처럼 그 호스트의 저장된 키를 모두 지웁니다. `@revoked`·`@cert-authority` 줄과 와일드카드 항목은 그대로 둡니다.
- 호스트 키가 바뀌어 연결이 거부되면 경고 창에 그 호스트의 **호스트 키 관리…** 버튼이 있습니다.
- `known_hosts` 를 바꾸기 전에는 항상 확인을 받고, 이전 파일은 `known_hosts.old` 로 남깁니다.
- 다른 확장·작업: `executeCommand('dari.manageHostKeys', { host: 'web', action: 'list' | 'recheck' | 'replace' | 'forget' })` 는 `list`·`recheck` 이면 화면 없이 결과를 돌려줍니다. `replace`·`forget` 은 목록에서처럼 먼저 묻습니다.

## 네트워크

호스트 우클릭 → **서버 도구** → **네트워크…**: 서버의 네트워크를 목록 하나로, 읽기만 하고 설치하는 것도 없습니다.

- **인터페이스**: 상태, MAC, MTU, 받은/보낸 바이트, IPv4·IPv6 주소와 프리픽스. 이 SSH 연결이 들어온 인터페이스는 표시됩니다. `ip -j addr` (iproute2), 없으면 `ip -o addr` (오래된 iproute2, BusyBox), 그것도 없으면 `/sys/class/net`·`/proc/net/if_inet6` 와 `ifconfig` (BusyBox 또는 net-tools) 또는 `/proc/net/fib_trie` 에서 읽습니다 — 작은 이미지에는 `ip` 도 `ifconfig` 도 없는 경우가 많습니다.
- **경로**와 **기본 게이트웨이** (IPv4·IPv6): `ip route`, 없으면 `/proc/net/route`·`/proc/net/ipv6_route`.
- **DNS**: `/etc/resolv.conf` 의 네임서버와 검색 도메인. systemd-resolved 의 스텁(127.0.0.53)을 가리키면 실제 상위 서버도 `/run/systemd/resolve/resolv.conf` 나 `resolvectl` 에서 읽어 보여 줍니다.
- **호스트 이름**과 `/etc/hosts` 항목 (텍스트 보고서에).
- **서버에서 host:port 에 연결되나요?** (첫 줄 또는 플러그 버튼): `host:port`, `[IPv6]:port` 또는 `http(s)://` URL 을 넣으면, 서버가 이름을 찾고 (`getent ahosts`, 없으면 `nslookup`) 이미 있는 첫 도구로 3초 동안 TCP 연결을 시도합니다: URL 은 `curl --connect-timeout`, 그 밖에는 bash 의 `/dev/tcp` (`timeout 3`, `timeout` 이 없으면 감시 타이머), `nc -z -w 3`, perl, python3 순서. 결과는 연결됨 (시간, URL 이면 HTTP 상태), 연결 거부, 응답 없음 (방화벽), 모르는 이름 중 하나이고 찾은 주소와 쓴 도구를 함께 알려 줍니다.

주소·게이트웨이·DNS 서버 줄을 고르면 복사합니다. 위쪽 **텍스트로 열기** 는 보고서 전체. 다른 확장·작업: `executeCommand('dari.network', { host: 'web', action: 'report' })` 는 읽은 결과를, `{ host: 'web', action: 'reach', target: 'db.internal:5432' }` 는 연결 시험 결과를 화면 없이 돌려줍니다.

## 사용자 계정

호스트 우클릭 → **서버 도구** → **사용자 계정…**: 서버에 어떤 계정이 있는지, 읽기만 합니다. 맨 위 줄에 요약 ("사람 5명, sudo 가능 2명, 시스템 계정 30개 숨김").

- **계정**은 `getent passwd` (LDAP·SSSD 계정도 보이고 *디렉터리* 로 표시, 최대 5000개), 없으면 `/etc/passwd` 에서: 이름, uid, 셸, 전체 이름. **사람**은 root 와, 로그인 셸이 있고 uid 가 `UID_MIN` (`/etc/login.defs`, 없으면 1000) 이상인 계정. 로그인 셸이 있는 시스템 계정 (예: bash 를 쓰는 `postgres`) 은 그 뒤에, 나머지 (nologin·false) 는 눈 버튼 뒤에 숨깁니다. 이 연결의 계정은 *나* 로 표시.
- **그룹** (기본 그룹 먼저) 은 `getent group`. **sudo**: 누가 어떻게 (모든 명령·일부 명령, 비밀번호 있이·없이) 쓸 수 있는지 `/etc/sudoers`·`/etc/sudoers.d` 규칙에서 (그룹 규칙, `User_Alias`, sudo 가 무시하는 파일 반영). 규칙을 읽을 수 없으면 `sudo`·`wheel`·`admin` 그룹 구성원을 *규칙은 읽을 수 없음* 으로, 내 권한은 `sudo -n -l` 로.
- **마지막 로그인**은 `lastlog2` 나 `lastlog` (새 util-linux 에서는 없어짐), 없으면 wtmp (`last`). **비밀번호·계정 상태**는 `/etc/shadow` 를 서버에서 상태로만 바꿔서 (해시는 서버 밖으로 나가지 않음): 비밀번호 잠김, 비밀번호 없음 (SSH 키만), 빈 비밀번호, 바꿔야 함, 만료, 계정 만료 (로그인 불가). **SSH 키**: 계정마다 `~/.ssh/authorized_keys` 항목 수, 자세히 보기에 지문 (`ssh-keygen -lf`). 기본 키 파일만 봅니다 (`AuthorizedKeysFile` 설정은 읽지 않음).
- `/etc/shadow`, sudoers 파일, 다른 계정의 키는 root 가 필요해서, 계정이 비밀번호 없는 `sudo -n` 을 쓸 수 있으면 그것으로 읽고 (비밀번호는 묻지 않음), 아니면 모름·읽을 수 없음으로 표시합니다.
- 계정을 고르면 읽기 전용 탭에 자세한 내용과 바꾸는 명령. 줄의 **복사** 버튼은 이름 복사, **변경 (터미널에서)…** 버튼과 위쪽 **새 계정** 은 확인 뒤 `sudo usermod -L alice`, `sudo usermod -aG sudo alice` (BusyBox: `sudo passwd -l`, `sudo addgroup alice wheel`), `sudo useradd -m bob && sudo passwd bob` 같은 명령을 SSH 터미널에 입력만 하고 **실행하지 않습니다**: 확인하고 Enter 를 누르세요. 확장은 아무것도 바꾸지 않습니다. 위쪽 **텍스트로 열기** 는 모든 계정을 표로.

다른 확장·작업: `executeCommand('dari.userAccounts', { host: 'web', action: 'report' })` 는 화면 없이 읽은 계정을 돌려줍니다.

## authorized_keys 관리

호스트 우클릭 → **서버 도구** → **authorized_keys 관리…**: 내 계정으로 로그인할 수 있는 SSH 키 (`~/.ssh/authorized_keys`, 있으면 `authorized_keys2` 도). 맨 위 줄에 요약 ("키 3개 · 이 연결: 키 id_ed25519 · 비밀번호 로그인 꺼짐").

- 키마다 형식과 크기, 주석, SHA256 지문 (`ssh-keygen -lf` 와 같은 값, 이 PC 에서 계산), 옵션 (`from="…"`, `command="…"`, `restrict`, `no-pty` 등 — 따옴표 안의 쉼표도 그대로). ★ 는 이 연결이 로그인한 키 (키 파일 또는 SSH 에이전트의 키), 내 `~/.ssh` 의 `.pub` 와 같은 키는 파일 이름을 표시. 주석 줄도 보이고, 올바른 키가 아닌 줄 (잘림, 모르는 형식, 닫히지 않은 따옴표, 모르는 옵션) 은 버리지 않고 이유와 함께 보여 줍니다.
- **키 추가…** (위쪽): `~/.ssh` 의 `.pub` 파일, 다른 파일, 또는 붙여 넣은 텍스트. 먼저 검사하고 (앞에 붙은 옵션은 그대로) 확인 창을 띄우며, 이미 있는 키는 건너뜁니다.
- **지우기…** (줄 버튼, 또는 키를 골라서): 먼저 묻습니다. 로그인한 키나 마지막 키를 지우면, 비밀번호 로그인이 된다고 확실하지 않을 때 (`sshd_config`·`sshd_config.d` 에서 읽거나, 이 연결이 비밀번호로 들어왔거나) 강하게 경고합니다. 지우면 확실히 못 들어가게 되는 경우 (비밀번호 로그인이 꺼진 채 마지막 키, 또는 로그인한 마지막 키인데 비밀번호 로그인을 모름) 는 거부: 다른 키를 먼저 추가하세요.
- 바꾸기는 안전하게: `~/.ssh` 안에 임시 파일 (원래 권한·그룹 유지), 원래 파일은 `authorized_keys.dari-bak` 으로 남기고 이름 바꾸기로 교체. 읽은 뒤 서버에서 파일이 바뀌었으면 아무것도 쓰지 않습니다 (이름 바꾸기 직전에 해시를 다시 확인). 심볼릭 링크와 다른 계정 소유 파일은 그대로 둡니다.
- **텍스트로 열기** (위쪽) 는 파일을 읽기 전용 탭에. **다른 계정…** (위쪽) 은 다른 사람의 키를 root 또는 비밀번호 없는 `sudo -n` 으로 읽어 보여 줍니다 (비밀번호를 묻지 않음) — 보기만 하고 바꾸지 않음.
- 기본 파일만 다룹니다. `sshd_config` 의 `AuthorizedKeysFile` 이 다른 파일을 가리키거나 `PubkeyAuthentication` 이 꺼져 있으면 맨 위 줄에 표시. 서버에 설치하는 것은 없습니다 (`sh`, `cat`, `stat`, `sha256sum` 또는 `cksum`, `cp`, `mv`).

다른 확장·작업: `executeCommand('dari.authorizedKeys', { host: 'web', action: 'report' })` 는 읽은 파일과 로그인한 키를 돌려줍니다. `action: 'add'` 와 `key` (텍스트) 또는 `keyFile`, `action: 'remove'` 와 `fingerprint` (위험한 지우기는 `force: true` 가 필요, 못 들어가게 되는 것은 항상 거부), 다른 계정은 `user` (보기 전용). `add`·`remove` 를 묻지 않고 하는 것 (`force` 포함) 은 확장 자체 테스트에서만.

## 웹 서버 (nginx / Apache)

호스트 우클릭 → **서버 도구** → **웹 서버 (nginx / Apache)…**: 서버의 nginx·Apache 와 버전, 상태 (systemd 의 상태, 아니면 프로세스가 도는지), 설정 시험 결과, 그 아래 사이트 전부.

- **사이트**: nginx `server` 블록과 Apache `<VirtualHost>` 블록마다 `listen`·주소, `server_name`·`ServerName` + `ServerAlias`, `root`·`DocumentRoot`, 프록시 대상 (`proxy_pass`, `ProxyPass`), 인증서 (`ssl_certificate`, `SSLCertificateFile`), 파일과 줄 번호. nginx 는 설정 시험이 통과하면 `nginx -T` 에서 (include 따라감), 아니면 설정 파일을 직접 읽어서; Apache 는 설정 파일에서 읽고 `apachectl -S` (RHEL 은 `httpd -S`) 로 실제로 읽힌 것을 표시. Debian `sites-available` 에서 사용하지 않는 사이트도 "사용 안 함" 으로 보여 줍니다. VirtualHost 가 없으면 Apache 메인 서버를 `Listen` 포트와 함께.
- **설정 파일 열기** (줄 버튼): 그 블록 위치에서 `sftp://` 파일로 열려 바로 고치고 저장할 수 있습니다.
- **설정 시험** (`nginx -t`, `apachectl configtest`): 출력은 읽기 전용 탭에. **다시 읽기** 는 항상 먼저 시험하고, 실패하면 다시 읽지 않습니다. 통과하면 systemd 가 돌리는 서버는 `systemctl reload`, 아니면 `nginx -s reload`, `apache2ctl graceful` (Debian), `httpd -k graceful` (RHEL).
- **사이트 사용 / 사용 안 함** (Debian 구조): 먼저 묻고, nginx 는 `sites-enabled` 링크, Apache 는 `a2ensite`·`a2dissite`, 그다음 설정 시험 — 통과하면 **다시 읽기**, 실패하면 **되돌리기** 를 제안 (다시 읽지 않음).
- **접근·오류 로그 따라가기**: 터미널에서 `tail -F` (Ctrl+C 로 멈춤), 로그가 root 것이면 `sudo -n` 으로.
- root 가 필요한 일이라 다른 계정은 비밀번호 없는 `sudo -n` 을 씁니다. sudo 가 비밀번호를 원하면 그 명령 (`sudo nginx -t && sudo systemctl reload nginx`) 을 sudo 가 물을 수 있는 터미널에서 실행하도록 제안합니다. root 가 아니면 nginx 는 시험조차 못 하므로 (pid 파일을 엶) 목록에 "설정 시험에 root 필요" 로 표시하고 사이트는 파일에서 읽습니다. 서버에 설치하는 것은 없습니다.

다른 확장·작업: `executeCommand('dari.webServer', { host: 'web', action: 'report' })` 는 읽은 서버와 사이트를 돌려줍니다. `action: 'test' | 'reload'`, `site` 와 `'enable' | 'disable'` (`reload: true` 일 때만 다시 읽기), `site` (또는 `file`, `line`) 와 `'open'`, `log` 나 `site` 와 `'logs'`. 두 서버가 다 있으면 `server: 'nginx' | 'apache'` 로 고릅니다. `reload`·`enable`·`disable` 을 바로 하는 것은 확장 자체 테스트에서만이고, 평소에는 메뉴를 엽니다.

## 서버에서 검색

탐색기에서 원격 폴더 우클릭 → **서버에서 텍스트 검색…** / **서버에서 파일 이름 검색…** (명령 팔레트 `SFTP:` 에도 있음).

- 서버의 `find` 와 `grep` 을 실행하므로 VS Code 검색(Ctrl+Shift+F)처럼 파일을 하나씩 내려받지 않습니다. 서버에 설치할 것은 없습니다 (GNU·BSD·BusyBox 모두 동작).
- 텍스트: 그대로 입력하면 일반 텍스트, `/정규식/` 으로 감싸면 정규식. 대문자가 하나라도 있으면 대소문자를 구분합니다.
- 파일 이름: `config` → 이름에 config 가 들어간 파일, `*.log` 처럼 와일드카드도 됩니다.
- 결과에서 고르면 해당 줄로 열립니다. `.git`, `node_modules` 는 건너뜁니다 (설정 `dari.search.exclude`). 10MB 넘는 파일과 바이너리 파일은 텍스트 검색에서 빠집니다.
- SFTP 전용 계정(명령 실행이 막힌 서버)에서는 쓸 수 없습니다.

## 명령 (명령 팔레트에서 `SSH:`)

| 명령 | 설명 |
|---|---|
| 연결… (터미널 열기) | 호스트를 고르거나 `user@host:port` 입력 |
| 원격 폴더 열기 / 원격 파일 열기 | `sftp://` 로 탐색기·에디터에 열기 |
| 호스트 추가 / 호스트 편집… / settings.json에서 편집 / 호스트 삭제 | 호스트 관리. **호스트 편집…** 은 탭으로 나뉜 편집 화면(일반·연결·터미널·포트 포워딩·로그인 스크립트, Ctrl+S 저장). 점프 호스트는 경유할 호스트를 한 줄씩 — 내 호스트에서 고르거나 `user@host:port` 입력 |
| 접속 정보 보기 | 호스트의 주소·사용자·인증 방식·키를 접속 정보 뷰에 (호스트를 선택해도 열림), 저장된 비밀번호는 눈 버튼 뒤에 |
| 내 호스트로 복사 | `~/.ssh/config` 호스트를 편집 가능한 내 호스트로 |
| 인증 프로필 관리… | 여러 호스트가 함께 쓰는 로그인 정보 (사용자, 방식, 키, 비밀번호) |
| 포트 포워딩 추가… / 포워딩만 연결 | 포트 포워딩 |
| 연결 끊기 / 모든 연결 끊기 / 연결된 호스트 보기 | 상태 표시줄의 호스트 이름을 눌러도 됩니다 |
| 서버에서 텍스트 검색… / 서버에서 파일 이름 검색… (`SFTP:`) | 서버에서 `grep` / `find` |
| 다른 호스트와 비교… / 모든 호스트에서 비교… | 두 호스트의 파일·폴더 비교, 한 파일을 여러 호스트에서 해시로 비교 |
| 서버 상태 | 호스트의 CPU·메모리·디스크·많이 쓰는 프로세스 |
| 호스트 현황 한눈에 보기… | 여러 호스트의 상태를 표 하나로, 나쁜 것 먼저 (부하·메모리·디스크·실패 유닛·재부팅·시계) |
| 이 호스트의 파일에 sudo 사용… / 파일에 sudo 사용 중지 | root 권한이 필요한 파일을 서버의 sudo 로 편집 |
| 텍스트 파일을 터미널로 보내기… / 천천히 붙여넣기 / 텍스트 보내기 중지 | 파일이나 클립보드를 SSH 터미널에 한 줄씩, 쉬어 가며 입력 |
| 키워드 강조 켜기/끄기 / 키워드 강조 규칙 편집 | SSH 터미널 출력의 단어에 색 |
| 이 터미널의 출력 트리거 켜기/끄기 / 출력 트리거 켜기/끄기 (모든 터미널) / 출력 트리거 규칙 편집 | SSH 터미널 출력이 규칙과 맞으면 알림 또는 입력 |
| 명령 추천 보기 (Ctrl+Space) / 흐린 글자 추천 켜기/끄기 / 명령 기록 지우기… | SSH 터미널에서 입력하는 것에 맞는 추천 (이 호스트의 기록, 스니펫, 자주 쓰는 명령) |
| 비밀번호 저장 / 저장된 비밀번호 삭제 | OS 키체인 |
| 사용자 키 관리… | 이 PC 의 SSH 키 쌍: 지문과 쓰는 호스트가 있는 목록, 만들기, 가져오기, 공개 키 복사·내보내기, 암호, 삭제 |
| 진단 정보 복사 | 버전, 익명 설정 요약, 최근 로그 (버그 신고용, 먼저 에디터로 열어 확인) |
| 로그 보기 | 출력 패널 "Dari SSH" |

## 제한 사항

서버에 아무것도 설치하지 않는 방식이라 생기는 제약입니다.

- **Git 탭**은 원격 저장소를 인식하지 못합니다. 터미널에서 `git` 을 사용하세요.
- **언어 기능**(자동완성, 정의로 이동 등)은 대부분의 언어 확장이 로컬 파일만 지원해 제한적입니다. 문법 강조·찾기/바꾸기·멀티 커서 등 에디터 기능은 그대로 동작합니다.
- **폴더 전체 검색(Ctrl+Shift+F)** 은 파일을 SFTP로 하나씩 받아야 해서 느립니다. 대신 **서버에서 텍스트 검색** 을 쓰세요.
- 폴더 목록은 항상 서버에서 읽으므로 **탐색기 새로 고침** 을 누르면 지금 상태가 보입니다. 탐색기 반응을 빠르게 하려고 목록과 함께 받은 파일 정보는 3초 동안 다시 씁니다 (`dari.sftp.cacheSeconds`). 에디터에 열린 파일은 항상 서버에서 확인합니다.
- SFTP가 없는 서버(일부 Dropbear 기반 장비)에서는 셸 명령(`stat`, `cat`, `mv`)으로 파일을 읽고 저장합니다. `stat -c` 가 되는 POSIX 셸(GNU 또는 BusyBox)이 필요하고, 큰 폴더는 느립니다. 이 방식을 쓰면 알림으로 알려 줍니다.
- 서버 쪽 변경 감지는 주기적인 확인입니다 (기본 5초, `dari.sftp.watchInterval`). 열린 파일, 열린 원격 폴더, 그리고 탐색기에서 최근에 펼친 하위 폴더를 최대 40개까지 확인합니다 (`files.watcherExclude` 로 뺀 것, 예: `.git/objects` 는 제외). 그 밖의 폴더 변경은 펼치거나 **탐색기 새로 고침** 을 누르면 반영됩니다.
- 창을 다시 로드하면 SSH 터미널은 닫힙니다 (다시 열기를 제안하고, 원격 폴더는 다시 열 때 자동 연결).
- 빠른 연결 호스트는 창을 다시 로드하면 목록에서 사라집니다.
- 웹 VS Code(vscode.dev)에서는 동작하지 않습니다(TCP 연결 불가).
- 아직 지원하지 않음: 인증이 필요한 프록시.
- `~/.ssh/config` 는 `Include` 까지 읽지만 `Match` 블록 조건은 일부만 반영됩니다.

## 언어

UI는 VS Code 표시 언어를 따릅니다. 한국어로 쓰려면 "Korean Language Pack for Visual Studio Code"를 설치한 뒤 "Configure Display Language"에서 한국어를 선택하세요.

## 개발

버전마다 저장소의 **Releases** 페이지에 `.vsix` 가 올라갑니다 (설치: 확장 보기 → `…` → **VSIX에서 설치…**, 또는 `code --install-extension dari-ssh-<버전>.vsix`).

```bash
npm install
npm run build        # dist/extension.js
npm test             # 단위 + 통합 테스트 (내장 SSH/SFTP 테스트 서버, Docker 불필요)
npm run test:e2e     # 설치된 VS Code에서 확장을 띄워 E2E 테스트
npm run package      # .vsix 생성
```

커밋 메시지는 영어 [Conventional Commits](https://www.conventionalcommits.org/) 형식을 따릅니다. 처음 한 번 `npm run hooks:install` 로 커밋 검사 훅을 켜 주세요. 자세한 규칙은 [CONTRIBUTING.md](CONTRIBUTING.md)에 있습니다.

설계 문서: [Tabby 코드 분석](docs/tabby-analysis.md) · [설정 변환](docs/settings-mapping.md) · [개발 목록](docs/development-backlog.md) · [수동 테스트 목록](docs/manual-test-checklist.md)

VS Code에서 이 폴더를 열고 F5(Run Extension)로 개발용 창을 띄울 수 있습니다.
원격 측정(telemetry)은 수집하지 않습니다.

## 지원

- 버그와 기능 제안: [GitHub Issues](https://github.com/hyeonpark0/Dari-SSH/issues) (양식이 재현에 필요한 내용을 묻습니다. **SSH: 진단 정보 복사** 는 비밀 없이 버전과 설정을 모아 줍니다)
- 보안 문제: 공개 이슈가 아니라 [SECURITY.md](SECURITY.md) 에 적힌 대로 비공개로
- 자세한 내용은 [SUPPORT.md](SUPPORT.md). Dari SSH 가 도움이 됐다면 GitHub ⭐ 나 [마켓플레이스](https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh) 리뷰가 다른 사람이 찾는 데 도움이 됩니다.

## 후원

Dari SSH 는 무료 오픈소스이고, 더 편리한 도구를 만드는 걸 좋아하는 한국 개발자가 만들고 있습니다.
도움이 됐다면 **[GitHub Sponsors](https://github.com/sponsors/hyeonpark0)** 에서 개발을 응원할 수 있습니다 — 커피 한 잔의 일회성 후원도 큰 힘이 됩니다. ☕
후원은 테스트 서버 비용과 새 기능, 버그 수정, 이슈 답변에 쓸 시간을 꾸준히 마련하는 데 쓰입니다.

<a href="https://github.com/sponsors/hyeonpark0"><img src="https://img.shields.io/badge/Sponsor-%E2%9D%A4-EA4AAA?logo=githubsponsors" alt="GitHub 에서 Dari SSH 후원하기"></a>

## 기여와 보안

이슈와 풀 리퀘스트를 환영합니다. [CONTRIBUTING.md](CONTRIBUTING.md) 와 [행동 강령](CODE_OF_CONDUCT.md) 을 봐 주세요. 보안 문제는 [SECURITY.md](SECURITY.md) 에 적힌 대로 비공개로 알려 주세요.

## 라이선스

코드는 MIT 라이선스입니다 ([LICENSE](LICENSE)). 함께 들어 있는 라이브러리는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 에 있습니다. "Dari SSH", "K-OpenSource" 이름과 로고는 라이선스에 포함되지 않습니다: 포크는 환영하지만, 사용자가 구분할 수 있도록 다른 이름과 아이콘을 써 주세요.
