/**
 * Common Linux commands with a one-line description, for the suggestion list (TERM-31). Commands
 * with subcommands list the usual ones. No `vscode` import.
 */
import { t } from '../core/l10n'

export interface CatalogCommand {
    name: string
    description: string
    sub?: string[]
}

const C = (name: string, description: string, sub?: string): CatalogCommand => ({ name, description, ...(sub ? { sub: sub.split(' ') } : {}) })

/** The catalog in the current display language (built on each call: the translator is installed on activation) */
export function commandCatalog (): CatalogCommand[] {
    return [
        // Files and folders
        C('ls', t('list files (-la: all, details)')),
        C('cd', t('change folder')),
        C('pwd', t('print the current folder')),
        C('cp', t('copy files (-r: folders)')),
        C('mv', t('move or rename')),
        C('rm', t('remove files (-r: folders)')),
        C('mkdir', t('make a folder (-p: with parents)')),
        C('rmdir', t('remove an empty folder')),
        C('touch', t('create a file or update its time')),
        C('ln', t('make a link (-s: symbolic)')),
        C('find', t('find files by name, type, time')),
        C('locate', t('find files by name (index)')),
        C('tree', t('show folders as a tree')),
        C('du', t('disk usage of folders (-sh)')),
        C('df', t('free space of file systems (-h)')),
        C('stat', t('file details')),
        C('file', t('what kind of file it is')),
        C('chmod', t('change permissions')),
        C('chown', t('change owner')),
        C('chgrp', t('change group')),
        C('tar', t('pack or unpack archives (-czf / -xzf)')),
        C('zip', t('make a zip archive')),
        C('unzip', t('unpack a zip archive')),
        C('gzip', t('compress a file')),
        C('gunzip', t('uncompress a .gz file')),
        C('rsync', t('copy and sync folders (-avz)')),
        C('scp', t('copy files over SSH')),
        // Reading text
        C('cat', t('print files')),
        C('less', t('page through text')),
        C('head', t('first lines (-n 20)')),
        C('tail', t('last lines (-f: follow)')),
        C('grep', t('search text (-r: in folders, -i: any case)')),
        C('wc', t('count lines, words, bytes (-l)')),
        C('sort', t('sort lines')),
        C('uniq', t('drop repeated lines (-c: count)')),
        C('cut', t('pick columns')),
        C('awk', t('process columns of text')),
        C('sed', t('edit text in a stream (-i: in place)')),
        C('diff', t('compare files')),
        C('xargs', t('run a command for each input line')),
        C('tee', t('write to a file and the screen')),
        C('vi', t('text editor')),
        C('vim', t('text editor')),
        C('nano', t('simple text editor')),
        C('echo', t('print text')),
        // System
        C('top', t('processes by CPU, live')),
        C('htop', t('processes, interactive')),
        C('ps', t('processes (aux: all)')),
        C('kill', t('stop a process by id')),
        C('pkill', t('stop processes by name')),
        C('free', t('memory use (-h)')),
        C('uptime', t('how long the system runs, load')),
        C('uname', t('kernel and system (-a)')),
        C('hostname', t('name of this machine')),
        C('whoami', t('current user')),
        C('id', t('user and groups')),
        C('who', t('who is logged in')),
        C('last', t('recent logins')),
        C('date', t('date and time')),
        C('history', t('commands run before')),
        C('which', t('where a command is')),
        C('man', t('manual of a command')),
        C('env', t('environment variables')),
        C('export', t('set an environment variable')),
        C('sudo', t('run as root')),
        C('su', t('switch user')),
        C('crontab', t('scheduled jobs (-l, -e)')),
        C('lsblk', t('disks and partitions')),
        C('mount', t('mounted file systems')),
        C('dmesg', t('kernel messages')),
        C('watch', t('run a command again and again')),
        C('screen', t('terminal sessions that survive logout')),
        C('tmux', t('terminal sessions that survive logout'), 'new attach ls kill-session'),
        C('reboot', t('restart the machine')),
        C('shutdown', t('turn the machine off (-h now)')),
        // Services and logs
        C('systemctl', t('services (systemd)'), 'status start stop restart reload enable disable is-active list-units list-timers daemon-reload'),
        C('journalctl', t('system logs (-u unit, -f, -n 100)')),
        C('service', t('services (older systems)')),
        // Network
        C('ip', t('addresses and routes (a, r)'), 'addr route link neigh'),
        C('ss', t('sockets and listening ports (-tlnp)')),
        C('netstat', t('network connections (-tlnp)')),
        C('ping', t('check that a host answers')),
        C('curl', t('HTTP requests (-I: headers)')),
        C('wget', t('download a URL')),
        C('dig', t('DNS lookup')),
        C('nslookup', t('DNS lookup')),
        C('traceroute', t('route to a host')),
        C('ssh', t('connect to another host')),
        C('ufw', t('firewall (Ubuntu)'), 'status allow deny delete enable disable'),
        C('firewall-cmd', t('firewall (firewalld)')),
        C('iptables', t('firewall rules (-L -n)')),
        // Packages
        C('apt', t('packages (Debian, Ubuntu)'), 'update upgrade install remove purge search show list autoremove'),
        C('apt-get', t('packages (Debian, Ubuntu)'), 'update upgrade install remove purge autoremove'),
        C('dnf', t('packages (Fedora, RHEL)'), 'install remove update upgrade search info list'),
        C('yum', t('packages (older RHEL, CentOS)'), 'install remove update search info list'),
        C('apk', t('packages (Alpine)'), 'add del update upgrade search info'),
        C('snap', t('snap packages'), 'install remove list refresh info'),
        C('pip', t('Python packages'), 'install uninstall list show freeze'),
        C('npm', t('Node.js packages'), 'install run start test ci update ls'),
        // Containers and tools
        C('docker', t('containers'), 'ps images run exec logs start stop restart rm rmi pull build compose inspect stats system'),
        C('docker-compose', t('multi-container apps'), 'up down ps logs restart pull build exec'),
        C('kubectl', t('Kubernetes clusters'), 'get describe logs apply delete exec rollout config top'),
        C('git', t('version control'), 'status log diff add commit push pull fetch checkout switch branch merge rebase stash clone reset tag remote'),
        C('make', t('build with a Makefile')),
        C('python3', t('Python interpreter')),
        C('node', t('Node.js runtime')),
        C('nginx', t('web server (-t: check config)')),
        C('openssl', t('certificates and keys'), 's_client x509 req genrsa rand'),
    ]
}

export function catalogCommand (name: string): CatalogCommand | undefined {
    return commandCatalog().find(c => c.name === name)
}
