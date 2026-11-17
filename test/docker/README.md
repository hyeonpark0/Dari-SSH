# Docker OpenSSH 테스트 (TEST-13)

실제 OpenSSH 서버로 점프 호스트를 시험합니다. 확장 패키지에는 들어가지 않습니다.

```
내 PC ──2232──▶ dari-bastion ──(Docker 내부망)──▶ dari-target  (이름: target)
       ──2234──▶ dari-bastion-nofwd  (AllowTcpForwarding no)
       ──2233──▶ dari-target  (직접 접속용, 점프 호스트 기준으로는 틀린 주소)
```

계정: `subroot` / 비밀번호 `testpass`, 또는 실행 시 넣은 공개 키.

## 실행 (Git Bash)

```bash
cd test/docker
docker build -t dari-openssh:test .
K=/tmp/dari-docker; mkdir -p $K; ssh-keygen -q -t ed25519 -N '' -f $K/id_test
PUB=$(cat $K/id_test.pub)
docker network create dari-net
docker run -d --name dari-target --network dari-net --network-alias target -p 127.0.0.1:2233:22 -e AUTHORIZED_KEY="$PUB" dari-openssh:test
docker run -d --name dari-bastion --network dari-net -p 127.0.0.1:2232:22 -e AUTHORIZED_KEY="$PUB" dari-openssh:test
docker run -d --name dari-bastion-nofwd --network dari-net -p 127.0.0.1:2234:22 -e AUTHORIZED_KEY="$PUB" dari-openssh:test -o AllowTcpForwarding=no
# 시나리오 10: SFTP 없는 서버
docker run -d --name dari-nosftp --network dari-net -p 127.0.0.1:2235:22 -e AUTHORIZED_KEY="$PUB" dari-openssh:test
sleep 2 && docker exec dari-nosftp sh -c "sed -i '/^Subsystem/d' /etc/ssh/sshd_config && pkill -HUP sshd"
# 시나리오 15: 이 PC 의 Docker 소켓 연결, subroot 는 소켓 권한 없음, docker 만 비밀번호 없는 sudo
# (sudoers.d 는 이름 순서로 읽고 나중 규칙이 이기므로 zz- 로 시작)
MSYS_NO_PATHCONV=1 docker run -d --name dari-dockerhost -p 127.0.0.1:2236:22 -v /var/run/docker.sock:/var/run/docker.sock -e AUTHORIZED_KEY="$PUB" dari-openssh:test
sleep 2 && docker exec dari-dockerhost sh -c "echo 'subroot ALL=(root) NOPASSWD: /usr/bin/docker' > /etc/sudoers.d/zz-docker && chmod 440 /etc/sudoers.d/zz-docker"
cd ../.. && npm run test:compile && node out/test/docker/jumpDocker.js "$(cygpath -w $K/id_test)"
# 일부만: DARI_DOCKER_ONLY=14,15 node out/test/docker/jumpDocker.js ...
# 시나리오 16~22: systemd 가 PID 1 인 Debian (Dockerfile.systemd). ops = systemctl·journalctl 만 비밀번호 없는 sudo,
# subroot = sudo 에 비밀번호 필요. 비밀번호는 둘 다 testpass
docker build -t sshtool-systemd -f test/docker/Dockerfile.systemd test/docker
MSYS_NO_PATHCONV=1 docker run -d --name sshtool-systemd --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw -p 127.0.0.1:2237:22 sshtool-systemd
DARI_DOCKER_ONLY=16,17,18,19,20,21,22 node out/test/docker/jumpDocker.js
# 시나리오 35: ZModem (sz/rz) — 이미지 zmodem-debian:test 가 없으면 sshtool-systemd + lrzsz 로 빌드, 컨테이너는 알아서 띄우고 지움
npm run test:zmodem
```

## 시나리오와 결과 (2026-11-14, 0.2.2)

| # | 시나리오 | 확장 결과 | OpenSSH `ssh -J` |
|---|---|---|---|
| 1 | bastion(비밀번호) → `target` | 성공 (셸, SFTP 목록·저장) | 성공 |
| 2 | bastion(키) → `target` | 성공 | — |
| 3 | 대상 주소를 내 PC 기준 `127.0.0.1:2233` 으로 | 즉시 실패: Connection refused + 안내 | 즉시 실패 `stdio forwarding failed` |
| 4 | 응답 없는 주소 `10.255.255.1` | readyTimeout 후 실패 + 방화벽 안내 | ConnectTimeout 후 실패 |
| 5 | bastion `AllowTcpForwarding no` | 즉시 실패: 포워딩 거부 + sshd 설정 안내 | — |
| 6 | SOCKS5 프록시 (`ssh -D` 포트를 두 번째 인자로) | 성공 | — |
| 7 | (0.5.0) 서버 검색 `grep`/`find` (BusyBox), `id` 로 읽기 전용 판단 | 성공 | — |
| 8 | (0.8.0) 실제 `sudo` 프롬프트 감지 후 비밀번호 입력 (이미지에 sudo 포함, 이전 이미지는 다시 빌드) | 성공 | — |
| 9 | (0.10.0) X11 포워딩: 서버 `xdpyinfo` → 이 PC의 가짜 X 서버, 쿠키 교체 (이미지에 xauth·xdpyinfo, `X11Forwarding yes`) | 성공 | — |
| 10 | (0.11.0) SFTP 없는 서버(`Subsystem` 줄 삭제) → 셸 명령으로 쓰기·읽기·권한·목록·이름 바꾸기 | 성공 | `ssh -s sftp`: subsystem request failed |
| 11 | (0.14.0) `docker restart dari-target` → 끊김 즉시 감지·다시 연결, `docker pause` (응답 없음) → keepalive(1초×3)로 3.9초에 감지·다시 연결 | 성공 | — |
| 12 | (0.15.0) 키 로그인 설정: 비밀번호 로그인으로 `authorized_keys` 등록(두 번 해도 중복 없음, 700/600) → 새 키(암호 있음)만으로 로그인 | 성공 | — |
| 13 | (0.20.0) 서버 상태: 실제 BusyBox `/proc`·`df` 를 `sh -s` 로 두 번 읽음, 백그라운드 바쁜 루프(`timeout 4 sh -c "while :; do :; done"`)가 CPU 1위로 약 100%, Docker 의 /etc/hosts 같은 바인드 마운트는 한 번만 | 성공 | — |
| 14 | (0.23.0) 로그 따라가기: BusyBox `tail -F` 를 PTY 있는 exec 로, `-n 1` → 마지막 줄만, 추가한 줄 바로 도착, Ctrl+C·채널 닫기 뒤 서버에 tail 프로세스 0개 | 성공 | — |
| 15 | (0.24.0) Docker 컨테이너: 실제 docker (이 PC 의 소켓), 계정에 소켓 권한이 없어 `docker` 실패(permission) → `sudo -n docker` 로 자동 전환, 목록에 실행 중인 데모 컨테이너, `docker logs -f` 를 PTY 있는 exec 로 따라가기 → Ctrl+C 뒤 서버에 docker logs 0개, 재시작 후 StartedAt 바뀜 | 성공 | — |
| 16 | (0.25.0) systemd 서비스: Debian 12 + 실제 systemd 252 (PID 1), root 아닌 ops 계정 → 목록(실패 먼저, disabled 포함)·상태·유닛 파일, `journalctl -f` 를 PTY 있는 exec 로 → Ctrl+C 뒤 journalctl 0개, 그냥 `systemctl restart` 는 Access denied → `sudo -n` 으로 재시작 (MainPID 바뀜), enable/disable | 성공 | — |
| 17 | (0.25.0) sudo 에 비밀번호가 필요한 계정: `sudo -n systemctl` 실패를 "password" 로 구분 (→ 터미널에서 실행 제안), 저널은 journalctl 의 권한 안내 | 성공 | — |
| 18 | (0.26.0) 열린 포트: 실제 `/proc/net/tcp` (root 아닌 ops) → 내 perl 리스너(127.0.0.1:3000)는 프로그램 이름까지, root 의 sshd(0.0.0.0·::22)는 소유자만 → 3000 을 이 PC 로 포워딩해서 응답 받음 | 성공 | — |
| 19 | (0.27.0) 디스크 사용량: BusyBox du (dari-target, 2233) 와 GNU du (sshtool-systemd) 각각 → 큰 것 먼저·폴더 구분·df, 큰 폴더 `rm -rf` 후 다시 측정, root 아닌 계정의 /root 는 "읽지 못한 폴더 1개" | 성공 | — |
| 20 | (0.28.0) 프로세스: BusyBox (dari-target) 와 GNU (sshtool-systemd) 각각 → `/proc` 목록 (내 프로세스는 내 uid), 시작 시각이 다르면 kill 안 함(3), sleep SIGTERM → 0, `trap "" TERM` 루프 → 5 → SIGKILL → 0, root 의 sshd 는 `sudo -n` 실패(password)로 그대로 | 성공 | — |
| 21 | (0.29.0) crontab: Debian cron (sshtool-systemd 에 cron 추가, 이미지 다시 빌드), root 아닌 ops → "no crontab" → `crontab -` 설치·그대로 읽힘 → 계산한 다음 실행 시각에 실제 cron 이 실행 (최대 1분), `0 25 * * *` 는 crontab 도 거부·기존 그대로 | 성공 | — |
| 22 | (0.29.0) crontab, Alpine BusyBox 일반 계정 → "must be suid" (확장의 안내 문구 대상) | 성공 | — |
| 23 | (0.30.0) 패키지 업데이트 (`npm run test:updates`, SSH 없이 `docker run -i … sh -s`): 오래된 릴리스를 root 로 목록만 새로 받은 뒤 일반 계정으로 스크립트 → Debian 12.0 apt 47개 (보안 9, 재부팅 필요 표시), Alpine 3.20.0 apk 10개, Rocky 9.0 dnf 125개 (보안 75), openSUSE Tumbleweed zypper 1개, Arch pacman 23개 | 성공 | — |
| 24 | (0.31.0) 로그인 기록 (`npm run test:logins`, 자체 컨테이너 loginhist-debian:2260 · loginhist-alpine:2261, 끝나면 지움): 틀린 비밀번호·없는 사용자로 SSH 6번 + 터미널 세션 하나 → Debian 12 (systemd 252) ops (sudo 는 journalctl 만) → who 에 ops (내 주소), last 에 접속 중·reboot, 저널을 `sudo -n` 으로 → 172.17.0.1 에서 6번 (admin×2, ops×2, oracle, root); subroot (sudo 비밀번호 필요) → 실패 기록 "읽을 수 없음" (journal, /var/log/btmp — a password is required); Alpine (BusyBox syslogd) → /var/log/messages 에서 6번, wtmp 없음 → "기록 없음" | 성공 | — |
| 25 | (0.32.0) 최근 오류 로그 (`npm run test:errors`, 자체 컨테이너 errlog-debian:2270 · errlog-alpine:2271, 끝나면 지움): SSH 로 `logger` (user.err 2번, daemon.crit 1번, user.warning 1번) + `systemd-run` 으로 stderr 에 `<3>`·`<2>` 를 쓰고 실패하는 유닛 → Debian 12 (systemd 252) ops (sudo 는 journalctl 만) → 저널을 `sudo -n` 으로: errlog-demo.service 3번 (유닛, crit, 마지막 "giving up"), errlog-app 2번 (ssh.service 가 아니라 프로그램 이름으로), backupd, sshd (pam_env), 커널 (저널), 경고는 없음; 1시간 범위; subroot (sudo 비밀번호 필요) → 시스템 로그 "읽을 수 없음" (journal — a password is required), 커널은 dmesg; Alpine (BusyBox syslogd) → /var/log/messages 심각도로 errlog-app 2번·backupd crit·태그 없는 local0.err, dmesg 는 "Operation not permitted" | 성공 | — |
| 26 | (0.32.0) TLS 인증서 (`npm run test:certs`, 자체 이미지 certs-nginx:test = `Dockerfile.certs` (nginx:1.27-alpine + openssh·sudo·openssl, 없으면 빌드), 컨테이너 certs-nginx:2280, 끝나면 지움): 시작 때 openssl 로 CA·10일·1년 자체 서명 EC·만료(2025-02-01)·Let's Encrypt 형태(root 700) 인증서 → nginx 443 (SNI 두 사이트)·8443·127.0.0.1:9443. ops (sudo 는 cat·ls 만) → 포트 5개를 SSH direct-tcpip 로, TLS 443·8443·9443, SNI 로 만료 인증서, Let's Encrypt cert.pem 을 `sudo -n` 으로, 만료·9일 경고·자체 서명, 파일과 포트 합침; subroot (sudo 비밀번호 필요, AllowTcpForwarding no) → 서버의 `openssl s_client` 로 같은 4개, Let's Encrypt 읽을 수 없음 (a password is required); openssl 을 지우면 → 포트는 건너뜀 (설치 안 함), 파일 3개 | 성공 | — |
| 27 | (0.32.0) 방화벽 (`npm run test:firewall`, 이미지 firewall-debian:test (Debian 12 + ufw·nftables·iptables) · firewall-rocky:test (Rocky 9 + firewalld, systemd 없이 D-Bus) 를 직접 빌드, 컨테이너 firewall-ufw·rocky·nft·ipt·none 은 `--cap-add NET_ADMIN`, 2290~2294, 끝나면 지움; 이미지는 `docker rmi firewall-debian:test firewall-rocky:test` 로 정리): 각 컨테이너에 root 로 방화벽을 설정하고 막힌 두 번째 sshd 를 8080 에 → SSH 로 ops (방화벽 명령만 비밀번호 없는 sudo): ufw 0.36.2 → `sudo -n` 으로 기본 deny·규칙 7개·[blocked 8080, unused 443]; firewalld 1.3.4 → 영역 public, [blocked 8080, unused 80·443·9090(cockpit)]; nftables (inet filter, policy drop) → [blocked 8080, unused 80·443]; iptables (nf_tables, nft 에 보이는 iptables-nft 표는 nftables 로 치지 않음) → 같은 결과; 설정 없음 → "켜진 방화벽 없음". subroot (sudo 비밀번호 필요) → 다섯 곳 모두 "root 필요 (password)", ufw 는 ufw.conf 로 켜짐 확인. root (docker exec) → sudo 없이 같은 규칙 수 | 성공 | — |
| 28 | (0.32.0) 네트워크 (`npm run test:network`, 자체 컨테이너 netinfo-debian:2310 · netinfo-alpine:2311 · netinfo-full:2312, 기본 브리지 + IPv6 사용자 네트워크 netinfo-net, 끝나면 지움; netinfo-full 이미지는 `Dockerfile.netinfo` 로 없으면 빌드): 보고서 — Debian 12 slim (ip·ifconfig 없음) → /sys·fib_trie·/proc/net/route 로 eth0 (SSH 인터페이스 표시)·eth1 (172.29.10.x/24, fd00:dada::/64)·lo, IPv4·IPv6 기본 게이트웨이; Alpine → BusyBox `ip -o`; Debian + iproute2·systemd-resolved → `ip -j`, resolv.conf 를 스텁으로 바꾸면 127.0.0.53 과 실제 상위 서버. 연결 시험 — Debian bash /dev/tcp: 이름·IPv6 주소로 sshd 연결됨, 닫힌 포트 거부, 10.255.255.1 3초 뒤 응답 없음 (`timeout` 을 숨겨도 감시 타이머로 3초, 채널도 바로 닫힘), nosuch.invalid 모르는 이름 (getent); Alpine BusyBox nc -z 같은 네 가지; netinfo-full curl: sshd 에 http → 연결됨 (HTTP/0.9 오류), 닫힌 포트 거부, 응답 없음 | 성공 | — |
| 29 | (0.33.0) systemd 타이머 (`npm run test:timers`, 자체 컨테이너 timers-debian:2321 = sshtool-systemd, 끝나면 지움): root 로 테스트 타이머를 씀 (dari-backup 매분 Persistent, dari-broken OnBootSec 1min + OnUnitActiveSec 10min 이고 서비스는 종료 3, dari-spare disabled) → SSH 로 ops (sudo 는 systemctl·journalctl 만): 그냥 systemctl 로 목록 9개 (Debian 기본 apt-daily·dpkg-db-backup·e2scrub_all·fstrim·systemd-tmpfiles-clean 포함), 실패한 dari-broken 이 맨 앞 (exit-code 3), 일정 `OnCalendar=*-*-* *:*:00`·`OnBootSec=15min, OnUnitActiveSec=1d`, 로드 안 된 dari-spare 는 disabled·다음 없음; 지금 실행: 그냥 systemctl 은 Access denied → `sudo -n` 은 종료 0, 다음 목록에서 마지막 실행 시각이 바뀜; `sudo -n` 으로 타이머 중지 (inactive, 다음 없음)·시작·사용 안 함·사용 — 매번 다음 목록에 반영; 서비스 상태 (status=3)·타이머+서비스 유닛 파일; 저널을 PTY 로 따라가서 "backup ran" → Ctrl+C 뒤 journalctl 0개. subroot (sudo 비밀번호 필요) → 그냥 목록은 됨, `sudo -n` 목록은 failed (a password is required), 변경은 "password" | 성공 | — |
| 30 | (0.33.0) 사용자 계정 (`npm run test:accounts`, 자체 컨테이너 accounts-debian:2330 · accounts-alpine:2331, 끝나면 지움): root 로 계정 추가 — Debian: alice (sudo 그룹), locked (usermod -L), keyed (키 2개, 비밀번호 없음, User_Alias TEAM 의 apt 규칙), expired (chage -d 0), gone (usermod -e 1), postgres (bash 시스템 계정), admin2 (NOPASSWD: ALL), sudo 가 무시하는 old.bak; Alpine: bob (wheel + %wheel 규칙), carol (passwd -l), subroot 키 → alice 터미널 로그인 뒤 SSH 로 스크립트: ops (sudo 는 systemctl·journalctl 만) → 사람 9명·postgres 는 로그인 셸 있는 시스템 계정, ops 권한은 `sudo -n -l`, alice 는 sudo 그룹 추정·lastlog 마지막 로그인, ops 키 1개, keyed 키 읽을 수 없음; subroot (sudo 비밀번호 필요) → shadow·sudoers 모름 (a password is required); admin2 → `sudo -n` 으로 locked=잠김·keyed=비밀번호 없음·expired=변경 필요·gone=계정 만료, sudo 가능 7명, keyed 규칙은 team 의 apt 하나 (old.bak 무시), keyed 키 2개 지문; Alpine bob → 사람 4명, wheel 추정, lastlog·wtmp 없음, BusyBox 도구; Alpine root (docker exec) → carol 잠김, bob 은 %wheel 규칙, subroot 키 1개. 전후 passwd·shadow·group·sudoers·authorized_keys 체크섬 같음 | 성공 | — |
| 31 | (0.33.0) 폴더를 압축해서 주고받기 (`npm run test:tar`, 자체 컨테이너 tarxfer-debian:2350 (sshtool-systemd, GNU tar 1.34, ops) · tarxfer-alpine:2351 (dari-openssh:test, BusyBox 1.36 tar, subroot), 둘 다 `--tmpfs /mnt/small:size=1m`, 끝나면 지움): 이 PC 의 작은 파일 2001개 (+ 261자 경로) 를 tar+gzip 으로 올림 → 서버 md5 모두 같음; 서버에서 run.sh 755·secret 600·private 750·심볼릭 링크 2개·node_modules 추가 → `--exclude=node_modules` 로 내려받아 풀기 → md5 같음, node_modules 없음, 링크 2개 (이 PC 는 권한이 없어 "만들지 못함" 목록); .tar.gz 로 저장 → 실제 tar 가 쓴 헤더에서 755·600·750·링크 대상·긴 경로 읽힘 → 그 압축을 그대로 다시 서버로 → `stat` 목록 (경로·종류·링크 대상·권한·크기) 2092줄 원본과 같음 (Alpine 은 setgid 홈 아래 mkdir 이 물려받은 setgid 비트만 다름); 1 MB tmpfs 에 3 MB → remoteDiskFull (GNU "Wrote only 5120 of 10240 bytes", BusyBox "No space left on device"), /root·/etc 아래 → permission, PATH 를 비우면 probe 가 tar 없음. 시간 (파일 2001개, SFTP 는 VS Code 복사처럼 16개 동시): 바로 연결 — 올리기 tar 355 ms / SFTP 1140 ms (GNU), 318 / 869 ms (BusyBox), 내려받기 467 / 1058 ms, 480 / 939 ms; 이 PC 의 지연 프록시로 왕복 20 ms — 올리기 435 ms / 11.8 s (27배), 404 ms / 11.8 s (29배), 내려받기 514 ms / 8.6 s (17배), 528 ms / 8.6 s (16배) | 성공 | — |
| 32 | (0.33.0) 호스트 간 비교 (`npm run test:hostdiff`, 자체 컨테이너 hostdiff-debian:2360 (sshtool-systemd) · hostdiff-alpine:2361 · hostdiff-alpine2:2362 (dari-openssh:test), 끝나면 지움): root 로 `/srv/app` 에 조금 다른 설정 트리 (공백 있는 이름, 심볼릭 링크, root 600 파일, `.git`, 4단계 폴더) → 일반 계정 (ops / subroot) 으로 확장의 스크립트: Debian 은 GNU `find -printf`, Alpine 은 BusyBox `find -exec stat -c` → 바뀜 [bigger.conf 크기, nginx.conf 내용 (sha256sum), sites-enabled/default 링크 대상], 한쪽에만 [only-debian.txt] · [only-alpine.txt], secret.conf 는 "읽을 수 없음", `.git` 제외, 크기·시각이 같은 파일은 해시 없이 같음; 깊이 3 → 깊은 폴더 표시; 같은 트리 (Debian ↔ Alpine2) 를 sha256sum·md5sum·cksum 으로 모두 해시 → GNU·BusyBox 값이 같아 바뀜 0; nginx.conf 를 세 호스트에서 → [debian, alpine2] / [alpine] 두 묶음, 없는 파일은 세 곳 모두 "없음" | 성공 | — |
| 33 | (0.34.0) 호스트 현황 한눈에 보기 (`npm run test:fleet`, 자체 컨테이너 fleet-debian:2370 (sshtool-systemd) · fleet-alpine:2371 (dari-openssh:test) · fleet-rocky:2372 (firewall-rocky:test, `npm run test:firewall` 이 만든 이미지 — 없으면 건너뜀), 끝나면 지움; 2373 은 닫힌 포트, 응답하지 않는 TCP 서버는 이 PC 에): root 로 Debian 에 `/var/run/reboot-required` + 패키지 2개 → 확장의 `readHost` 를 실제 ConnectionManager 로 6개 호스트에 (동시 5개, 3.0초): Debian 12 ops → systemd, 실패 유닛 [dari-broken.service], 재부팅 필요 [linux-image-6.1.0-99-amd64, libc6], GNU date 나노초, 시계 0초 → 경고; Alpine subroot → BusyBox (`date +%s.%N` 이 "1794801231." → 초 단위), PID 1 sshd → systemd 없음·실패 유닛 "-"·재부팅 아님 → 정상; Rocky 9.3 ops → rpm 에 커널 패키지 없음 → 재부팅 아님 (거짓 경고 없음); 틀린 비밀번호 → 인증 실패, 닫힌 포트 → 연결 안 됨 (ECONNREFUSED), 배너를 보내지 않는 서버 → 시간 초과 (3초); 순서 = 실패 3개, Debian (경고), 나머지; 전후 /tmp·홈 목록 같음 | 성공 | — |
| 34 | (0.34.0) authorized_keys 관리 (`npm run test:authkeys`, 자체 컨테이너 authkeys-debian:2370 (sshtool-systemd) · authkeys-alpine:2371 (dari-openssh:test), 끝나면 지움): Debian ops (비밀번호 로그인, sudo 는 systemctl·journalctl 만) → 두 파일 없음, sshd 비밀번호 로그인 yes → 키 추가: `~/.ssh` 700·파일 600 ops, 임시 파일 안 남음, 그 키로 로그인 → 이 연결의 키로 표시 (publickey) → root 가 640·그룹 devs 로 바꾼 뒤 `from="…,172.16.0.0/12,…",no-pty` 키 추가 → 640 ops devs 유지, 백업도 640, 그 키로 로그인 (from 통과), 지문이 서버 `ssh-keygen -lf` 와 같음; root 가 한 줄 추가한 뒤 쓰기 → changed (root 의 줄 그대로) → 다시 읽고 지우기 → 지운 키 로그인 거부, ~/.ssh 에 authorized_keys·.dari-bak 만; authorized_keys2 가 심볼릭 링크 → symlink, root 소유 666 → owner 0, 644 → readonly (내용 그대로). keyed 의 파일 (주석·빈 줄·`command="echo \"hi, there\""` 옵션·잘린 키·CRLF 줄·authorized_keys2 의 ECDSA 521): alice (NOPASSWD: ALL) → `sudo -n`, 보기 전용, 줄 종류 그대로, 지문 4개 ssh-keygen 과 같음; ops·subroot → password (a password is required), 없는 계정 → 오류. `sshd_config.d/10-dari.conf` 에 PasswordAuthentication·KbdInteractiveAuthentication no → 읽은 값 no (`sshd -T` 와 같음), 쓰는 마지막 키 지우기 거부, 비밀번호로 접속한 연결이면 허용. Alpine subroot (BusyBox) → 키 추가·로그인, `sha256sum` 을 치우면 cksum (이 PC 에서 계산한 값과 같음) 으로 쓰고 바뀐 파일도 감지, 지문 같음, 600. Git for Windows 의 ssh-agent 에 키 2개 (첫 번째는 서버에 없음) → 에이전트 로그인, 서버가 받아들인 키가 표시됨 | 성공 | — |
| 35 | (0.35.0) 터미널의 ZModem `sz`/`rz` (`npm run test:zmodem`, 자체 이미지 zmodem-debian:test = sshtool-systemd + lrzsz (없으면 빌드 — 시험용 이미지에만 설치, 확장은 서버에 설치하지 않음), 컨테이너 zmodem-debian:2395 · zmodem-alpine:2396 (dari-openssh:test, lrzsz 없음), 끝나면 지움; 이미지는 `docker rmi zmodem-debian:test` 로 정리): PTY 셸 (bash, ops) 의 출력을 확장의 pty 처럼 `ZmodemDetector` → `ZmodemReceiver`/`ZmodemSender` 로. lrzsz 0.12.21rc → 확장이 입력하는 `sz -- 'big.bin' 'every.bin' '한글 이름.txt' 'empty.txt'` (5 MB 무작위, 0~255 바이트 16 KB, 한글·공백 이름, 빈 파일) → sha256 모두 같음 0.9 초, 터미널에 제어 바이트 없음, 셸 다시 됨; `rz` 로 3 MB + 한글 이름 + 서버에 이미 있는 exists.txt → 둘은 sha256 같음, exists.txt 는 rz 가 ZSKIP (내용 "old" 그대로); 파일 고르는 데 15초 → 오래된 ZRINIT 대신 rz 의 다음 ZRINIT 을 기다렸다 보내서 성공; 60 MB `sz` 도중 취소 → 0.9 초 뒤 끝, 서버의 sz 0개, 터미널에는 프롬프트만 (오는 중이던 데이터 안 보임); 60 MB `rz` 도중 취소 → 서버의 rz 0개 (rz 가 부분 파일을 남김), 셸 다시 됨; `sz -- no-such-file` → sz 가 ZRQINIT 와 중단을 함께 보냄 → ZRINIT 을 셸에 보내지 않고 끝 (처음에는 셸에 `**…0100000023be50: command not found` 가 나와서 고침), 터미널에 "sz: cannot open no-such-file: No such file or directory"; 20 MB rz 0.80 초 (25 MB/s) · sz 0.41 초 (48 MB/s); Alpine (lrzsz 없음) → `-sh: sz: not found` / `rz: not found`, 세션 없음 | 성공 | — |
| 36 | (0.35.0) Docker Compose 프로젝트 (`npm run test:compose`, 이미지 compose36-sshd:test = `Dockerfile.compose` (dari-openssh:test + docker-cli-compose 2.27, 둘 다 없으면 빌드), 컨테이너 compose36-v2:2460 · compose36-v1:2461 (`COMPOSE_MODE=v1` → 플러그인을 `/usr/local/bin/docker-compose` 로 옮김), 둘 다 이 PC 의 Docker 소켓 마운트, 끝나면 지움; 이미지는 `docker rmi compose36-sshd:test` 로 정리): ops 는 소켓 그룹 (Docker Desktop 은 root:root 라 root 그룹), subroot 는 소켓 권한 없고 sudo 는 `/usr/bin/docker` 만. root 가 "/srv/my demo" 에 compose.yaml + compose.override.yaml 로 compose36demo (web healthcheck 실패, once 끝남, worker 2개, 볼륨 data), compose36-v1 에서 docker-compose 로 compose36legacy → 확장의 스크립트·파서·명령을 SSH 로: ops 목록 → `docker compose`, 3/4 실행·unhealthy 1·서비스 [once, web, worker]·파일 두 개 (공백 있는 경로); subroot → permission → `sudo -n docker` 로 같은 목록; ps (`ps -a`, 끝난 once 포함); subroot 가 `sudo -n docker compose restart` → StartedAt 바뀜; `logs -f --tail 200` 을 PTY 로 → tick 도착, 채널을 닫으면 서버에 logs 프로세스 0개; down → 컨테이너 0개, 볼륨 그대로, 목록에서 사라짐 → 예전 라벨로 up -d → 4개, 같은 볼륨; pull; compose36-v1 ops → `docker-compose` 로 ps, down -v → 볼륨 삭제; subroot → `sudo -n docker-compose` 는 "a password is required" (허용 안 된 명령에도 sudo 가 이렇게 답함 → password 로 분류); compose 명령을 모두 치우면 tool 없음 (읽기 전용), 목록은 그대로; 잘못된 프로젝트 이름은 셸에 안 감; 전후 apk 목록·명령 폴더 같음. 같은 Docker 의 다른 compose 프로젝트는 목록에만 보이고 건드리지 않음. `DARI_COMPOSE_DUMP=1` 이면 목록 원문 출력 (단위 테스트 `compose.data.ts`) | 성공 | — |
| 37 | (0.35.0) 웹 서버 (`npm run test:webserver`, 자체 이미지 webserver-debian:test = `Dockerfile.webserver` (sshtool-systemd + nginx·apache2·ssl-cert, Apache 8080, mod_proxy) · webserver-rocky:test = `Dockerfile.webserver-rocky` (Rocky 9 + httpd·mod_ssl·nginx, systemd 없음), 없으면 빌드, 컨테이너 webserver-debian:2385 · webserver-rocky:2386, 끝나면 지움; 이미지는 `docker rmi webserver-debian:test webserver-rocky:test` 로 정리): root 로 사이트 설정 (nginx app.example.test 80+443 (snakeoil, proxy_pass 2개)·꺼진 static.example.test·conf.d/status.conf, Apache blog.conf (ServerAlias 줄 이음, `${APACHE_LOG_DIR}`, ProxyPass 2개)) → SSH 로 확장의 스크립트. Debian 12 ops (sudo 는 웹 서버 도구·systemctl·tail·ln·rm 만) → `nginx -T`·`apache2ctl -S` 를 `sudo -n` 으로, nginx 사이트 5개 (include 따라 snippets 의 인증서, 꺼진 static), Apache 3개 (`Listen 443` 은 `<IfModule>` 안이라 메인 서버 없음); static 사용 (링크) → 시험 → `systemctl reload nginx` → MainPID 그대로·8088 열림; conf.d 에 `proxy_pas` 오타 → 목록은 파일에서 (시험 failed), 다시 읽기는 시험에서 멈춤 (`unknown directive "proxy_pas" in …broken.conf:4`), nginx 그대로; mod_ssl 없이 default-ssl 사용 (`a2ensite`) → 시험 실패 (`Invalid command 'SSLEngine'`) → `a2dissite` 로 되돌리고 `systemctl reload apache2`; static 사용 안 함 → 8088 닫힘; root:adm 750 폴더의 blog-access.log → `sudo -n tail -F` 를 PTY 로, 요청 줄 도착, Ctrl+C 뒤 tail 0개, 없는 로그는 missing. subroot (sudo 비밀번호 필요) → nginx 시험 "root 필요" (pid 파일 Permission denied), 사이트 5개는 파일에서, Apache 시험은 계정으로 통과, 다시 읽기 → password, 로그 → denied. Rocky 9 ops → systemd 없음, nginx conf.d (shop + nginx.conf 의 기본 server), httpd 는 mod_ssl 의 localhost.crt 가 없어 시작 못 함 → 시험 failed·다시 읽기 거부 → 인증서를 만들면 `apachectl configtest` 통과·`httpd -k graceful` 이 httpd 를 시작; `nginx -s reload` → 마스터 그대로·워커 새로; root 700 `/var/log/httpd` 의 error_log → sudo 로 "resuming normal operations". 전후 `dpkg-query -W`·`rpm -qa` 같음 (설치 없음) | 성공 | — |
| 38 | (0.37.0) root 권한이 필요한 파일을 sudo 로 (`npm run test:sudofiles`, 자체 컨테이너 sudofiles-debian:2397 (sshtool-systemd) · sudofiles-alpine:2398 (dari-openssh:test), 끝나면 지움): 확장의 `SudoRemoteFs`·`probeSudo` 를 SSH 로 실제 sudo 에. Debian 12 alice (NOPASSWD: ALL) → `sudo -n` 으로 /root/secret.txt (600) 읽기·/root 목록, root:www-data 640 파일을 제자리 덮어쓰기 (소유자·그룹·모드·inode·하드 링크 그대로, 640 inode 링크 2 → 같음), 새 파일 root 644, 임시 파일 없음; subroot (sudo 비밀번호) → password, 틀린 비밀번호 → wrong-password, 맞는 비밀번호로 1 MB 무작위 바이트 쓰기 (39 ms)·읽기 sha256 같음 (서버 sha256sum 도), sudo stat 1회 36 ms, `timestamp_type=global` 로 캐시된 뒤에도 `-k` 로 비밀번호를 읽음, 비밀번호가 든 파일 없음; `requiretty` → tty; ops (sudo 는 systemctl·journalctl 만) → password, 비밀번호를 주면 denied. Alpine (BusyBox sh) subroot 비밀번호로 0~255 바이트 쓰기·읽기, 600 유지. 전후 `dpkg-query -W`·`apk info -v` 같음 | 성공 | — |

## VS Code에서 직접 해 보기

`settings.json`:

```jsonc
"dari.hosts": [
  { "id": "docker-bastion", "name": "docker-bastion", "host": "127.0.0.1", "port": 2232, "user": "subroot" },
  { "id": "docker-target", "name": "docker-target", "host": "target", "user": "subroot", "jumpHost": "docker-bastion" }
]
```

비밀번호는 `testpass`. 두 컨테이너는 같은 이미지라 호스트 키 지문이 같습니다.

## 정리

```bash
docker rm -f dari-target dari-bastion dari-bastion-nofwd dari-nosftp dari-dockerhost dari-demo sshtool-systemd && docker network rm dari-net
```
