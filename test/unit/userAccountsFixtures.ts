/**
 * Output of ACCOUNTS_SCRIPT captured on 2026-11-16 from Docker: sshtool-systemd (Debian 12) and
 * dari-openssh:test (Alpine 3.20, BusyBox 1.36.1) with accounts added at runtime (see
 * test/docker/userAccounts.ts): alice (sudo group), locked (usermod -L), keyed (two authorized
 * keys, no password, in a User_Alias with a sudo rule for apt), expired (chage -d 0), gone
 * (usermod -e 1), postgres (system account with bash), admin2 (NOPASSWD: ALL); on Alpine bob
 * (wheel, %wheel rule) and carol (passwd -l). Over SSH (exec, no terminal) unless noted.
 */

/** Debian 12 as ops: sudo -n only for systemctl / journalctl, shadow and sudoers not readable */
export const DEBIAN_OPS = String.raw`@@dari-accounts 1
@@uid 1001
@@user ops
@@now 1794792650
@@tz +0000
@@uid_min 1000
@@uid_max 60000
@@source getent
@@passwd
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
bin:x:2:2:bin:/bin:/usr/sbin/nologin
sys:x:3:3:sys:/dev:/usr/sbin/nologin
sync:x:4:65534:sync:/bin:/bin/sync
games:x:5:60:games:/usr/games:/usr/sbin/nologin
man:x:6:12:man:/var/cache/man:/usr/sbin/nologin
lp:x:7:7:lp:/var/spool/lpd:/usr/sbin/nologin
mail:x:8:8:mail:/var/mail:/usr/sbin/nologin
news:x:9:9:news:/var/spool/news:/usr/sbin/nologin
uucp:x:10:10:uucp:/var/spool/uucp:/usr/sbin/nologin
proxy:x:13:13:proxy:/bin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
backup:x:34:34:backup:/var/backups:/usr/sbin/nologin
list:x:38:38:Mailing List Manager:/var/list:/usr/sbin/nologin
irc:x:39:39:ircd:/run/ircd:/usr/sbin/nologin
_apt:x:42:65534::/nonexistent:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
systemd-network:x:998:998:systemd Network Management:/:/usr/sbin/nologin
messagebus:x:100:102::/nonexistent:/usr/sbin/nologin
sshd:x:101:65534::/run/sshd:/usr/sbin/nologin
subroot:x:1000:1000::/home/subroot:/bin/bash
ops:x:1001:1001::/home/ops:/bin/bash
alice:x:1002:1002::/home/alice:/bin/bash
locked:x:1003:1003::/home/locked:/bin/bash
keyed:x:1004:1004::/home/keyed:/bin/bash
expired:x:1005:1006::/home/expired:/bin/bash
gone:x:1006:1007::/home/gone:/bin/bash
postgres:x:999:997::/home/postgres:/bin/bash
admin2:x:1007:1008::/home/admin2:/bin/bash
@@local
root
daemon
bin
sys
sync
games
man
lp
mail
news
uucp
proxy
www-data
backup
list
irc
_apt
nobody
systemd-network
messagebus
sshd
subroot
ops
alice
locked
keyed
expired
gone
postgres
admin2
@@group
root:x:0:
daemon:x:1:
bin:x:2:
sys:x:3:
adm:x:4:
tty:x:5:
disk:x:6:
lp:x:7:
mail:x:8:
news:x:9:
uucp:x:10:
man:x:12:
proxy:x:13:
kmem:x:15:
dialout:x:20:
fax:x:21:
voice:x:22:
cdrom:x:24:
floppy:x:25:
tape:x:26:
sudo:x:27:alice
audio:x:29:
dip:x:30:
www-data:x:33:
backup:x:34:
operator:x:37:
list:x:38:
irc:x:39:
src:x:40:
shadow:x:42:
utmp:x:43:
video:x:44:
sasl:x:45:
plugdev:x:46:
staff:x:50:
games:x:60:
users:x:100:
nogroup:x:65534:
crontab:x:101:
systemd-journal:x:999:
systemd-network:x:998:
messagebus:x:102:
_ssh:x:103:
subroot:x:1000:
ops:x:1001:
alice:x:1002:
locked:x:1003:
keyed:x:1004:
devs:x:1005:ops,alice
expired:x:1006:
gone:x:1007:
postgres:x:997:
admin2:x:1008:
@@sudoerr sudo: a password is required
@@access self
@@denied shadow
@@denied sudoers
@@mysudo
Matching Defaults entries for ops on c255b4a91817:
    env_reset, mail_badpass, secure_path=/usr/local/sbin\:/usr/local/bin\:/usr/sbin\:/usr/bin\:/sbin\:/bin, use_pty

User ops may run the following commands on c255b4a91817:
    (root) NOPASSWD: /usr/bin/systemctl, /usr/bin/journalctl
@@lastlog lastlog
@@logins
Username         Port     From                                       Latest
ops              pts/0    172.17.0.1                                Mon Nov 16 01:26:07 +0000 2026
alice            pts/0    172.17.0.1                                Mon Nov 16 01:26:05 +0000 2026
@@last
ops      pts/0        172.17.0.1       Mon Nov 16 01:26:07 2026 - Mon Nov 16 01:26:09 2026  (00:00)
alice    pts/0        172.17.0.1       Mon Nov 16 01:26:05 2026 - Mon Nov 16 01:26:07 2026  (00:00)
reboot   system boot  0.0.0.0          Mon Nov 16 01:24:01 2026   still running

wtmp begins Mon Nov 16 01:24:01 2026
@@keys
root	denied
subroot	0
ops	1
ops	fp	256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)
alice	0
locked	0
keyed	denied
expired	0
gone	0
postgres	0
admin2	0
@@tools useradd usermod chage gpasswd passwd adduser addgroup delgroup
@@end
`

/** Debian 12 as subroot: sudo wants a password */
export const DEBIAN_SUBROOT = String.raw`@@dari-accounts 1
@@uid 1000
@@user subroot
@@now 1794792650
@@tz +0000
@@uid_min 1000
@@uid_max 60000
@@source getent
@@passwd
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
bin:x:2:2:bin:/bin:/usr/sbin/nologin
sys:x:3:3:sys:/dev:/usr/sbin/nologin
sync:x:4:65534:sync:/bin:/bin/sync
games:x:5:60:games:/usr/games:/usr/sbin/nologin
man:x:6:12:man:/var/cache/man:/usr/sbin/nologin
lp:x:7:7:lp:/var/spool/lpd:/usr/sbin/nologin
mail:x:8:8:mail:/var/mail:/usr/sbin/nologin
news:x:9:9:news:/var/spool/news:/usr/sbin/nologin
uucp:x:10:10:uucp:/var/spool/uucp:/usr/sbin/nologin
proxy:x:13:13:proxy:/bin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
backup:x:34:34:backup:/var/backups:/usr/sbin/nologin
list:x:38:38:Mailing List Manager:/var/list:/usr/sbin/nologin
irc:x:39:39:ircd:/run/ircd:/usr/sbin/nologin
_apt:x:42:65534::/nonexistent:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
systemd-network:x:998:998:systemd Network Management:/:/usr/sbin/nologin
messagebus:x:100:102::/nonexistent:/usr/sbin/nologin
sshd:x:101:65534::/run/sshd:/usr/sbin/nologin
subroot:x:1000:1000::/home/subroot:/bin/bash
ops:x:1001:1001::/home/ops:/bin/bash
alice:x:1002:1002::/home/alice:/bin/bash
locked:x:1003:1003::/home/locked:/bin/bash
keyed:x:1004:1004::/home/keyed:/bin/bash
expired:x:1005:1006::/home/expired:/bin/bash
gone:x:1006:1007::/home/gone:/bin/bash
postgres:x:999:997::/home/postgres:/bin/bash
admin2:x:1007:1008::/home/admin2:/bin/bash
@@local
root
daemon
bin
sys
sync
games
man
lp
mail
news
uucp
proxy
www-data
backup
list
irc
_apt
nobody
systemd-network
messagebus
sshd
subroot
ops
alice
locked
keyed
expired
gone
postgres
admin2
@@group
root:x:0:
daemon:x:1:
bin:x:2:
sys:x:3:
adm:x:4:
tty:x:5:
disk:x:6:
lp:x:7:
mail:x:8:
news:x:9:
uucp:x:10:
man:x:12:
proxy:x:13:
kmem:x:15:
dialout:x:20:
fax:x:21:
voice:x:22:
cdrom:x:24:
floppy:x:25:
tape:x:26:
sudo:x:27:alice
audio:x:29:
dip:x:30:
www-data:x:33:
backup:x:34:
operator:x:37:
list:x:38:
irc:x:39:
src:x:40:
shadow:x:42:
utmp:x:43:
video:x:44:
sasl:x:45:
plugdev:x:46:
staff:x:50:
games:x:60:
users:x:100:
nogroup:x:65534:
crontab:x:101:
systemd-journal:x:999:
systemd-network:x:998:
messagebus:x:102:
_ssh:x:103:
subroot:x:1000:
ops:x:1001:
alice:x:1002:
locked:x:1003:
keyed:x:1004:
devs:x:1005:ops,alice
expired:x:1006:
gone:x:1007:
postgres:x:997:
admin2:x:1008:
@@sudoerr sudo: a password is required
@@access self
@@denied shadow
@@denied sudoers
@@mysudo
sudo: a password is required
@@lastlog lastlog
@@logins
Username         Port     From                                       Latest
ops              pts/0    172.17.0.1                                Mon Nov 16 01:26:07 +0000 2026
alice            pts/0    172.17.0.1                                Mon Nov 16 01:26:05 +0000 2026
@@last
ops      pts/0        172.17.0.1       Mon Nov 16 01:26:07 2026 - Mon Nov 16 01:26:09 2026  (00:00)
alice    pts/0        172.17.0.1       Mon Nov 16 01:26:05 2026 - Mon Nov 16 01:26:07 2026  (00:00)
reboot   system boot  0.0.0.0          Mon Nov 16 01:24:01 2026   still running

wtmp begins Mon Nov 16 01:24:01 2026
@@keys
root	denied
subroot	0
ops	denied
alice	0
locked	0
keyed	denied
expired	0
gone	0
postgres	0
admin2	0
@@tools useradd usermod chage gpasswd passwd adduser addgroup delgroup
@@end
`

/** Debian 12 as admin2: NOPASSWD ALL, so shadow, sudoers and every authorized_keys through sudo -n */
export const DEBIAN_ADMIN2 = String.raw`@@dari-accounts 1
@@uid 1007
@@user admin2
@@now 1794792650
@@tz +0000
@@uid_min 1000
@@uid_max 60000
@@source getent
@@passwd
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
bin:x:2:2:bin:/bin:/usr/sbin/nologin
sys:x:3:3:sys:/dev:/usr/sbin/nologin
sync:x:4:65534:sync:/bin:/bin/sync
games:x:5:60:games:/usr/games:/usr/sbin/nologin
man:x:6:12:man:/var/cache/man:/usr/sbin/nologin
lp:x:7:7:lp:/var/spool/lpd:/usr/sbin/nologin
mail:x:8:8:mail:/var/mail:/usr/sbin/nologin
news:x:9:9:news:/var/spool/news:/usr/sbin/nologin
uucp:x:10:10:uucp:/var/spool/uucp:/usr/sbin/nologin
proxy:x:13:13:proxy:/bin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
backup:x:34:34:backup:/var/backups:/usr/sbin/nologin
list:x:38:38:Mailing List Manager:/var/list:/usr/sbin/nologin
irc:x:39:39:ircd:/run/ircd:/usr/sbin/nologin
_apt:x:42:65534::/nonexistent:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
systemd-network:x:998:998:systemd Network Management:/:/usr/sbin/nologin
messagebus:x:100:102::/nonexistent:/usr/sbin/nologin
sshd:x:101:65534::/run/sshd:/usr/sbin/nologin
subroot:x:1000:1000::/home/subroot:/bin/bash
ops:x:1001:1001::/home/ops:/bin/bash
alice:x:1002:1002::/home/alice:/bin/bash
locked:x:1003:1003::/home/locked:/bin/bash
keyed:x:1004:1004::/home/keyed:/bin/bash
expired:x:1005:1006::/home/expired:/bin/bash
gone:x:1006:1007::/home/gone:/bin/bash
postgres:x:999:997::/home/postgres:/bin/bash
admin2:x:1007:1008::/home/admin2:/bin/bash
@@local
root
daemon
bin
sys
sync
games
man
lp
mail
news
uucp
proxy
www-data
backup
list
irc
_apt
nobody
systemd-network
messagebus
sshd
subroot
ops
alice
locked
keyed
expired
gone
postgres
admin2
@@group
root:x:0:
daemon:x:1:
bin:x:2:
sys:x:3:
adm:x:4:
tty:x:5:
disk:x:6:
lp:x:7:
mail:x:8:
news:x:9:
uucp:x:10:
man:x:12:
proxy:x:13:
kmem:x:15:
dialout:x:20:
fax:x:21:
voice:x:22:
cdrom:x:24:
floppy:x:25:
tape:x:26:
sudo:x:27:alice
audio:x:29:
dip:x:30:
www-data:x:33:
backup:x:34:
operator:x:37:
list:x:38:
irc:x:39:
src:x:40:
shadow:x:42:
utmp:x:43:
video:x:44:
sasl:x:45:
plugdev:x:46:
staff:x:50:
games:x:60:
users:x:100:
nogroup:x:65534:
crontab:x:101:
systemd-journal:x:999:
systemd-network:x:998:
messagebus:x:102:
_ssh:x:103:
subroot:x:1000:
ops:x:1001:
alice:x:1002:
locked:x:1003:
keyed:x:1004:
devs:x:1005:ops,alice
expired:x:1006:
gone:x:1007:
postgres:x:997:
admin2:x:1008:
@@access sudo
@@shadow
root:nopassword:20761:0:99999:7::
daemon:nopassword:20761:0:99999:7::
bin:nopassword:20761:0:99999:7::
sys:nopassword:20761:0:99999:7::
sync:nopassword:20761:0:99999:7::
games:nopassword:20761:0:99999:7::
man:nopassword:20761:0:99999:7::
lp:nopassword:20761:0:99999:7::
mail:nopassword:20761:0:99999:7::
news:nopassword:20761:0:99999:7::
uucp:nopassword:20761:0:99999:7::
proxy:nopassword:20761:0:99999:7::
www-data:nopassword:20761:0:99999:7::
backup:nopassword:20761:0:99999:7::
list:nopassword:20761:0:99999:7::
irc:nopassword:20761:0:99999:7::
_apt:nopassword:20761:0:99999:7::
nobody:nopassword:20761:0:99999:7::
systemd-network:nopassword:20772:::::
messagebus:nopassword:20772:::::
sshd:nopassword:20772:::::
subroot:set:20772:0:99999:7::
ops:set:20758:0:99999:7::
alice:set:20773:0:99999:7::
locked:locked:20773:0:99999:7::
keyed:nopassword:20773:0:99999:7::
expired:set:0:0:99999:7::
gone:nopassword:20773:0:99999:7::1
postgres:nopassword:20773:::::
admin2:set:20773:0:99999:7::
@@sudoers
/etc/sudoers	Defaults	env_reset
/etc/sudoers	Defaults	mail_badpass
/etc/sudoers	Defaults	secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
/etc/sudoers	Defaults	use_pty
/etc/sudoers	root	ALL=(ALL:ALL) ALL
/etc/sudoers	%sudo	ALL=(ALL:ALL) ALL
/etc/sudoers	@includedir /etc/sudoers.d
/etc/sudoers.d/admin2	admin2 ALL=(ALL) NOPASSWD: ALL
/etc/sudoers.d/ops	ops ALL=(root) NOPASSWD: /usr/bin/systemctl, /usr/bin/journalctl
/etc/sudoers.d/subroot	subroot ALL=(ALL) ALL
/etc/sudoers.d/team	User_Alias TEAM = keyed, \
/etc/sudoers.d/team	   locked
/etc/sudoers.d/team	TEAM ALL=(root) /usr/bin/apt  # updates only
@@mysudo
Matching Defaults entries for admin2 on c255b4a91817:
    env_reset, mail_badpass, secure_path=/usr/local/sbin\:/usr/local/bin\:/usr/sbin\:/usr/bin\:/sbin\:/bin, use_pty

User admin2 may run the following commands on c255b4a91817:
    (ALL) NOPASSWD: ALL
@@lastlog lastlog
@@logins
Username         Port     From                                       Latest
ops              pts/0    172.17.0.1                                Mon Nov 16 01:26:07 +0000 2026
alice            pts/0    172.17.0.1                                Mon Nov 16 01:26:05 +0000 2026
@@last
ops      pts/0        172.17.0.1       Mon Nov 16 01:26:07 2026 - Mon Nov 16 01:26:09 2026  (00:00)
alice    pts/0        172.17.0.1       Mon Nov 16 01:26:05 2026 - Mon Nov 16 01:26:07 2026  (00:00)
reboot   system boot  0.0.0.0          Mon Nov 16 01:24:01 2026   still running

wtmp begins Mon Nov 16 01:24:01 2026
@@keysvia sudo
@@keys
root	0
subroot	0
ops	1
ops	fp	256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)
alice	0
locked	0
keyed	2
keyed	fp	256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)
keyed	fp	2048 SHA256:w5ciZSkWJ9b1VPu6ZdPjEMm4fCad2NoKhDKJs2yyWMk ci-deploy (RSA)
expired	0
gone	0
postgres	0
admin2	0
@@tools useradd usermod chage gpasswd passwd adduser addgroup delgroup
@@end
`

/** Debian 12 as root (docker exec) */
export const DEBIAN_ROOT = String.raw`@@dari-accounts 1
@@uid 0
@@user root
@@now 1794792651
@@tz +0000
@@uid_min 1000
@@uid_max 60000
@@source getent
@@passwd
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
bin:x:2:2:bin:/bin:/usr/sbin/nologin
sys:x:3:3:sys:/dev:/usr/sbin/nologin
sync:x:4:65534:sync:/bin:/bin/sync
games:x:5:60:games:/usr/games:/usr/sbin/nologin
man:x:6:12:man:/var/cache/man:/usr/sbin/nologin
lp:x:7:7:lp:/var/spool/lpd:/usr/sbin/nologin
mail:x:8:8:mail:/var/mail:/usr/sbin/nologin
news:x:9:9:news:/var/spool/news:/usr/sbin/nologin
uucp:x:10:10:uucp:/var/spool/uucp:/usr/sbin/nologin
proxy:x:13:13:proxy:/bin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
backup:x:34:34:backup:/var/backups:/usr/sbin/nologin
list:x:38:38:Mailing List Manager:/var/list:/usr/sbin/nologin
irc:x:39:39:ircd:/run/ircd:/usr/sbin/nologin
_apt:x:42:65534::/nonexistent:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
systemd-network:x:998:998:systemd Network Management:/:/usr/sbin/nologin
messagebus:x:100:102::/nonexistent:/usr/sbin/nologin
sshd:x:101:65534::/run/sshd:/usr/sbin/nologin
subroot:x:1000:1000::/home/subroot:/bin/bash
ops:x:1001:1001::/home/ops:/bin/bash
alice:x:1002:1002::/home/alice:/bin/bash
locked:x:1003:1003::/home/locked:/bin/bash
keyed:x:1004:1004::/home/keyed:/bin/bash
expired:x:1005:1006::/home/expired:/bin/bash
gone:x:1006:1007::/home/gone:/bin/bash
postgres:x:999:997::/home/postgres:/bin/bash
admin2:x:1007:1008::/home/admin2:/bin/bash
@@local
root
daemon
bin
sys
sync
games
man
lp
mail
news
uucp
proxy
www-data
backup
list
irc
_apt
nobody
systemd-network
messagebus
sshd
subroot
ops
alice
locked
keyed
expired
gone
postgres
admin2
@@group
root:x:0:
daemon:x:1:
bin:x:2:
sys:x:3:
adm:x:4:
tty:x:5:
disk:x:6:
lp:x:7:
mail:x:8:
news:x:9:
uucp:x:10:
man:x:12:
proxy:x:13:
kmem:x:15:
dialout:x:20:
fax:x:21:
voice:x:22:
cdrom:x:24:
floppy:x:25:
tape:x:26:
sudo:x:27:alice
audio:x:29:
dip:x:30:
www-data:x:33:
backup:x:34:
operator:x:37:
list:x:38:
irc:x:39:
src:x:40:
shadow:x:42:
utmp:x:43:
video:x:44:
sasl:x:45:
plugdev:x:46:
staff:x:50:
games:x:60:
users:x:100:
nogroup:x:65534:
crontab:x:101:
systemd-journal:x:999:
systemd-network:x:998:
messagebus:x:102:
_ssh:x:103:
subroot:x:1000:
ops:x:1001:
alice:x:1002:
locked:x:1003:
keyed:x:1004:
devs:x:1005:ops,alice
expired:x:1006:
gone:x:1007:
postgres:x:997:
admin2:x:1008:
@@access root
@@shadow
root:nopassword:20761:0:99999:7::
daemon:nopassword:20761:0:99999:7::
bin:nopassword:20761:0:99999:7::
sys:nopassword:20761:0:99999:7::
sync:nopassword:20761:0:99999:7::
games:nopassword:20761:0:99999:7::
man:nopassword:20761:0:99999:7::
lp:nopassword:20761:0:99999:7::
mail:nopassword:20761:0:99999:7::
news:nopassword:20761:0:99999:7::
uucp:nopassword:20761:0:99999:7::
proxy:nopassword:20761:0:99999:7::
www-data:nopassword:20761:0:99999:7::
backup:nopassword:20761:0:99999:7::
list:nopassword:20761:0:99999:7::
irc:nopassword:20761:0:99999:7::
_apt:nopassword:20761:0:99999:7::
nobody:nopassword:20761:0:99999:7::
systemd-network:nopassword:20772:::::
messagebus:nopassword:20772:::::
sshd:nopassword:20772:::::
subroot:set:20772:0:99999:7::
ops:set:20758:0:99999:7::
alice:set:20773:0:99999:7::
locked:locked:20773:0:99999:7::
keyed:nopassword:20773:0:99999:7::
expired:set:0:0:99999:7::
gone:nopassword:20773:0:99999:7::1
postgres:nopassword:20773:::::
admin2:set:20773:0:99999:7::
@@sudoers
/etc/sudoers	Defaults	env_reset
/etc/sudoers	Defaults	mail_badpass
/etc/sudoers	Defaults	secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
/etc/sudoers	Defaults	use_pty
/etc/sudoers	root	ALL=(ALL:ALL) ALL
/etc/sudoers	%sudo	ALL=(ALL:ALL) ALL
/etc/sudoers	@includedir /etc/sudoers.d
/etc/sudoers.d/admin2	admin2 ALL=(ALL) NOPASSWD: ALL
/etc/sudoers.d/ops	ops ALL=(root) NOPASSWD: /usr/bin/systemctl, /usr/bin/journalctl
/etc/sudoers.d/subroot	subroot ALL=(ALL) ALL
/etc/sudoers.d/team	User_Alias TEAM = keyed, \
/etc/sudoers.d/team	   locked
/etc/sudoers.d/team	TEAM ALL=(root) /usr/bin/apt  # updates only
@@lastlog lastlog
@@logins
Username         Port     From                                       Latest
ops              pts/0    172.17.0.1                                Mon Nov 16 01:26:07 +0000 2026
alice            pts/0    172.17.0.1                                Mon Nov 16 01:26:05 +0000 2026
@@last
ops      pts/0        172.17.0.1       Mon Nov 16 01:26:07 2026 - Mon Nov 16 01:26:09 2026  (00:00)
alice    pts/0        172.17.0.1       Mon Nov 16 01:26:05 2026 - Mon Nov 16 01:26:07 2026  (00:00)
reboot   system boot  0.0.0.0          Mon Nov 16 01:24:01 2026   still running

wtmp begins Mon Nov 16 01:24:01 2026
@@keys
root	0
subroot	0
ops	1
ops	fp	256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)
alice	0
locked	0
keyed	2
keyed	fp	256 SHA256:QSlfm+LZeRGNFO9/JG0+78jnugrOWaqdWhV1pm3QCJM keyed@laptop (ED25519)
keyed	fp	2048 SHA256:w5ciZSkWJ9b1VPu6ZdPjEMm4fCad2NoKhDKJs2yyWMk ci-deploy (RSA)
expired	0
gone	0
postgres	0
admin2	0
@@tools useradd usermod chage gpasswd passwd adduser addgroup delgroup
@@end
`

/** Alpine 3.20 (BusyBox) as bob, in wheel: no login.defs, no wtmp, no lastlog */
export const ALPINE_BOB = String.raw`@@dari-accounts 1
@@uid 1001
@@user bob
@@now 1794792651
@@tz +0000
@@source getent
@@passwd
root:x:0:0:root:/root:/bin/sh
bin:x:1:1:bin:/bin:/sbin/nologin
daemon:x:2:2:daemon:/sbin:/sbin/nologin
lp:x:4:7:lp:/var/spool/lpd:/sbin/nologin
sync:x:5:0:sync:/sbin:/bin/sync
shutdown:x:6:0:shutdown:/sbin:/sbin/shutdown
halt:x:7:0:halt:/sbin:/sbin/halt
mail:x:8:12:mail:/var/mail:/sbin/nologin
news:x:9:13:news:/usr/lib/news:/sbin/nologin
uucp:x:10:14:uucp:/var/spool/uucppublic:/sbin/nologin
cron:x:16:16:cron:/var/spool/cron:/sbin/nologin
ftp:x:21:21::/var/lib/ftp:/sbin/nologin
sshd:x:22:22:sshd:/dev/null:/sbin/nologin
games:x:35:35:games:/usr/games:/sbin/nologin
ntp:x:123:123:NTP:/var/empty:/sbin/nologin
guest:x:405:100:guest:/dev/null:/sbin/nologin
nobody:x:65534:65534:nobody:/:/sbin/nologin
subroot:x:1000:1000:Linux User,,,:/home/subroot:/bin/sh
bob:x:1001:1001:Linux User,,,:/home/bob:/bin/sh
carol:x:1002:1002:Linux User,,,:/home/carol:/bin/sh
@@local
root
bin
daemon
lp
sync
shutdown
halt
mail
news
uucp
cron
ftp
sshd
games
ntp
guest
nobody
subroot
bob
carol
@@group
root:x:0:root
bin:x:1:root,bin,daemon
daemon:x:2:root,bin,daemon
sys:x:3:root,bin
adm:x:4:root,daemon
tty:x:5
disk:x:6:root
lp:x:7:lp
kmem:x:9
wheel:x:10:root,bob
floppy:x:11:root
mail:x:12:mail
news:x:13:news
uucp:x:14:uucp
cron:x:16:cron
audio:x:18
cdrom:x:19
dialout:x:20:root
ftp:x:21
sshd:x:22
input:x:23
tape:x:26:root
video:x:27:root
netdev:x:28
kvm:x:34:kvm
games:x:35
shadow:x:42
www-data:x:82
users:x:100:games
ntp:x:123
abuild:x:300
utmp:x:406
ping:x:999
nogroup:x:65533
nobody:x:65534
subroot:x:1000
bob:x:1001
carol:x:1002
@@sudoerr sudo: a password is required
@@access self
@@denied shadow
@@denied sudoers
@@mysudo
sudo: a password is required
@@last
last: can't open '/var/log/wtmp': No such file or directory
@@keys
root	denied
subroot	denied
bob	0
carol	0
@@tools passwd adduser addgroup delgroup
@@end
`

/** Alpine 3.20 (BusyBox) as root (docker exec) */
export const ALPINE_ROOT = String.raw`@@dari-accounts 1
@@uid 0
@@user root
@@now 1794792652
@@tz +0000
@@source getent
@@passwd
root:x:0:0:root:/root:/bin/sh
bin:x:1:1:bin:/bin:/sbin/nologin
daemon:x:2:2:daemon:/sbin:/sbin/nologin
lp:x:4:7:lp:/var/spool/lpd:/sbin/nologin
sync:x:5:0:sync:/sbin:/bin/sync
shutdown:x:6:0:shutdown:/sbin:/sbin/shutdown
halt:x:7:0:halt:/sbin:/sbin/halt
mail:x:8:12:mail:/var/mail:/sbin/nologin
news:x:9:13:news:/usr/lib/news:/sbin/nologin
uucp:x:10:14:uucp:/var/spool/uucppublic:/sbin/nologin
cron:x:16:16:cron:/var/spool/cron:/sbin/nologin
ftp:x:21:21::/var/lib/ftp:/sbin/nologin
sshd:x:22:22:sshd:/dev/null:/sbin/nologin
games:x:35:35:games:/usr/games:/sbin/nologin
ntp:x:123:123:NTP:/var/empty:/sbin/nologin
guest:x:405:100:guest:/dev/null:/sbin/nologin
nobody:x:65534:65534:nobody:/:/sbin/nologin
subroot:x:1000:1000:Linux User,,,:/home/subroot:/bin/sh
bob:x:1001:1001:Linux User,,,:/home/bob:/bin/sh
carol:x:1002:1002:Linux User,,,:/home/carol:/bin/sh
@@local
root
bin
daemon
lp
sync
shutdown
halt
mail
news
uucp
cron
ftp
sshd
games
ntp
guest
nobody
subroot
bob
carol
@@group
root:x:0:root
bin:x:1:root,bin,daemon
daemon:x:2:root,bin,daemon
sys:x:3:root,bin
adm:x:4:root,daemon
tty:x:5
disk:x:6:root
lp:x:7:lp
kmem:x:9
wheel:x:10:root,bob
floppy:x:11:root
mail:x:12:mail
news:x:13:news
uucp:x:14:uucp
cron:x:16:cron
audio:x:18
cdrom:x:19
dialout:x:20:root
ftp:x:21
sshd:x:22
input:x:23
tape:x:26:root
video:x:27:root
netdev:x:28
kvm:x:34:kvm
games:x:35
shadow:x:42
www-data:x:82
users:x:100:games
ntp:x:123
abuild:x:300
utmp:x:406
ping:x:999
nogroup:x:65533
nobody:x:65534
subroot:x:1000
bob:x:1001
carol:x:1002
@@access root
@@shadow
root:nopassword::0::::
bin:nopassword::0::::
daemon:nopassword::0::::
lp:nopassword::0::::
sync:nopassword::0::::
shutdown:nopassword::0::::
halt:nopassword::0::::
mail:nopassword::0::::
news:nopassword::0::::
uucp:nopassword::0::::
cron:nopassword::0::::
ftp:nopassword::0::::
sshd:nopassword::0::::
games:nopassword::0::::
ntp:nopassword::0::::
guest:nopassword::0::::
nobody:nopassword::0::::
subroot:set:20772:0:99999:7::
bob:set:20773:0:99999:7::
carol:locked:20773:0:99999:7::
@@sudoers
/etc/sudoers	root ALL=(ALL:ALL) ALL
/etc/sudoers	@includedir /etc/sudoers.d
/etc/sudoers.d/subroot	subroot ALL=(ALL) ALL
/etc/sudoers.d/wheel	%wheel ALL=(ALL:ALL) ALL
@@last
last: can't open '/var/log/wtmp': No such file or directory
@@keys
root	0
subroot	1
subroot	fp	256 SHA256:UYlqh/M3g8bTqvO39IgFYmr21MvvGj6X8F9uTVRSQ0o subroot@pc (ED25519)
bob	0
carol	0
@@tools passwd adduser addgroup delgroup
@@end
`
