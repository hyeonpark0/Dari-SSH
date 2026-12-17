<h1 align="center">Dari SSH</h1>

<p align="center">
  <b>SSH terminals and remote file editing inside VS Code, with nothing to install on the server.</b>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh"><img src="https://img.shields.io/visual-studio-marketplace/v/kopensource.dari-ssh?label=VS%20Code%20Marketplace&color=0047A0" alt="VS Code Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh"><img src="https://img.shields.io/visual-studio-marketplace/i/kopensource.dari-ssh?color=0047A0" alt="Installs"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh&ssr=false#review-details"><img src="https://img.shields.io/visual-studio-marketplace/r/kopensource.dari-ssh?color=CD2E3A" alt="Rating"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-CD2E3A" alt="MIT license"></a>
  <a href="https://github.com/sponsors/hyeonpark0"><img src="https://img.shields.io/github/sponsors/hyeonpark0?label=Sponsor&logo=githubsponsors&color=EA4AAA" alt="Sponsor"></a>
</p>

<p align="center">
  <a href="README.ko.md">한국어</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#commands-ssh-in-the-command-palette">Commands</a> ·
  <a href="SUPPORT.md">Support</a> ·
  <a href="#sponsor">Sponsor</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

A [K-OpenSource](#license) project. The SSH feature design is based on [Tabby](https://github.com/Eugeny/tabby).

- SSH terminal: the regular VS Code terminal (Unicode input, resizing, multiple terminals over one connection), with keywords such as `error` and `warning` highlighted in the output
- Command suggestions while you type: commands you ran on that host in gray after the cursor (Tab takes them), and a list with Ctrl+Space
- Remote file editing: open a remote folder in the Explorer via `sftp://` and edit and save files in the VS Code editor
- Host management: your hosts and `~/.ssh/config` hosts in the sidebar
- Authentication: password / private key (with passphrase) / SSH agent / keyboard-interactive (OTP, two-factor authentication)
- FTP / FTPS hosts for servers without SSH: open, edit, upload and download their files the same way (files only)
- AI agents (Claude Code, Codex, Copilot) can use your hosts through a local MCP server: only the hosts you allow, every change approved by you, no secrets handed out
- Jump hosts (ProxyJump, multiple hops) / ProxyCommand / SOCKS5 and HTTP proxies
- Agent forwarding, optional automatic reconnect on disconnect
- Port forwarding: Local (-L) / Remote (-R) / Dynamic SOCKS5 (-D), with status in the sidebar
- Explorer context menu: download / upload / change permissions / copy remote path / open a terminal here
- Drop files or folders on an SSH terminal to upload them into the folder the shell is in
- Files changed on the server are detected and reloaded in the editor; files you cannot write to open read-only — or edit them with the server's `sudo`
- Search directly on the server: text (`grep`) / file names (`find`) — fast, because no files are downloaded
- Connected hosts shown in the status bar
- Passwords and key passphrases are stored in the OS keychain (VS Code SecretStorage); host keys are verified against `~/.ssh/known_hosts`

Unlike Remote-SSH, no VS Code Server is installed on the server. All the server needs is SSH; files use SFTP (included with OpenSSH), or plain shell commands on servers without it.

### Why "Dari"?

**Dari (다리)** means **"bridge"** in Korean.
Dari SSH is a bridge between your VS Code and your servers: it connects you to them over SSH,
lets you cross over to their files and terminals, and comes back — without building anything
on the other side. Nothing is installed on the server; the bridge is all on your side.

## Install

- **VS Code Marketplace**: search for **Dari SSH** in the Extensions view, or open [the Marketplace page](https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh).
- Command line: `code --install-extension kopensource.dari-ssh`
- Offline: download the `.vsix` of a version from the [Releases](https://github.com/hyeonpark0/Dari-SSH/releases) page, then Extensions view → `…` → **Install from VSIX…**

Requires VS Code 1.90 or later. The server only needs SSH (or FTP/FTPS).

## Quick Start

1. Click the **SSH** icon in the Activity Bar on the left.
2. Use **+ (Add Host)** to enter the address, user, port and authentication method. Or use **Quick Connect** to type `user@host:port` directly.
3. Buttons next to each host:
   - **Open Terminal**: SSH terminal
   - **Open Remote Folder**: browse the server's folders (or type a path such as `/var/www`, `~/app`, `../log`) and add one to the Explorer → open files to edit and save them
4. The first time you connect to a server, a dialog asks you to confirm its host key fingerprint. Click **Trust and save** to record it in `~/.ssh/known_hosts`.
5. Organize hosts in groups: drag hosts (several with Ctrl/Shift) or whole groups onto a group, a host or "My hosts". From the keyboard: right-click → **Move to Group…** / **Rename Group…**. **New Group…** (in the host list's **…** menu, or right-click "My hosts", a group or a host) makes a group before any host is in it: inside the clicked group, or next to the clicked host. An empty group stays in the list (marked "no hosts", kept in `dari.hostGroups`) until a host moves in. **Delete Group** removes an empty group at once; a group with hosts asks first, then moves its hosts and sub-groups up one level — no host is deleted.
6. **Connection details**: click a host (or move to it with the arrow keys) to see what it takes to log in, in the **Connection Details** view on the right: name, address and port, protocol, user, authentication method, the private key files (and whether a passphrase is saved — never the key itself), the SSH agent, the authentication profile and the group. Copy buttons for the address, the user and `user@host`. A saved password stays masked until you click the **eye** (only then is it read from the OS keychain). **Edit Host…** opens the full editor for everything else. Selecting a host never connects. The view is in the **Secondary Side Bar** from VS Code 1.106; on older versions it is below the host list (drag it anywhere you like). Turn off `dari.hostDetails.openOnSelect` if selecting a host should not open the view; right-click → **Show Connection Details** always does.

### Switching to key login

Right-click a host → **Set Up Key Login…**: pick a key from `~/.ssh` or create a new ed25519 key (with an optional passphrase). The key is added to `~/.ssh/authorized_keys` on the server over your current login (like `ssh-copy-id`, nothing installed), then a test login with only the key must succeed before the host is switched to it. Afterwards you can delete the saved password.

### User keys

`SSH: Manage User Keys…` (also in the `...` menu of the host list) shows the SSH key pairs on this computer, all handled locally:

- Listed: the private keys in `~/.ssh` (files with a `.pub`, or files that start like a private key) and every key file a host points to (`privateKeys` in `dari.hosts`, `IdentityFile` in `~/.ssh/config`), even outside `~/.ssh` or missing. Each shows type and size (ED25519 256, RSA 4096…), SHA256 fingerprint (as `ssh-keygen -l` prints it), comment, whether it is encrypted and has a saved passphrase, and which hosts use it — hosts without keys of their own count as users of `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa` ("default key"). Encrypted keys are read without asking for the passphrase. Type to filter.
- **Generate a new key…**: ED25519 (recommended), RSA 4096 or ECDSA 256, file name, comment and an optional passphrase; written owner-only (0600) with its `.pub`, never over an existing file. **Import a key file…** copies a private key (OpenSSH, PEM or PuTTY `.ppk`; encrypted is fine) into `~/.ssh` after checking it, with its `.pub`.
- Per key: **Copy public key**, **Export public key…**, **Use in a host…** (adds it to the host's `privateKeys`), **Set up key login on a server…** (the "Set Up Key Login…" flow with this key) or **Add to a server's authorized_keys…**, **Set / Change / Remove passphrase…** (ED25519, RSA and ECDSA keys; done in the extension like `ssh-keygen -p`, no local `ssh-keygen` needed; an old PEM key is rewritten in the OpenSSH format after asking; a saved passphrase follows the change), **Forget saved passphrase**, **Reveal in file explorer** and **Delete…** (moves the key and its `.pub` to the trash after a confirmation that names the hosts still using it).
- For scripts: `executeCommand('dari.manageKeys', { action: 'list' | 'generate' | 'import' | 'copyPublicKey' | 'exportPublicKey' | 'changePassphrase' | 'forgetPassphrase' | 'useInHost' | 'delete', … })` returns the result without showing anything for `list` and `copyPublicKey`; the other actions open the same steps as the list (only the extension's own tests run them unattended).

### Saving passwords

- Below the password box you will see `☐ Save password`. Click the **○ button at the top right** of the box to switch it to `☑ Save password`; after a successful login the password is stored in the OS keychain and you are not asked again.
- If you log in without turning it on, a notification at the bottom right asks **"save the password for …? [Save] [Don't save]"**. If you choose "Don't save", you are not asked again for that host (you can still save it later: right-click the host → "Save Password").
- If you mistype the password, you can retry up to 3 times. Only a password that actually logged in successfully is saved.
- Passphrases for encrypted private keys are saved the same way.
- **See or change a saved password**: right-click the host → **Edit Host** → General → **Password**. The box is masked; it only says whether a password is saved. Click the **eye** to show it in plain text (only then is it read from the OS keychain) and again to hide it. Type a new one and **Save** to replace it; empty the box and **Save** to delete it (you are asked first); leave it alone and nothing changes. A host without a user name can't keep a password here (you are asked for both when connecting); a host that takes its user from an authentication profile shows and changes the profile's password, shared by every host that uses it.

## Settings example (`settings.json`)

```jsonc
{
  "dari.hosts": [
    {
      "id": "6f1c2a4e-…",            // generated automatically (used in sftp://<id>/path)
      "name": "web-1",
      "group": "Prod/Web",            // sidebar folder
      "host": "10.0.0.11",
      "port": 22,
      "user": "deploy",              // if empty, you are asked when connecting; environment variables such as "$USER" work
      "auth": "publicKey",           // auto | password | publicKey | agent | keyboardInteractive
      "privateKeys": ["~/.ssh/id_ed25519"],
      "remotePath": "/var/www",      // terminal start directory and default path for "Open Remote Folder"
      "icon": "server",              // codicon name
      "color": "terminal.ansiGreen"
    }
  ],
  "dari.verifyHostKeys": true,
  "dari.importSshConfig": true
}
```

- **Do not put passwords in `settings.json`.** If a `password` entry is present, you are prompted to move it to the OS keychain.
- For security, this extension reads its settings **from user settings only**. Values in a project's `.vscode/settings.json` are ignored.
- When `auth` is `auto` (the default), methods are tried in the same order as Tabby: SSH agent → private key → saved password → keyboard-interactive → password prompt.
- If `privateKeys` is empty, `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa` are looked up and used.
- Values shared by all hosts go in `dari.hostDefaults`; a value set on the host itself wins. It applies to the hosts in `dari.hosts` (use `Host *` in `~/.ssh/config` for those hosts):
  ```jsonc
  "dari.hostDefaults": { "user": "deploy", "privateKeys": ["~/.ssh/work_ed25519"], "onSessionEnd": "reconnect" }
  ```
- **Authentication profiles**: a named set of login details — user, authentication method, private keys, agent forwarding and a saved password — that many hosts share, like Xshell's user authentication profiles. Create them with **SSH: Manage Authentication Profiles…** (also in the Hosts view **…** menu) and pick one in the host editor (**Authentication profile**). Changing the profile changes every host that uses it; a field set on the host itself still wins (order: built-in defaults ← `dari.hostDefaults` ← profile ← host). The profile's password is kept in the OS keychain and is used by the hosts that take their user from the profile. Deleting a profile that hosts still use lists them and asks first; **Copy into the hosts and delete** keeps them working. A host that points to a profile that no longer exists does not connect and says why. **Export Hosts to SSH Config…** writes the merged user and keys.
  ```jsonc
  "dari.authProfiles": [{ "id": "ops-3f2a", "name": "Ops", "user": "deploy", "auth": "publicKey", "privateKeys": ["~/.ssh/ops_ed25519"] }],
  "dari.hosts": [{ "id": "web-1-9c1d", "host": "10.0.0.11", "authProfile": "ops-3f2a" }]
  ```
- If the connection drops while remote folders or files are open, a notification offers **Reconnect**.
- Dari tells servers which client connects: the SSH version string is `SSH-2.0-Dari_<version>`, and terminal and command channels carry `GMT_CLIENT=dari/<version>`, which bastion servers such as GMTerminal show in their audit log. The variable is sent without waiting for an answer, so a server that does not accept it (OpenSSH without `AcceptEnv`) ignores it. Turn both off with `"dari.sendClientName": false`.
- When a keyboard-interactive login shows a web link (for example a bastion asking you to approve the sign-in in your browser), the input box gets an **Open in Browser** button at the top right. It shows the full address and its host before opening. The input box stays open: approve in the browser, then press Enter. Time spent answering a login prompt does not count toward the connection timeout (`readyTimeout`).

## Jump hosts / ProxyCommand

```jsonc
{ "name": "bastion", "host": "bastion.example.com", "user": "admin", "id": "…" },
{ "name": "db-server", "host": "10.0.0.20", "user": "deploy", "jumpHost": "bastion", "id": "…" }
```

- Set `jumpHost` to the **name or id** of another host, or to `user@host:port`. For multiple hops use `"a,b"` (the first host to connect to comes first).
- `ProxyJump` and `ProxyCommand` in `~/.ssh/config` are used as well.
- Several servers behind the same jump host share a single connection to that jump host.
- Proxy: `"proxy": { "type": "socks5", "host": "127.0.0.1", "port": 1080 }` or `"type": "http"`. Host names are resolved by the proxy, so internal names work too.
- `proxyCommand` runs a program on this machine, so **you are asked to confirm the first time it runs**. Shell operators (`&&`, `|`) are not allowed.

## Port forwarding

Right-click a host → **Add Port Forward…**, choose the type, port and target, and the forward starts right away; its status (number of connections) is shown under the host. Choose "Save to host settings" to start it automatically on the next connection.

| Type | Meaning | Example |
|---|---|---|
| Local (-L) | Connect to a port on your PC → goes from the server to the target | Your PC `localhost:15432` → `db:5432` on the server side |
| Remote (-R) | Connect to a port on the server → goes from your PC to the target | Server `localhost:8080` → your PC `localhost:3000` |
| Dynamic (-D) | SOCKS5 proxy on your PC | Set your browser proxy to `127.0.0.1:1080` |

```jsonc
"forwards": [
  { "type": "Local", "port": 15432, "targetAddress": "db.internal", "targetPort": 5432, "description": "Postgres" },
  { "type": "Dynamic", "port": 1080 }
]
```

- By default, forwards listen on `127.0.0.1` only, so only this machine can connect. To expose a forward to other machines, use `"host": "0.0.0.0"` (a warning is shown).
- To use forwarding without a terminal, right-click the host → **Start Forwards Only (No Terminal)**.
- If a forward's port on this PC is already taken, the next free port is offered for this time (the setting is not changed).

## Terminal

- **Follow a log file**: right-click a remote file (Explorer or editor tab) → **Follow File (tail -f)**, or `SSH: Follow File` to pick a host and file. A terminal tab shows the last 200 lines and new ones as they are written (`tail -F`, so log rotation is followed). Keys: **/** filter — text or `/regex/`, matches highlighted; **Enter** adds a time mark; **c** clears; **Ctrl+C** stops (Enter follows again, **q** closes). Closing the tab stops `tail` on the server too.
- **Run a command on several hosts**: right-click a group (or select hosts, or a snippet) → **Run Command on Hosts…**. It runs on up to 5 hosts at a time without a terminal (like `ssh host "command"`) and opens one report with each host's output, exit code and time, failures first. Cancel from the progress notification.
- **Broadcast input** (type into several terminals at once): right-click an SSH terminal tab → **Broadcast Input…** (or `SSH: Broadcast Input…`), tick the connected SSH terminals that should get your typing (the active one is ticked) and confirm the list. From then on, whatever you type or paste in any of them — including Ctrl+C — is typed into all of them. While it is on, the status bar shows **⇉ Broadcasting to N terminals — click to stop**, the tab names start with **⇉** and each terminal prints a note when it starts and stops. Stop by clicking the status bar item, **Stop Broadcasting** in the tab menu or palette, or by running the command again; it also stops by itself when only one connected terminal is left (closed or disconnected terminals leave). What the extension types itself is never broadcast: the sudo password offer, login scripts and commands opened from server tools go to their own terminal only, and a snippet run in a broadcasting terminal asks **Only in …** / **In all N broadcasting terminals**. Replies the terminal sends by itself (cursor position, focus, colour queries, mouse clicks) are not copied either. **Shortcut: Ctrl+Alt+Shift+B** (macOS: Cmd+Alt+Shift+B) turns broadcasting on for **all** connected SSH terminals at once — no list, no confirmation — and the same keys turn it off; it works while a terminal has focus (the extension adds the command to `terminal.integrated.commandsToSkipShell`; if you set that list yourself, add `dari.terminalBroadcastToggle` to it). Change the keys in Keyboard Shortcuts under **SSH: Toggle Broadcast Input (All SSH Terminals)**. For other keybindings: `{ "command": "dari.terminalBroadcast", "args": { "terminals": "all" } }` (`terminals`: `"all"` or tab names, `action`: `"start"` / `"stop"`; `dari.runSnippet` takes `"broadcast": false` to type only into its own terminal, while `true` still asks). The confirmation of `dari.terminalBroadcast` cannot be skipped with arguments, because VS Code does not tell a keybinding from another extension: use the shortcut above to start without it.
- **Notifications for a terminal you are not looking at**: right-click an SSH terminal tab → **Notify on Activity** (a notification as soon as new output appears) or **Notify When Quiet** (a notification when output that appeared stops for 5 seconds — a long build or copy has finished; `"dari.terminal.notifyQuietSeconds"` changes the delay). Both are also in the command palette for the active SSH terminal, can be on together, and the tab name starts with **🔔** while one is on; turn them off from the same menu (**Stop Notifying on Activity** / **Stop Notifying When Quiet**). Only output while the terminal is not the active one, or while VS Code is not focused, counts: each notification comes once, with a **Show** button that brings the terminal to the front, and comes again only after you have looked at the terminal. Escape sequences alone (title changes, cursor moves), the extension's own notes in the terminal and redraws in the first second after you switch away (full-screen programs repaint when the terminal loses focus) do not count. With keybindings: `{ "command": "dari.terminalNotifyActivity", "args": { "enabled": true } }` (`terminal`: tab name instead of the active terminal; without `enabled` the command toggles; also `dari.terminalNotifyQuiet`).
- **Keyword highlighting**: words in the output of SSH terminals get colors — by default `error`, `failed`, `fatal`, `denied`, `refused`… in bold red and `warning`, `deprecated` in yellow (whole words, any case). Only plain text changes: text the program already colors (`ls --color`, `grep --color`, compiler messages) stays as it is, and nothing is touched while a full-screen program (vim, less, top) runs. Saved session logs keep the output without these colors. Turn it on or off from the terminal tab menu or `SSH: Turn Keyword Highlighting On/Off`; `SSH: Edit Keyword Highlighting Rules` opens the rules in `settings.json`:
  ```jsonc
  "dari.terminal.highlight.rules": [
    { "text": "error|failed", "regex": true, "color": "red", "bold": true },
    { "text": "deploy done", "color": "#00c853", "underline": true },
    { "text": "10\.0\.\d+\.\d+", "regex": true, "wholeWord": false, "background": "brightBlue" }
  ]
  ```
  `color` / `background`: `black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white` and `bright…` (they follow the terminal color theme) or `#rrggbb`; also `bold`, `italic`, `underline`, `caseSensitive`, `wholeWord` (default `true`; Korean words too, so `오류` does not match `오류가` — set `false` for that). Rules are tried in order and the first match wins; a rule that cannot be used (unknown color, broken regex) is skipped with a warning. A word that two pieces of output split between them is not colored (the output is never held back to wait for the rest).
- **Output triggers**: act when the output of an SSH terminal matches a rule (like Xshell's triggers) — `notify` shows a notification, `send` types text into that terminal, for example to answer a `[y/N]` question. `SSH: Edit Output Trigger Rules` opens the rules in `settings.json`:
  ```jsonc
  "dari.terminal.triggers": [
    { "pattern": "Do you want to continue? [Y/n]", "action": "send", "text": "y" },
    { "pattern": "Build (finished|failed)", "regex": true, "action": "notify", "hosts": ["build-*"] },
    { "pattern": "--More--", "action": "send", "text": " ", "enter": false }
  ]
  ```
  `pattern` is text, or a regular expression with `"regex": true` (any case unless `caseSensitive`). `send` presses Enter after `text` unless `"enter": false` or the text already ends with a line break; `\r`, `\n`, `\t` and `\e` (Esc) written as text work too. `notify` shows `text` as the message, or the matched text, with a **Show** button. `hosts` limits a rule to host names, host ids or addresses (`*` and `?` work). Matching ignores colors and works on a prompt that has no line break yet; the same text fires a rule only once, and nothing is matched while a full-screen program (vim, less, top) runs. Against loops (a `send` whose echo matches again): a rule fires at most once per `cooldownSeconds` (default 1) in a terminal, and if triggers type text more than 5 times in 10 seconds they turn off in that terminal with a warning. What fired is logged in the output panel (the typed text is not). Turn triggers off for one terminal from its tab menu (**Turn Output Triggers On/Off in This Terminal**) or for all with `SSH: Turn Output Triggers On/Off (All Terminals)` (`"dari.terminal.triggers.enabled"`); `"enabled": false` turns off a single rule. **`text` is stored in plain text in your settings — never put a password in it.** For sudo, the extension already offers the saved login password when sudo asks (see below), after a click.
- **ZModem file transfer (`sz` / `rz`)**: when you run `sz file…` in an SSH terminal, the extension asks where to save the file on this PC (a save dialog in the workspace folder or Downloads; for several files a folder, and for a file that is already there **Replace / Keep both / Skip** — nothing is overwritten without asking). When you run `rz`, a file picker opens and the chosen files are sent; `rz` itself refuses a file that already exists on the server (it is reported as skipped). A progress notification shows the file, bytes and speed with a **Cancel** button; **Ctrl+C** in the terminal cancels too, and anything you type while a transfer runs does not reach the shell. Afterwards one summary line is printed in the terminal. Names from the server are cleaned (no folders, no `..`). Also from the terminal tab menu: **Send Files (ZModem rz)** / **Receive Files (ZModem sz)**. Needs `lrzsz` on the server — nothing is installed; without it the shell just says `rz: not found`. `"dari.terminal.zmodem": false` turns detection off. Commands with arguments (keybindings, tests): `dari.zmodemSend` `{ terminal?, files: [paths] }`, `dari.zmodemReceive` `{ terminal?, paths: [server files], folder, onExists?: "ask" | "replace" | "rename" | "skip" }`, `dari.zmodemCancel` `{ terminal? }`; they return the result (files, bytes, status). `files`, `folder` and `onExists` skip the dialogs only in the extension's own tests.
- **Save the output**: the status bar shows whether the active SSH terminal is being saved (**⏺ Saving log** / **○ Log**, click to start, stop or open the log). Terminal tab menu → **Start Saving Output to a File** writes the output without color codes to `~/dari-ssh-logs/<host>_<time>.log`; `"dari.terminal.saveLogs": true` does it for every SSH terminal, `dari.terminal.logDirectory` changes the folder.
- **Ports of the server**: when the terminal shows a local web address of the server (e.g. `http://localhost:5173/` from a dev server), a notification offers to forward that port to this PC and open it. Turn off with `"dari.terminal.detectPorts": "off"`.
- **Snippets**: the **Snippets** view below the hosts keeps commands you type often. **+** opens a form (name, command, which hosts); click a snippet to run it in the SSH terminal (or pick a terminal / host when none is active), ✎ edits it, drag to reorder. Write `{{name}}` or `{{name:default}}` where a value should be asked each time — the form shows which values will be asked. Also in the terminal tab menu (**Run Snippet…**); stored in `dari.snippets`.
- **Send a text file / paste slowly**: **Send Text File to Terminal…** types a local file into the SSH terminal line by line, and **Paste Slowly** does the same with the clipboard or the editor selection (it asks which when both have text) — for slow devices, serial consoles behind a console server and REPLs that drop input pasted all at once. Right-click inside an SSH terminal, or use the command palette while an SSH terminal is active. Every line ending is sent as Enter (`\r`) and nothing is wrapped in bracketed paste; a last line without a line break is typed but not run. Settings: `dari.terminal.send.lineDelayMs` (pause after each line, default 50 ms), `dari.terminal.send.charDelayMs` (pause between characters, default 0), `dari.terminal.send.waitForPrompt` (a regular expression such as `[$#>] $` to wait for in the output after each line; escape sequences are ignored) with `dari.terminal.send.promptTimeoutMs` (default 5000 — sending stops when the prompt does not come), and `dari.terminal.send.warnSizeKb` (ask before sending more than 256 KB, with the estimated time). A notification shows the lines sent with a **Cancel** button (also **Stop Sending Text**); closing or losing the terminal stops it. The text goes to that one terminal only, even while broadcast input is on. Files with NUL bytes are refused (use ZModem or SFTP for binary files). Commands with arguments (keybindings, tests): `dari.terminalSendFile` `{ path, terminal? }`, `dari.terminalPasteSlowly` `{ text, terminal? }` — they return `{ status: "done" | "cancelled" | "closed" | "timeout", sent, total }`. The text or file given this way is shown first and typed only after you confirm.
- **Drop to upload**: drag files or folders from the Explorer, the desktop or a file manager onto an SSH terminal, and they are uploaded over SFTP into the folder the shell is in — instead of their local paths being typed. The folder is the one the shell reports (see **Current path tracking** below), or the one in a `user@host: ~/dir` window title (the default prompt of Debian and Ubuntu); if neither is known you pick the folder. Existing files get the usual overwrite question, and a folder with many files is offered as one tar archive. Pasting the path of a local file that exists counts as a drop too, and the server decides which folder the shell reports, so Dari SSH asks before uploading anything. When the current folder is known it is the first, preselected choice: press Enter to upload. VS Code hands a terminal only the first of several dropped items, so to upload **several files and folders at once, drop them on the host in the SSH host list**: they all go into the current folder of that host's open terminal (Enter), or a folder you pick. `"dari.terminal.dropUpload"`: `ask` (default: upload to the current folder, to another folder, or type the path) / `upload` (one confirmation that names the items and the folder; press Enter to upload) / `off` (type the path as VS Code does).
- **Command suggestions**: SSH terminals remember the commands you run, per host, on this computer.
  - **Gray text while you type** (on by default; turn off with **Turn Gray Suggestions On/Off** in the terminal menu, or `"dari.terminal.suggest.inline": false`): the last command you ran on that host that starts like what you typed shows in gray after the cursor. **Tab** or **→** types the rest (`dari.terminal.suggest.acceptKey`: `both` / `tab` / `right`); any other key goes on as usual. While gray text shows, **Shift+Tab** is the shell's own completion; without gray text Tab is the shell's as always. Enter is never pressed for you.
  - **Ctrl+Space** (or **Show Command Suggestions**) opens a list for what you are typing: commands you ran on this host, snippets, common commands with a one-line description, the server's own commands (`compgen -c`, once per host), subcommands (`git`, `docker`, `systemctl`, `apt` …), and file and folder names in the shell's folder (as for drop to upload). Pick one to complete what you typed. `"dari.terminal.suggest.ctrlSpace": false` leaves Ctrl+Space to the shell.
  - Only lines the shell echoed are remembered, so a password typed at a prompt never is; neither are lines starting with a space, or lines that look like they hold a password or token (`--password=…`, `TOKEN=…`, `user:pass@` …). Turn remembering off with `"dari.terminal.suggest.history": false`, forget with **Clear Command History…**; `dari.terminal.suggest.historySize` (500 per host).
  - The line is followed from the keys you type. After keys the shell handles itself (arrows, Tab, history search) nothing is suggested until the next Enter, and a choice from the list is typed at the cursor. No gray text in full-screen programs (vim, less, top). With a right-side prompt (zsh `RPROMPT`) the right prompt may disappear while gray text shows. Nothing is installed on the server.
- Right-click a terminal tab: **Reconnect**, **Open Current Remote Path in Explorer**, **Copy Current Remote Path**, and for quick-connect terminals **Save as Host**
- Choose **SSH** from the menu next to `+` in the terminal panel to pick a host and open it right away.
- Login scripts: automatically type input when a given string appears in the output (e.g. a password after `sudo su -`)
  ```jsonc
  "loginScripts": [ { "expect": "$ ", "send": "sudo -i" }, { "expect": "password for", "send": "…" } ]
  ```
- When the connection ends (`onSessionEnd`): `auto` (default) / `keep` / `close` / `reconnect` (reconnects automatically after 1, 2, 5, 10 and 20 seconds when the connection drops)
- Agent forwarding (`agentForward: true`, or `ForwardAgent yes` in `~/.ssh/config`): lets the server use your keys. Enable it only for servers you trust.
- If Backspace shows up as `^H` / `^?` on the remote host, edit the host and change **Backspace key**.
- **Current path tracking**: if the remote shell reports its current directory via OSC 7, the "current remote path" commands follow it. Example for bash:
  ```bash
  PROMPT_COMMAND='printf "\033]7;file://%s%s\007" "$HOSTNAME" "$PWD"'
  ```
  zsh (`~/.zshrc`): `precmd() { printf '\e]7;file://%s%s\a' "$HOST" "$PWD" }` · fish (`~/.config/fish/config.fish`): `function __osc7 --on-variable PWD; printf '\e]7;file://%s%s\a' (hostname) "$PWD"; end`
- **Remember the last folder** (`rememberCwd: true`, also in Edit Host): new terminals start where the last terminal of that host was. Needs current path tracking.
- **sudo password**: when `sudo` asks for the password of the user you logged in as and that host's password is saved, a notification offers to enter it. It is typed only when you click **Enter password**, and only if nothing happened in the terminal since. If sudo rejects it, it is not offered again in that terminal. Turn it off with `"dari.terminal.sudoPassword": "never"`.
- **After a window reload**: SSH terminals cannot survive a reload, so the ones that were open are offered again (in the same folder when known). `"dari.terminal.restore"`: `ask` (default) / `always` / `never`.

## Import from Tabby

Hosts view → **…** → **Import from Tabby…** reads Tabby's `config.yaml` (found automatically, or pick the file) and adds its SSH profiles: groups, jump hosts, proxies, port forwards, login scripts, keys, algorithms and session options. Profiles already in your list are skipped. Passwords stay in Tabby — you are asked once on the first connection. If Tabby's config is encrypted (vault), turn that off in Tabby first.

## Import from an Ansible inventory or CSV

**Import Hosts from Ansible Inventory / CSV…** (command palette, Hosts view → **…**, or right-click a group or "My hosts") adds many hosts at once. Choose a file, paste from the clipboard, or use the active editor (its selection, or the whole document); the format is detected from the file name or the text:

- **Ansible INI** — `[web]` groups, `[prod:children]`, `[prod:vars]`, `[all:vars]`, host ranges (`web[01:03].example.com`, `db-[a:c]`, `[1:9:2]`), `host:port`, inline variables.
- **Ansible YAML** — `all:` / `children:` / `hosts:` / `vars:` (read with a safe schema; `!vault` values are recognised, never decrypted).
- **CSV** — a header row with columns such as `name`, `host`, `port`, `user`, `group`, `identityFile`, `jumpHost`, `proxyCommand` (common aliases like `hostname`, `username`, `key`, `proxyJump` work too); `,` `;` or tab, quoted fields, a BOM.

A preview lists the hosts by their target group (`user@host:port`, jump host, key, "already in the host list", how many values were left out); untick what you don't want, then choose the group to import into — the inventory groups become sub-groups (`[prod:children] web` → `<group>/prod/web`). Started from a group, the hosts go under that group directly.

Mapped variables: `ansible_host`, `ansible_port`, `ansible_user`, `ansible_ssh_private_key_file`, and from `ansible_ssh_common_args` / `ansible_ssh_extra_args` the options Dari has (`-o ProxyJump=…` / `-J`, `-o ProxyCommand=…`, `-i`, `-p`, `-l`, `-A`). Precedence is Ansible's: `all:vars` < parent group < child group < host. Hosts with `ansible_connection` other than SSH (e.g. `local`) are left out. **Secrets are never stored** — `ansible_password`, `ansible_become_pass`, vault blobs and password columns are skipped, you are asked for the password on the first connection. A read-only summary lists what was skipped (by name, never values), Jinja templates that were not evaluated, other ssh options, and malformed lines with their line numbers.

A host with the same address, port and user as one already in your list is skipped, or — after one question — updated (its key, jump host and proxy command; name and group stay). An inventory encrypted with `ansible-vault` must be decrypted first. Run it without prompts with `{ file | text, format, hosts, group, duplicates: "skip" | "update", show }`; it returns what was added, updated and skipped.

## Export to SSH config

**Export Hosts to SSH Config…** (command palette, Hosts view → **…**, or right-click a host, group or "My hosts") writes your hosts as OpenSSH `Host` blocks, so plain `ssh web-1`, `scp` and VS Code Remote-SSH can use them too. Pick the hosts (from a host or group, those are taken directly), then where to:

- **Update ~/.ssh/config** (or the file in `dari.sshConfigPath`) / **Another file…** — the hosts go between `# >>> Dari SSH >>>` and `# <<< Dari SSH <<<`. Exporting again replaces only that block; the rest of the file, its line endings and a BOM stay as they are, and the previous file is kept as `<file>.dari-backup`. A new block goes above your first `Host` / `Match` section, so a later `Host *` doesn't override its values. Dari doesn't list the hosts in that block a second time.
- **Copy to clipboard** / **Open as a new document**.

The alias is the host name in lower case with anything but letters, digits, `.`, `_` and `-` replaced (`Web Server 1` → `web-server-1`), made unique. Written: `HostName`, `Port`, `User`, `IdentityFile` (+ `IdentitiesOnly` for "Private key"), `PreferredAuthentications` for a fixed auth method, `ProxyJump` (jump hosts by their exported alias; jump hosts that aren't selected are exported too), `ProxyCommand`, `ForwardAgent`, `ForwardX11`, `LocalForward` / `RemoteForward` / `DynamicForward`, `ServerAliveInterval` / `ServerAliveCountMax`, `ConnectTimeout`, `KexAlgorithms` / `Ciphers` / `HostKeyAlgorithms` / `MACs`, `Compression`. What OpenSSH can't express becomes a `# Dari: …` comment: a SOCKS/HTTP proxy (with a commented `ProxyCommand nc -X …` line for an OpenBSD netcat on your PC), the start folder (a commented `RemoteCommand`, since it would break scp and Remote-SSH), login scripts, terminal options. Passwords are never written. Hosts from `~/.ssh/config` are not ticked, as they are already there.

## FTP / FTPS hosts

For servers that only offer FTP (web hosting, NAS, devices), add a host with `"protocol": "ftps"`, or pick **Protocol** in the host editor. These hosts have **files only**: **Open Remote Folder**, **Open Remote File**, editing and saving, upload and download in the Explorer, dropping files on a remote folder. Terminals, port forwarding, server tools and archive (tar) transfers need SSH, so they are not offered (and say so if started another way). Nothing is installed on the server; it only needs its FTP server.

```jsonc
"dari.hosts": [
  { "id": "web-ftp", "name": "Web hosting", "host": "ftp.example.com", "protocol": "ftps", "user": "web", "remotePath": "/public_html" }
]
```

- `protocol`: `ftps` — explicit TLS (AUTH TLS, port 21; recommended), `ftps-implicit` — TLS from the start (port 990), `ftp` — no encryption (port 21). Plain FTP asks once per window before connecting, because the password and the files can be read on the network.
- Password: asked on first use and saved in the OS keychain like SSH passwords (**Save Password** / **Delete Password** work too). An authentication profile works as well.
- Certificates: one the system trusts is used without a question. Otherwise (self-signed, wrong name, expired) you see its SHA-256 fingerprint and decide once — before the password is sent. Pin one ahead of time with `"dari.ftp.trustedCertificates": { "ftp.example.com:21": "AA:BB:…" }` (user settings).
- A certificate that differs from the trusted one is **refused**, like a changed SSH host key: the password is not sent and the dialog has no button to trust it. If you know why it changed (for example, it was renewed), run **Replace Trusted FTPS Certificate…** (host list right-click on an FTPS host, the Command Palette, or the button in that dialog): it fetches the certificate again without logging in, shows the trusted and the new SHA-256 fingerprint, and trusts the new one only after you confirm. A fingerprint pinned in `dari.ftp.trustedCertificates` is not changed from there; edit the setting. `executeCommand('dari.replaceFtpCertificate', { profileId, action: 'check' })` only reports what the server shows.
- Passive mode only (works through NAT and most firewalls). Files are saved in place, keeping their permissions on the server. Changes on the server are picked up by the same polling as SFTP. If the server closes an idle connection, the next file operation connects again.

## GMTerminal (SSH bastion)

If your servers sit behind a GMTerminal bastion, the **GMTerminal Assets** view lists what you may open there, and opens it without typing selectors or passwords. Nothing is installed on the servers or the bastion; Dari SSH uses GMTerminal's self API and its SSH listener.

1. **Add GMTerminal Server…** (the view's **+**): the server address (`https://gmt.example.com`) and a personal API token from the web console (My account → API tokens). The token needs `self.read` to list your assets; add `self.connect` to log in without a password. It is checked against the server, then kept in the OS keychain (never in settings).
2. The view shows each server's assets as **group → asset → account**, as the rules allow them right now. An asset in several groups shows under each. **Refresh** reloads them.
3. Click an account to open an SSH terminal through the bastion. Its menu also has **Open Remote Folder…** (`sftp://`, when the rules allow upload or download), **Add Port Forward…** (when they allow forwarding) and **Copy SSH User Name** (`alice#ops#<asset id>`, for OpenSSH).

How the login works:

- The host is made on the fly from `GET /api/v1/self/connect` (bastion host and port) and the selector `user#account#assetId`; it is not added to your host list. Remote folders opened from it reopen after a reload.
- With `self.connect`, Dari SSH asks the server for a **one-time connection token** (one use, one minute) at every login, reconnects included, and gives it as the password. It is never stored or logged. Without the scope, or if no token can be had, GMTerminal's own prompts appear (password, OTP, approval).
- The bastion's host key is checked against the keys the server lists (over its TLS connection), so there is no "trust this key?" question; a key it does not list is refused.
- Errors show as a row under the server: an expired or revoked token (click to set a new one), an unreachable server, or an untrusted TLS certificate (install the CA in the operating system, or set `NODE_EXTRA_CA_CERTS`). Plain `http://` is accepted only after a warning, except on this computer.
- **Remove Server…** deletes the token from the keychain; **Remove and revoke the token** also revokes it on the server.

### Links from the web console

GMTerminal can open an asset in VS Code with a link:

```
vscode://kopensource.dari-ssh/connect?server=https%3A%2F%2Fgmt.example.com&asset=web01&account=ops
```

`asset` and `account` take a name or an id; without `account`, the only account (or a pick). Any web page can open such a link, so:

- a link never carries a secret: one with a token or password parameter is refused. Dari SSH mints the connection token itself with the API token in your keychain.
- a server you have not registered is shown with its address and registered only if you say so (and type its API token)
- nothing connects before you confirm the account and asset, every time

## AI agents (Claude Code, Codex, Copilot)

Dari SSH can let AI agents work on your servers through a **local MCP server** inside VS Code. The agent never gets a password or key: it names a host, and Dari SSH connects with what is saved in the keychain, through your jump hosts and host key checks as usual.

1. **SSH: Choose Hosts for Agents…** — pick the hosts agents may see, each with a mode: **read only**, **ask** (every command or file change asks you), or **allow** (runs without asking, but dangerous commands such as `rm -rf`, `shutdown`, `mkfs` or `DROP DATABASE` still ask). Hosts not chosen are invisible to agents. Setting: `dari.agent.hosts`.
2. **SSH: Connect an Agent…** — starts the server on `127.0.0.1` and copies the setup for:
   - Claude Code: `claude mcp remove dari --scope user; claude mcp add --scope user --transport http dari <url> --header "Authorization: Bearer <token>"` — user scope, so Claude Code sees it in every folder; the old entry is replaced because the token changes on every connect
   - Codex: a `[mcp_servers.dari]` block for `~/.codex/config.toml` (`url`, `http_headers`)
   - Copilot (agent mode) finds it by itself in VS Code versions that support extension MCP servers.
3. Ask the agent, e.g. "check the disk and the failed services on web-1". Approvals show the client, the host, and the exact command — or the diff of a file write — with **Allow Once / Allow for This Session / Deny** (a dangerous command offers no "for this session"). **SSH: Disconnect Agents** stops the server; **SSH: Forget Agent Approvals** drops "for this session" answers.

What agents do shows as it happens: a dim one-line note in your SSH terminal of that host (only on screen: nothing goes to the shell), and the commands, output and outcome in an activity terminal of that host (**Agent Activity: web-1**) — click "see Agent Activity" in the note, or **SSH: Show Agent Activity**. `dari.agent.showActivity`: `terminal` (default), `single` (one activity terminal for all hosts), `activity` (only the activity terminals) or `off`. Nothing of it is saved.

The status bar shows **Agents: On / Off**; click it to turn the server on or off, copy a setup, choose hosts, or open the audit log (`dari.statusBar.agent` hides it). Run the server in one VS Code window: another window that finds it on the port (it checks with a challenge only the same token can answer, without sending the token) shows **Agents: Other Window** and starts no second server. The access token stays in the OS keychain and the port is reused, so an agent set up once reconnects after the server or VS Code restarts; **SSH: New Agent Access Token…** replaces the token (agents then need the setup again). `dari.agent.autoStart` turns the server on with VS Code.

Tools: `list_hosts`, `server_status`, `list_dir`, `read_file`, `tail_log` (reads: no question, except files that may hold keys or passwords — SSH and cloud keys, `.env`, private keys, `/etc/shadow`… — which ask every time, even on read-only hosts) and `run_command`, `write_file` (approved). Nothing is installed on the servers.

- The server only listens on `127.0.0.1`, needs the token (kept in the OS keychain, never logged) and refuses browser requests (`Origin`) and foreign `Host` headers. `dari.agent.port` fixes the port (default: a free one, reused on later starts).
- Every request is logged — client, tool, host, outcome — in the "Dari SSH" output and `agent-audit.log` in the extension's storage; no output data or secrets.
- Server output goes to the agent as data. A command an agent was tricked into still has to pass your approval.
- **allow** means you trust the agent on that host: the dangerous-command check reads the command text and cannot see through every trick (an encoded command, a script it wrote first). Use **ask** where that matters.
- If the remembered port is taken by another program or reserved by Windows (Hyper-V, WSL and Docker reserve port ranges at boot), the server moves to a free port with a new token (agents set up for the old port would send their token there). The copied setup command contains the token, so it also lands in your shell history; **New Agent Access Token…** replaces a token you think was seen.
- No `sudo` passwords: a command that needs one fails with a note.
- VS Code has to be running: the server lives in the extension.

## Old devices (algorithms)

Some routers and embedded devices only offer old algorithms. Add them per host (Edit Host → Connection, or settings), in OpenSSH syntax — `+` adds to the defaults, `-` removes, `^` puts first:

```jsonc
"algorithms": { "kex": "+diffie-hellman-group1-sha1", "serverHostKey": "+ssh-rsa", "cipher": "+aes128-cbc" }
```

`KexAlgorithms`, `HostKeyAlgorithms`, `Ciphers`, `MACs` and `Compression` in `~/.ssh/config` are read too. PuTTY keys (`.ppk`, version 2) work like OpenSSH keys.

## X11 forwarding

GUI programs started in an SSH terminal (`xeyes`, `gedit`, `wireshark`…) open their windows on this PC.

1. Run an X server on this PC: **VcXsrv** or **Xming** on Windows (start it with "Disable access control"), **XQuartz** on macOS; Linux desktops already have one.
2. Turn on **X11 forwarding** for the host (Edit Host → Connection, or `"x11": true`; `ForwardX11 yes` in `~/.ssh/config` works too).
3. The server needs `X11Forwarding yes` in sshd_config and the `xauth` program — standard OpenSSH server setup, nothing extension-specific. If the server refuses, the terminal opens without X11 and says why.

- The X server is taken from `dari.x11Display`, else `$DISPLAY`, else `localhost:0.0` on Windows.
- Like OpenSSH, the server only gets a random cookie; it is replaced by the real one from `xauth` when a program connects. Programs that don't present that cookie are refused.
- Remote programs can read what you type into their windows. Turn it on only for servers you trust.

## Files that need root (sudo)

Files you cannot write as the login user (for example `/etc/nginx/nginx.conf`) open read-only. To edit them, turn on **Use sudo for Files on This Host…** — the 🔓 button at the top of a read-only remote editor, right-click a remote file or folder in the Explorer, the host's **Server Tools** menu, or the Command Palette. Saving a file you may not write also offers **Save with sudo**.

- Only what the login user may not do goes through sudo: files you can read and write still use SFTP as yourself. Folders only root can read (e.g. `/root`) can be listed and opened too.
- It uses the server's own `sudo` to run the same shell commands as servers without SFTP (`sh`, `stat -c`, `cat`, `mv`) — nothing is installed. Passwordless sudo is used as is. When sudo wants a password, the saved SSH password of the login user is tried first, otherwise you are asked; it is kept in memory only (never saved) and sent to sudo on its standard input, never on a command line.
- Saving overwrites an existing file in place, after the new content has arrived completely (it waits in a new root-only temp file in `/tmp` meanwhile), so its owner, group, mode, ACLs and SELinux label stay as they were (like `sudoedit`). New files are created as root with mode 644.
- A file that is a symbolic link is not saved through sudo: root would write to whatever the link points to, and anyone who may change the folder could point it at `/etc/sudoers`. The error names the link's target — open the target path and save it there (`sudoedit` refuses links too).
- While it is on, the status bar shows **sudo: <host>** — click it (or **Stop Using sudo for Files**) to turn it off; files open read-only again. It also ends when you disconnect the host or close the window.
- With a password, every file operation that needs root checks the password again (`sudo -k`), so each shows up in the server's auth log. Changes inside folders only root can read are seen when you refresh, not by the automatic change check. Servers with `requiretty` in sudoers cannot be used (sudo runs only in a terminal there); use `sudoedit` in a terminal instead.
- Other extensions or tasks: `executeCommand('dari.useSudo', { host: 'web' })` turns it on (asking for the sudo password when the saved one does not work) and returns `{ ok, mode, problem }`; `dari.stopSudo` with `{ host }` turns it off.

## Local folder ↔ server folder

Work on a local copy and keep a server folder up to date:

1. Explorer → right-click a local folder → **Link with Server Folder…** → pick the host and the server folder.
2. Choose **Upload on save** (recommended): every saved file is uploaded; the status bar shows **Uploaded** for a moment (errors stay visible).
3. Right-click files or folders: **Upload to Server**, **Download from Server** (asks before overwriting), **Compare with Server Version** (diff editor).

`.git`, `node_modules`, `.vscode` and `.DS_Store` are skipped (`ignore` per link). Links live in your user settings (`dari.sync`), so a repository you open cannot choose where its files are uploaded. Manage them with **Linked Folders…** in the hosts view menu.

Linked folders stand out in the Explorer: blue name, badge **⇅** (upload on save) or **↑** (manual), and the host and server folder in the tooltip. Change the color with `workbench.colorCustomizations` → `"dari.linkedFolderForeground"`.

## Folder transfer as an archive (tar)

Folders with many small files (`node_modules`, logs, a source tree) are slow over SFTP, which fetches them one request at a time. These commands send the whole folder as one tar stream over the SSH connection instead, using the server's own `tar` (GNU, BusyBox or bsdtar — nothing is installed) and gzip when the server has it:

- **Download as Archive…**: Explorer → right-click a remote folder. **Extract into a local folder…** (like Download) or **Save as .tar.gz…**.
- **Upload to Server as Archive…**: Explorer → right-click a local folder → pick the host and the server folder it goes into. **Upload Folder…** on a remote folder also offers it when the chosen folder has 200 or more files and folders.
- Optionally leave out `.git`, `node_modules`, `.vscode`, `.DS_Store`. Symlinks stay links, permissions and modification times are kept (from Windows, files go up as 644 and folders as 755). An existing folder is merged only after you confirm.
- The notification shows bytes and items so far; **Cancel** closes the channel (what was already written stays).
- Extracting on this computer refuses unsafe archives (absolute paths, `..`, writing through a symlink). On Windows, symlinks need Developer Mode or administrator rights; the ones that could not be created are listed.
- No `tar` on the server, or tar fails: the error offers the file-by-file SFTP transfer. A full disk (on the server or here) and permission problems are named as such.

Scripts and other extensions: `executeCommand('dari.downloadArchive', sftpUri, undefined, { to: 'C:\\work', exclude: ['node_modules'] })` (or `saveAs: 'C:\\work\\x.tar.gz'`) and `executeCommand('dari.uploadArchive', localFolderUri, undefined, { host: 'web', remote: '/srv' })` return a summary (files, bytes, time). The folders, file names, `exclude` and `merge` skip the dialogs only in the extension's own tests; `host` always picks the host.

## Compare across hosts

Spot configuration drift between servers — e.g. `/etc/nginx/nginx.conf` on web1 vs web2.

- **A file**: in the Explorer, right-click an `sftp://` file (or use the editor tab's context menu) → **Compare with Another Host…** → pick the other host → keep the same path or choose another → VS Code's diff editor opens, titled `nginx.conf (web1 ↔ web2)`. From the Command Palette: pick the first host, a file, then the second host.
- **A folder**: the same command on an `sftp://` folder lists files only on one side, files that differ and how many are identical. Sizes and times are listed first (`find`, GNU or BusyBox); same size and same time counts as identical (like rsync), other files of the same size are compared by a content hash computed on each server (`sha256sum`, else `sha1sum`, `md5sum`, `cksum` — whichever both have). Nothing is downloaded. Picking a file opens its diff (the list stays open); **Open the report as text** shows everything. `.git` and `node_modules` are skipped and folders deeper than 10 levels are not entered (settings `dari.hostDiff.exclude`, `dari.hostDiff.maxDepth`); at most 20,000 files per side.
- **Many hosts**: right-click a file → **Compare on All Hosts…** → the hosts of its group are picked (add or remove any) → a read-only report groups the hosts by identical content, most common version first, so an outlier stands out; hosts without the file or that could not be reached are listed apart.

Files the account cannot read are shown as not compared — nothing uses `sudo`. Other extensions or tasks: `executeCommand('dari.compareWithHost', { hostA: 'web1', pathA: '/etc/nginx', hostB: 'web2', pathB: '/etc/nginx', action: 'report' })` returns the differences (for a file: both hashes) and `executeCommand('dari.compareOnAllHosts', { host: 'web1', path: '/etc/nginx/nginx.conf', hosts: ['web2', 'web3'], action: 'report' })` the grouping, without showing anything.

## Server status

Right-click a host → **Server Tools** → **Server Status** (or `SSH: Server Status`): CPU, memory, swap, load average, uptime, disks and the busiest processes, refreshed every 3 seconds while the panel is visible (**Pause** stops it). One short command per refresh reads `/proc` and runs `df` — nothing is installed, and it works on BusyBox servers too. Servers without Linux `/proc` (macOS, BSD) show their disks only.

The status bar shows the same at a glance for the **current server** — the host of the active SSH terminal or `sftp://` file: `CPU 23%  MEM 54%  DISK 71%` (root file system), highlighted at 90% or more, details in the tooltip, click for the panel. Only connected hosts are read (every 5 seconds, 30 in the background); it never connects by itself. With a local terminal or none, it shows **this PC** instead (desktop icon, system disk). Settings: `dari.statusBar.serverStatus`, `dari.statusBar.localStatus`.

The host list shows the same numbers next to **every connected host**: `● CPU 12% · MEM 40% · DISK 71%` (MEM and DISK first, CPU from the second sample). A host at 90% or more gets a warning icon and color (theme color `dari.hostStatusWarningForeground`); the tooltip has memory used/total, the disk and the time of the sample. One short command per connected host about every 30 seconds while VS Code is focused (2 minutes in the background); hosts that are not connected are never read. Setting: `dari.hostList.showStatus`.

## Fleet overview

The health of many hosts in one table: Command Palette **SSH: Fleet Overview…** (or the host list's **…** menu) → pick hosts, groups (with their sub-groups) or **All hosts**; right-click a group to check it at once. Up to 5 hosts are read at a time over their shared connections (like **Run Command on Hosts**), one short read-only script each — the Server Status script plus `date`, `systemctl list-units --state=failed` and the reboot flags. Nothing is installed; BusyBox servers and servers without systemd work too.

A read-only tab shows one row per host, **worst first**: OS, uptime, load against the CPU count, memory and swap use, the fullest file system, failed systemd units, a pending reboot (`/var/run/reboot-required` with the packages that asked for it, openSUSE's `/run/reboot-needed`, a newer RPM kernel, Arch's running kernel removed) and how far the server clock is off from this PC. Bad values are marked `!` (warning) or `!!` (critical) — disk and memory 80/90%, swap 50/80%, load per CPU 1/2, clock 5/60 seconds; a failed unit or a pending reboot is a warning — and explained under **Details**. A host that cannot be read gets a row with the reason (**auth failed**, **timed out**, **unreachable**) instead of stopping the run; cancel from the progress notification.

The tab's **Refresh** button reads the same hosts again; **Open Server Status of a Host…** lists the rows and opens the [Server Status](#server-status) panel of the one you pick. Scripts and other extensions: `executeCommand('dari.fleetOverview', { hosts: ['web1', 'web2'] })` (names or ids; also `profileIds`, `group: 'Prod'`, `all: true`, `show: false` for no tab) returns the rows, worst first.

## Docker containers

Right-click a host → **Server Tools** → **Docker Containers…**: the containers of the server (running first) with image, status and ports. Pick one for:

- **Follow logs** — `docker logs -f` in a terminal tab, with the same keys as Follow File (**/** filter, **Enter** mark, **Ctrl+C** stop)
- **Open a shell in the container** — `docker exec -it` (bash when the container has it, otherwise sh)
- **Start / Stop / Restart** (stop and restart ask first), **Details** (`docker inspect` as JSON in a read-only tab), **Copy container id**

The buttons on each row open the logs or a shell directly. It uses the server's own `docker` command. If the account may not use the Docker socket, passwordless `sudo -n docker` is tried; otherwise you are told how to give the account access. Keybindings can run an action directly: `{ "command": "dari.dockerContainers", "args": { "host": "web", "container": "nginx", "action": "logs" } }` (actions: logs, shell, start, stop, restart, inspect, copyId). Start, stop and restart open the container's action menu, as in the list.

## Docker Compose projects

Right-click a host → **Server Tools** → **Docker Compose Projects…** (or the layers button in the Docker containers list): the compose projects of the server, found from the labels compose puts on its containers, so the list works even without the compose command. Each project shows its services, how many containers run (`3/4 running`), unhealthy containers, and its compose files. Pick one for:

- **Open the compose file** — as an `sftp://` editor, so you can edit and save it
- **Up** (`up -d`), **Restart**, **Pull images**, **Status** (`ps`) — run with a progress notification; compose's output opens in a read-only tab
- **Follow logs** — `logs -f --tail 200` in a terminal tab (**Ctrl+C** stops, like the container logs)
- **Down** — asks first; containers and networks are removed, **volumes are kept**
- **Down and delete volumes** (`down -v`) — a separate action with a strong warning, and you type the project name to confirm
- the containers of the project, each with the usual container actions

Commands run in the project's folder with its files: `docker compose` (v2 plugin) if the server has it, otherwise `docker-compose`, with `--project-directory`, `-f` for each compose file and `-p <project>`. If the server has neither, the project is read-only (you are told why; nothing is installed). Docker permissions are handled like the containers list (docker group, or passwordless `sudo -n`). Keybindings can run an action directly: `{ "command": "dari.dockerCompose", "args": { "host": "web", "project": "shop", "action": "logs" } }` (actions: open, up, restart, pull, ps, logs, down; `downVolumes` always asks). Actions other than open, ps and logs open the project's action menu, as in the list.

## Services (systemd)

Right-click a host → **Server Tools** → **Services (systemd)…**: the services of the server, failed first, then running, with their description and whether they start at boot. Inactive services of systemd itself are hidden until you press the eye button. Pick one for:

- **Follow the journal** — `journalctl -f -u` in a terminal tab, with the same keys as Follow File (**/** filter, **Enter** mark, **Ctrl+C** stop)
- **Status** — `systemctl status` in a read-only tab (closing it never asks to save)
- **Start / Stop / Restart / Reload**, **Enable / Disable** (start at boot or not) — stop, restart and disable ask first; stopping the SSH server itself warns that new SSH connections will fail
- **Show the unit file** (`systemctl cat`), **Copy the service name**

It uses the server's own `systemctl` and `journalctl`. Listing works for any account; changes need root, so other accounts use passwordless `sudo -n`. When sudo wants a password, you are offered to run `sudo systemctl …` in a terminal, where sudo can ask (and the saved SSH password can be offered). Accounts outside the `adm` / `systemd-journal` groups read the journal through `sudo -n` when allowed. Keybindings can run an action directly: `{ "command": "dari.services", "args": { "host": "web", "service": "nginx", "action": "restart" } }` (actions: journal, status, start, stop, restart, reload, enable, disable, cat, copy). Actions that change the service open its action menu, as in the list.

## Listening ports

Right-click a host → **Server Tools** → **Listening Ports…**: the TCP ports programs listen on at the server, with the program (and its command line) and who can reach it (only the server itself, or all networks). Pick a port to forward it to this PC — the same port number when it is free here, otherwise the next free one — then open it in the browser or copy the address. The globe button forwards and opens the browser at once; ports already forwarded are marked, and their forward can be stopped from the list.

The ports are read from the kernel (`/proc/net/tcp`), so `ss`, `netstat` or `lsof` are not needed (BusyBox and minimal containers work). Programs of other accounts are shown by their owner only, unless you log in as root. Keybindings can open the list for a host: `{ "command": "dari.serverPorts", "args": { "host": "web" } }`. A `port` (with `action`: forward or open) forwards directly and returns the port on this PC only in the extension's own tests.

## Disk usage

Right-click a remote folder in the Explorer (or a host → **Server Tools**) → **Disk Usage…**: what fills the folder, largest first, with a bar for each share. It is measured on the server with `du`, so nothing is downloaded. Open a folder to go down, **..** to go back up (results are kept while the list is open). The top line shows the total and the disk the folder is on (used, size, free). Other disks mounted inside are marked — open one to measure it.

Buttons on each row: open a terminal there, copy the path, and **delete** — after a confirmation with the size, it is removed on the server with `rm -rf` (no trash). Deleting is offered only two levels down or deeper (`/var/log/old`, never `/var` or `/`) and never inside `/proc`, `/sys`, `/dev` or `/run`. Folders the account cannot read are counted and shown, since their size is missing from the total.

## Processes

Right-click a host → **Server Tools** → **Processes…** (or **All processes…** in the server status panel): every process of the server, busiest first — CPU measured over one second, memory, owner, pid and command line. Type to filter by name, user or command; the button at the top sorts by memory instead. Pick a process for **End (SIGTERM)**, **Force (SIGKILL)**, or copying its pid or command line; the button on each row ends it directly.

Ending asks first and shows the command line. Before sending the signal, the server checks that the pid still belongs to the same process (pids are reused), then waits up to 3 seconds: if it is still running, you are offered SIGKILL. Processes of other accounts go through passwordless `sudo -n`; when sudo wants a password, you are offered to run `sudo kill` in a terminal. Everything is read from `/proc` (GNU and BusyBox alike). Keybindings and other extensions: `{ "command": "dari.processes", "args": { "host": "web", "pid": 1234, "signal": "TERM" } }` asks before it ends that process.

## Crontab

Right-click a host → **Server Tools** → **Edit Crontab…** → your account, root or another account (those two through passwordless `sudo -n`): the crontab opens in an editor tab, with a commented template when there is none yet. **Save (Ctrl+S)** installs it with the server's own `crontab -`.

- Every line shows its next run times above it, in the server's time zone; hover a line for what each field means and the next five runs; `@reboot` lines say they run when the server starts.
- Mistakes (hour 25, a missing command, an unknown `@shortcut`) are underlined while you type, and saving refuses them — BusyBox `crontab` would install them as they are.
- If the crontab was changed on the server since you opened it, saving shows VS Code's usual "newer on disk" choice (compare or overwrite) instead of silently replacing it.
- The same next runs, hovers and checks work for any crontab file you open: `/etc/crontab` and `/etc/cron.d/*` over SFTP (with their user column), or local files. They get crontab colouring too.

On BusyBox servers (Alpine) `crontab` only works for root; the error says so.

## Timers (systemd)

Right-click a host → **Server Tools** → **Timers (systemd)…**: the systemd timers of the server — those whose service failed last time first, then by next run — with the schedule as written in the unit file (`OnCalendar=…`, `OnBootSec=…`, `OnUnitActiveSec=…`), next run and time left, last run, whether the timer is enabled, and how the activated service's last run ended (exit code). Disabled timers that are not loaded are listed too. Pick one for:

- **Service status** (`systemctl status` in a read-only tab), **Follow the service journal** (`journalctl -f -u`, same keys as Follow File) — also as buttons on each row
- **Run now** — starts the activated service right away (`systemctl start backup.service`); a failure offers the journal and the status
- **Start / Stop the timer**, **Enable / Disable** (start at boot or not) — stop and disable ask first
- **Show the unit files** (`systemctl cat` of the timer and its service), **Copy the timer name**

It uses the server's own `systemctl` (plain columns of `list-timers` and `systemctl show`, so older systemd without `-o json` works too). Listing works for any account; changes go through passwordless `sudo -n` for other accounts than root, or a terminal where sudo can ask for the password, like **Services**. Other extensions and tasks: `executeCommand('dari.timers', { host: 'web', action: 'report' })` returns the list without showing anything; `{ host: 'web', timer: 'backup', action: 'status' }` runs an action (actions: status, journal, run, start, stop, enable, disable, cat, copy; the ones that change the timer open its action menu, as in the list).

## Package updates

Right-click a host → **Server Tools** → **Package Updates…**: the packages with a newer version, current → new, security updates first (apt, dnf), whether a reboot is pending and how old the package lists are. Works with apt, dnf, yum, apk, zypper and pacman, and needs no root to look.

- **Refresh the package lists** (top button): runs `apt-get update` / `apk update` / `zypper refresh` right away as root or with passwordless `sudo -n`, otherwise in a terminal where sudo can ask; dnf and yum refresh into your own cache.
- **Upgrade everything** (top button) or one package (row button) always opens a terminal: the package manager shows what it will do and asks, and you see the output.
- Other extensions or tasks: `executeCommand('dari.packageUpdates', { host: 'web', action: 'report' })` returns the report without showing anything.

## Login history

Right-click a host → **Server Tools** → **Login History…**: one list with three parts, nothing changed on the server.

- **Logged in now** (`who`): user, terminal, address and since when; sessions from the address this connection comes from are marked.
- **Recent logins** (`last`, the wtmp file): the last 50, with when they ended, and reboots. Containers and Alpine often keep no wtmp; the list says so.
- **Failed SSH logins** of the last 7 days, by source address: attempts, last time and the user names tried (top 20; **Open as text** at the top lists them all). Read from the systemd journal, else `/var/log/auth.log`, `/var/log/secure` or `/var/log/messages`, else `lastb`. These usually need root or the `adm` / `systemd-journal` group: the account's own access is tried first, then passwordless `sudo -n` (it never asks for a password); otherwise the list says which logs it could not read.

Selecting a row copies it (the address for failed logins). Other extensions or tasks: `executeCommand('dari.loginHistory', { host: 'web', action: 'report' })` returns the parsed history without showing anything.

## Recent errors

Right-click a host → **Server Tools** → **Recent Errors…**: the error-level log messages (emerg, alert, crit, err) of the last 24 hours, grouped by where they come from — the systemd unit, else the program's syslog name, and the kernel — most messages first, with the count, the last time and the newest message. Nothing is changed or installed on the server.

- **Time range** (top button): last hour, 24 hours or 7 days.
- Read from the systemd journal (`journalctl -p err`, which also has the kernel's messages), else `/var/log/syslog` or `/var/log/messages` (BusyBox syslogd writes the severity, like `user.err`; logs without one are matched by words like "error", "fail" or "fatal", and the list says so), else BusyBox `logread`; without the journal, kernel errors come from `dmesg`. At most the newest 5000 messages are read.
- The system log usually needs root or the `adm` / `systemd-journal` group (other accounts only see their own messages): the account's own access is tried first, then passwordless `sudo -n` (it never asks for a password); otherwise the list says what it could not read.
- Pick a group to open all its lines in a read-only tab; for a systemd unit you are offered **Follow the journal** (also the button on its row). **Open as text** (top) opens everything.

Other extensions or tasks: `executeCommand('dari.recentErrors', { host: 'web', action: 'report', hours: 24 })` returns the parsed groups without showing anything.

## TLS certificates

Right-click a host → **Server Tools** → **TLS Certificates…**: the certificates the server uses and how many days are left, soonest first — a warning under 30 days, an error once expired. The top line sums it up ("3 certificates · 1 expires in 12 days"). Read-only, and nothing is installed on the server.

- **Ports**: every listening TCP port gets a TLS handshake through the SSH connection (like a forward), and the certificate is read here in VS Code, so the server needs no tool at all. Names from the nginx / Apache configs and from the certificates are sent as SNI, which finds the other sites on the same port. If the server does not allow TCP forwarding, its own `openssl s_client` is used instead; without either, ports are skipped and the list says so.
- **Files**: `/etc/letsencrypt/live/*/cert.pem` and the files named by `ssl_certificate` (nginx) and `SSLCertificateFile` (Apache). The Let's Encrypt folders are root's: the account's own access first, then passwordless `sudo -n` (`ls`, `cat`; it never asks for a password), otherwise they are listed as not readable. The CA store (`/etc/ssl/certs`) is not looked at.
- Each row: name, days left and expiry date, where it was found (port, site name, file), issuer or *self-signed*. Picking one opens the details (alternative names, issuer, validity, key, SHA-256, PEM) in a read-only tab; **Open as text** at the top shows them all.

Other extensions or tasks: `executeCommand('dari.tlsCertificates', { host: 'web', action: 'report' })` returns the certificates without showing anything.

## Firewall

Right-click a host → **Server Tools** → **Firewall…**: which firewall the server uses — ufw, firewalld, nftables or iptables (legacy or nf_tables) — and whether it is active, the default policies (incoming / outgoing), and the rules: port and protocol, action, source, zone (firewalld), IPv6. **Show the full ruleset** opens what the firewall printed in a read-only tab. Nothing is changed or installed on the server.

- Reading the rules needs root: the account's own access is tried first, then passwordless `sudo -n` (it never asks for a password). If sudo wants a password, it offers to run the read command (e.g. `sudo ufw status verbose`) in a terminal where sudo can ask.
- **Ports to check** compares the rules with the ports programs listen on: a program listening on the network that the firewall blocks (or lets in from some sources only), and a port the firewall opens to everyone with nothing listening. Best effort: rules it cannot read (jumps to other chains, unusual matches) are left out rather than guessed.
- Changes are typed into an SSH terminal and **not run**: you check the command and press Enter. **Allow a port…** (e.g. `sudo ufw allow 8080/tcp`, `sudo firewall-cmd --permanent --zone=public --add-port=8080/tcp && sudo firewall-cmd --reload`, `sudo nft insert rule …`, `sudo iptables -I INPUT …`), **Delete this rule** (row button: `sudo ufw delete 3`, `--remove-port`, `nft delete rule … handle 7`, `iptables -D …`), and **Turn on ufw** (allows the SSH port first). Deleting a rule that lets the SSH port in (or keeps established connections) asks first, since it could lock you out. nftables and iptables changes last until the next reboot unless you save them.
- Other extensions or tasks: `executeCommand('dari.firewall', { host: 'web', action: 'report' })` returns the parsed firewall and the port check without showing anything.

## Host keys

Trusted host keys live in `~/.ssh/known_hosts`, shared with the `ssh` command (the extension storage is used only when that file cannot be written). A changed key is never accepted while connecting.

- **Manage Host Keys…** (`...` menu of the host list, or the Command Palette): every stored key with its host (`host` or `[host]:port`; hashed `|1|…` entries are shown with the host they match), key type, SHA256 fingerprint, where it is stored (file and line, or the extension storage) and which hosts use it. Type to filter. Per entry: **Copy fingerprint**, **Re-check now** and **Remove…**.
- **Re-check now** connects without logging in (jump hosts and proxies as usual) and compares the key the server shows with the stored one. If it differs — typically because the server was reinstalled — both fingerprints are shown and **Replace key** removes the host's old keys and trusts the new one, only after you confirm.
- **Forget Host Key** (host right-click): removes every stored key of that host, like `ssh-keygen -R`; `@revoked` / `@cert-authority` lines and wildcard entries are left alone.
- When a connection is refused because the host key changed, the warning offers **Manage host keys…** for that host.
- Every change to `known_hosts` is confirmed first and keeps the previous file as `known_hosts.old`.
- Other extensions or tasks: `executeCommand('dari.manageHostKeys', { host: 'web', action: 'list' | 'recheck' | 'replace' | 'forget' })` returns the result without showing anything for `list` and `recheck`; `replace` and `forget` ask first, as in the list.

## Network

Right-click a host → **Server Tools** → **Network…**: the server's network in one list, read-only and with nothing installed.

- **Interfaces**: state, MAC, MTU, RX/TX bytes and every IPv4/IPv6 address with its prefix; the interface this SSH connection came in on is marked. Read with `ip -j addr` (iproute2), else `ip -o addr` (older iproute2, BusyBox), else `/sys/class/net`, `/proc/net/if_inet6` and `ifconfig` (BusyBox or net-tools) or `/proc/net/fib_trie` — minimal images often have neither `ip` nor `ifconfig`.
- **Routes** and the **default gateway** (IPv4 and IPv6) from `ip route`, else `/proc/net/route` and `/proc/net/ipv6_route`.
- **DNS** from `/etc/resolv.conf`: name servers and search domains. When it points at systemd-resolved's stub (127.0.0.53), the real upstream servers too, from `/run/systemd/resolve/resolv.conf` or `resolvectl`.
- **Host name** and the `/etc/hosts` entries (in the text report).
- **Can the server reach host:port?** (first row, or the plug button): enter `host:port`, `[IPv6]:port` or an `http(s)://` URL. The server resolves the name (`getent ahosts`, else `nslookup`) and tries a TCP connection for 3 seconds with the first tool it already has: `curl --connect-timeout` for URLs, bash's `/dev/tcp` (under `timeout 3`, or a watchdog when there is no `timeout`), `nc -z -w 3`, perl or python3. The answer says reachable (time, HTTP status for URLs), connection refused, no answer (firewall) or unknown name, with the addresses and the tool used.

Selecting an address, gateway or DNS server copies it; **Open as text** at the top shows the whole report. Other extensions or tasks: `executeCommand('dari.network', { host: 'web', action: 'report' })` returns the parsed report, `{ host: 'web', action: 'reach', target: 'db.internal:5432' }` the reachability result, without showing anything.

## User accounts

Right-click a host → **Server Tools** → **User Accounts…**: who has an account on the server, read-only. The top line sums it up ("5 people, 2 can use sudo, 30 system accounts hidden").

- **Accounts** from `getent passwd` (so LDAP / SSSD accounts show up too, marked *directory*; at most 5000), else `/etc/passwd`: name, uid, shell, full name. **People** are root and accounts with a login shell and a uid from `UID_MIN` (`/etc/login.defs`, else 1000); system accounts with a login shell (e.g. `postgres` with bash) are listed after them, the others (nologin / false) are behind the eye button. The account of this connection is marked *you*.
- **Groups** (primary first) from `getent group`. **sudo**: who may use it and how (all commands or some, with or without a password), from the rules in `/etc/sudoers` and `/etc/sudoers.d` (group rules, `User_Alias`, files sudo skips); when they are not readable, members of `sudo`, `wheel` or `admin` are shown as *rules not readable*, and your own rights come from `sudo -n -l`.
- **Last login** from `lastlog2` or `lastlog` (removed in newer util-linux), else the wtmp file (`last`). **Password / account state** from `/etc/shadow`, reduced on the server to a state (no hash leaves it): password locked, no password (SSH keys only), empty password, must be changed, expired, account expired (no login at all). **SSH keys**: the number of entries in each account's `~/.ssh/authorized_keys`, with fingerprints (`ssh-keygen -lf`) in the details. Only the default key file is looked at (`AuthorizedKeysFile` is not read).
- `/etc/shadow`, the sudoers files and other people's keys need root: they are read with passwordless `sudo -n` when the account may (it never asks for a password), otherwise they show as unknown / not readable.
- Pick an account to open its details in a read-only tab, with the commands that would change it. **Copy** (row button) copies the name; **Change (in a terminal)…** (row button) and **New account** (top) type a command such as `sudo usermod -L alice`, `sudo usermod -aG sudo alice` (BusyBox: `sudo passwd -l`, `sudo addgroup alice wheel`) or `sudo useradd -m bob && sudo passwd bob` into an SSH terminal after you confirm — it is **not run**: you check it and press Enter. The extension itself changes nothing. **Open as text** (top) shows all accounts as a table.

Other extensions or tasks: `executeCommand('dari.userAccounts', { host: 'web', action: 'report' })` returns the parsed accounts without showing anything.

## Authorized keys

Right-click a host → **Server Tools** → **Authorized Keys…**: the SSH keys that may log in as your account (`~/.ssh/authorized_keys`, and `authorized_keys2` if there is one). The top line sums it up ("3 keys · this connection: key id_ed25519 · password login off").

- Every key with its type and size, comment, SHA256 fingerprint (the same as `ssh-keygen -lf`, computed on this PC) and options (`from="…"`, `command="…"`, `restrict`, `no-pty`…; commas inside quotes are fine). ★ marks the key this connection logged in with (a key file or a key from the SSH agent); keys that match a `.pub` file in your `~/.ssh` are named. Comment lines are shown, and lines that are not valid keys (cut off, unknown type, unclosed quote, unknown option) are listed with the reason instead of being dropped.
- **Add a key…** (top): a `.pub` file from `~/.ssh`, another file, or pasted text. It is checked first (options in front are kept) and you confirm; keys that are already there are skipped.
- **Remove…** (row button, or pick a key): asks first. Removing the key you logged in with, or the last key, comes with a strong warning unless password login is known to work (from `sshd_config` and `sshd_config.d`, or because this connection used a password). Removing the last key when that would surely lock you out (password login off, or the key in use and password login unknown) is refused: add another key first.
- Changes are written safely: a temp file in `~/.ssh` with the old mode and group, the old file kept as `authorized_keys.dari-bak`, then renamed over it. If the file changed on the server since it was read, nothing is written (its hash is checked again right before the rename). Symbolic links and files owned by another account are left alone.
- **Open as text** (top) shows the file in a read-only tab. **Another account…** (top) shows someone else's keys, read as root or with passwordless `sudo -n` (it never asks for a password) — only shown, never changed.
- Only the default files are managed; if `AuthorizedKeysFile` in `sshd_config` names other files, or `PubkeyAuthentication` is off, the top line says so. Nothing is installed on the server (`sh`, `cat`, `stat`, `sha256sum` or `cksum`, `cp`, `mv`).

Other extensions or tasks: `executeCommand('dari.authorizedKeys', { host: 'web', action: 'report' })` returns the parsed files and the key in use; `action: 'add'` with `key` (text) or `keyFile`, `action: 'remove'` with `fingerprint` (a risky removal needs `force: true`; one that would lock you out is always refused), `user` for another account (read-only). `add` and `remove` ask first (and `force` is ignored) outside the extension's own tests.

## Web server (nginx / Apache)

Right-click a host → **Server Tools** → **Web Server (nginx / Apache)…**: the nginx and Apache of the server with their version, state (systemd's, or whether the process runs) and config test, and every site below them.

- **Sites**: nginx `server` blocks and Apache `<VirtualHost>` blocks with `listen` / addresses, `server_name` / `ServerName` + `ServerAlias`, `root` / `DocumentRoot`, proxy targets (`proxy_pass`, `ProxyPass`), the certificate (`ssl_certificate`, `SSLCertificateFile`) and the file and line. nginx's are read from `nginx -T` when the config test passes (includes followed), else from the config files themselves; Apache's from the config files, `apachectl -S` (`httpd -S` on RHEL) telling which ones are loaded. Debian's `sites-available` sites that are not enabled are listed too, marked "disabled". Without any VirtualHost, Apache's main server is shown with its `Listen` ports.
- **Open the config file** (row button): opens it at that block as an `sftp://` file you can edit and save.
- **Test the config** (`nginx -t`, `apachectl configtest`): the output opens in a read-only tab. **Reload** always tests first and refuses to reload when the test fails; then `systemctl reload` when systemd runs the server, else `nginx -s reload`, `apache2ctl graceful` (Debian) or `httpd -k graceful` (RHEL).
- **Enable / disable a site** (Debian layout): asks first, then the `sites-enabled` link for nginx or `a2ensite` / `a2dissite` for Apache, then a config test — and offers **Reload** when it passes, **Undo** when it fails (nothing is reloaded).
- **Follow the access / error log**: `tail -F` in a terminal (Ctrl+C stops it), through `sudo -n` when the log is root's.
- These need root, so other accounts use passwordless `sudo -n`; when sudo wants a password, the command (`sudo nginx -t && sudo systemctl reload nginx`) is offered in a terminal where sudo can ask. Without root, nginx cannot even run its test (it opens its pid file), so the list says "config test needs root" and reads the sites from the files. Nothing is installed on the server.

Other extensions or tasks: `executeCommand('dari.webServer', { host: 'web', action: 'report' })` returns the parsed servers and sites; `action: 'test' | 'reload'`, `'enable' | 'disable'` with `site` (a reload only with `reload: true`), `'open'` with `site` (or `file`, `line`), `'logs'` with `log` or `site`. `server: 'nginx' | 'apache'` picks the server when a host has both. `reload`, `enable` and `disable` open the menu instead, outside the extension's own tests.

## Search on the server

In the Explorer, right-click a remote folder → **Search Text on Server…** / **Search File Names on Server…** (also in the Command Palette under `SFTP:`).

- These run `find` and `grep` on the server, so unlike VS Code search (Ctrl+Shift+F) files are not downloaded one by one. Nothing needs to be installed on the server (GNU, BSD and BusyBox all work).
- Text: type it as is for plain text, or wrap it in `/regex/` for a regular expression. If it contains any uppercase letter, the search is case-sensitive.
- File names: `config` → files whose name contains config; wildcards such as `*.log` also work.
- Picking a result opens the file at that line. `.git` and `node_modules` are skipped (setting `dari.search.exclude`). Files larger than 10 MB and binary files are excluded from text search.
- Not available for SFTP-only accounts (servers that block command execution).

## Commands (`SSH:` in the Command Palette)

| Command | Description |
|---|---|
| Connect… (Open Terminal) | Pick a host or type `user@host:port` |
| Open Remote Folder / Open Remote File | Open in the Explorer or editor via `sftp://` |
| Add Host / Edit Host… / Edit in settings.json / Delete Host | Host management. **Edit Host…** opens a tabbed editor (General, Connection, Terminal, Port forwarding, Login scripts; Ctrl+S saves). Jump hosts are a list of hops, each picked from your hosts or typed as `user@host:port` |
| Show Connection Details | Address, user, authentication and keys of a host in the Connection Details view (also opens when a host is selected); the saved password behind the eye button |
| Copy to My Hosts | Turn a `~/.ssh/config` host into an editable host of your own |
| Manage Authentication Profiles… | Shared login details (user, method, keys, password) for many hosts |
| Add Port Forward… / Start Forwards Only (No Terminal) | Port forwarding |
| Disconnect / Disconnect All / Show Connected Hosts | You can also click the host name in the status bar |
| Search Text on Server… / Search File Names on Server… (`SFTP:`) | `grep` / `find` on the server |
| Compare with Another Host… / Compare on All Hosts… | Diff a file or folder between two hosts; hash one file on many hosts |
| Server Status | CPU, memory, disks and top processes of a host |
| Fleet Overview… | Health of many hosts in one table, worst first (load, memory, disk, failed units, reboot, clock) |
| Use sudo for Files on This Host… / Stop Using sudo for Files | Edit files that need root through the server's sudo |
| Send Text File to Terminal… / Paste Slowly / Stop Sending Text | Type a file or the clipboard into an SSH terminal line by line, with delays |
| Turn Keyword Highlighting On/Off / Edit Keyword Highlighting Rules | Colors for words in SSH terminal output |
| Turn Output Triggers On/Off in This Terminal / Turn Output Triggers On/Off (All Terminals) / Edit Output Trigger Rules | Notify or type text when SSH terminal output matches a rule |
| Show Command Suggestions (Ctrl+Space) / Turn Gray Suggestions On/Off / Clear Command History… | Suggestions for what you type in an SSH terminal, from this host's history, snippets and common commands |
| Save Password / Delete Saved Password | OS keychain |
| Manage User Keys… | Local SSH key pairs: list with fingerprints and the hosts that use them, generate, import, copy / export the public key, passphrase, delete |
| Copy Diagnostics | Versions, an anonymous settings summary and the recent log for bug reports (opened for review first) |
| Show Log | Output panel "Dari SSH" |

## Limitations

These follow from installing nothing on the server.

- The **Source Control (Git) view** does not recognize remote repositories. Use `git` in the terminal.
- **Language features** (IntelliSense, Go to Definition, etc.) are limited, because most language extensions support local files only. Editor features such as syntax highlighting, find/replace and multi-cursor work as usual.
- **Searching a whole folder (Ctrl+Shift+F)** is slow, because each file has to be fetched over SFTP. Use **Search Text on Server…** instead.
- Folder listings always come from the server, so **Refresh Explorer** shows the current state. To keep the Explorer responsive, the file details that come with a listing are reused for 3 seconds (`dari.sftp.cacheSeconds`). Files open in an editor are always checked against the server.
- On servers without SFTP (some Dropbear-based devices), files are read and saved with shell commands (`stat`, `cat`, `mv`) instead — this needs a POSIX shell with `stat -c` (GNU or BusyBox) and is slower for large folders. A notification says when this mode is used.
- Server-side change detection is polling (every 5 seconds by default, `dari.sftp.watchInterval`): it checks open files, the opened remote folder, and up to 40 of the folders below it that you recently expanded in the Explorer (except what `files.watcherExclude` excludes, e.g. `.git/objects`). Changes in other folders appear when you expand them or press **Refresh Explorer**.
- Reloading the window closes SSH terminals (remote folders reconnect automatically when reopened).
- Quick Connect hosts disappear from the list when the window is reloaded.
- Does not work in VS Code for the Web (vscode.dev), which cannot open TCP connections.
- Not supported yet: proxies that require authentication.
- `~/.ssh/config` is read including `Include` directives, but `Match` block conditions are only partially applied.

## Language

The UI follows VS Code's display language. English and Korean are included. To use Korean, install the "Korean Language Pack for Visual Studio Code" and select Korean with the "Configure Display Language" command.

## Development

Every version is on the repository's **Releases** page with its `.vsix` (install: Extensions view → `…` → **Install from VSIX…**, or `code --install-extension dari-ssh-<version>.vsix`).

```bash
npm install
npm run build        # dist/extension.js
npm test             # unit + integration tests (built-in SSH/SFTP test server, no Docker needed)
npm run test:e2e     # E2E tests that launch the extension in an installed VS Code
npm run package      # create a .vsix
```

Commit messages follow the [Conventional Commits](https://www.conventionalcommits.org/) format, in English. Run `npm run hooks:install` once to enable the commit check hook. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full rules.

Design documents (Korean): [Tabby code analysis](docs/tabby-analysis.md) · [Settings mapping](docs/settings-mapping.md) · [Development backlog](docs/development-backlog.md) · [Manual test checklist](docs/manual-test-checklist.md)

Open this folder in VS Code and press F5 (Run Extension) to launch a development window.
No telemetry is collected.

## Support

- Bugs and feature ideas: [GitHub Issues](https://github.com/hyeonpark0/Dari-SSH/issues) (the forms ask for what helps us reproduce it; **SSH: Copy Diagnostics** gives the versions and settings without secrets)
- Security problems: privately, as described in [SECURITY.md](SECURITY.md) — not as a public issue
- More in [SUPPORT.md](SUPPORT.md). If Dari SSH helps you, a ⭐ on GitHub or a review on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=kopensource.dari-ssh) helps others find it.

## Sponsor

Dari SSH is free and open source, built by a Korean developer who loves making work easier.
If it saves you time, you can support its development on **[GitHub Sponsors](https://github.com/sponsors/hyeonpark0)** — a one-time coffee helps too. ☕
Sponsorships pay for test servers and give regular time for new features, fixes and answers to issues.

<a href="https://github.com/sponsors/hyeonpark0"><img src="https://img.shields.io/badge/Sponsor-%E2%9D%A4-EA4AAA?logo=githubsponsors" alt="Sponsor Dari SSH on GitHub"></a>

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).

## License

The code is under the MIT license ([LICENSE](LICENSE)); bundled libraries are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The names "Dari SSH" and "K-OpenSource" and the logo are not part of the license: forks are welcome, but please give them their own name and icon so users can tell them apart.
