# sshmcp

Minimal MCP server that lets a coding agent debug a remote Linux server over SSH, with either a key or a password, and optionally escalate to another user (`sudo` or `su`) when you can only log in unprivileged.

No `plink`, no `sshpass`, no host-key prompts, no quoting layer.

> This grants an agent arbitrary shell execution on every host you configure. A `become` block extends that to another user, usually root, on that host. Point it only at machines you would hand over, and prefer a dedicated key over a shared root password.

## Tools

| tool | purpose |
|---|---|
| `hosts` | list configured aliases, user, address and auth type |
| `run` | `run(host, command, timeout_ms?)` — command goes to `bash -s` on stdin; runs as `become.user` if configured |
| `read` | `read(host, path, max_bytes?)` — SFTP read, first 256 KB by default |
| `write` | `write(host, path, content)` — SFTP write |

Because `run` pipes the command to `bash` on stdin, the command is parsed **once**, on the remote side. Nothing on the local machine sees it, so quotes, pipes and `$VARS` work as written.

## Config

`~/.config/sshmcp/hosts.yaml` (override with `SSHMCP_CONFIG`):

```yaml
web01:
  host: 192.0.2.10
  user: root
  password_env: WEB01_PASSWORD

db01:
  host: 192.0.2.11
  user: deploy
  key_env: DB01_KEY
```

- Exactly one of `password_env` / `key_env` per host.
- `password_env` names the variable that holds the password.
- `key_env` names the variable that holds **the path to the private key**, or the key contents themselves.
- `host` and `user` default to the alias and `root`; `port` defaults to `22`.

### Privilege escalation

If you cannot log in as root, add a `become` block. Every `run` on that host then executes as `become.user`:

```yaml
app01:
  host: 192.0.2.12
  user: admin
  password_env: APP01_PASSWORD
  become:
    method: su # sudo or su
    user: root
    password_env: APP01_ROOT_PASSWORD
```

- `method: sudo` runs `sudo -S`, so the password is handed to sudo on stdin. `method: su` needs `script` (util-linux) on the host, because `su` will only read a password from a terminal.
- The password comes from `secrets.env` or a real environment variable and never enters the command, so it stays out of the agent's transcript and out of the remote `ps`. With `su` the pty echoes it once, so it is stripped from the output before that is returned.
- Escalation is **per command**. Each `run` opens a new session channel, so there is no persistent root shell.
- `read` and `write` are SFTP and always run as the login user. To inspect a privileged file, copy it somewhere readable with an escalated `run`, then `read` it.
- An escalated command travels as a base64 argument in the exec request, so very large scripts hit the SSH packet limit — write those to a file first and run that.

### Where the credentials live

Two files, both outside the repo:

| file | contents |
|---|---|
| `~/.config/sshmcp/hosts.yaml` | host aliases and the auth **names** — no secrets |
| `~/.config/sshmcp/secrets.env` | the values those names refer to |

`secrets.env` is plain `KEY=VALUE`, one per line, `#` comments allowed:

```sh
# ~/.config/sshmcp/secrets.env
WEB01_PASSWORD=...
DB01_KEY=/home/me/.ssh/id_db01
```

```sh
chmod 600 ~/.config/sshmcp/secrets.env
```

sshmcp reads this file at startup, so nothing has to be exported in a shell. It reads only this file — no other `.env` file and no shell profile. Override the location with `SSHMCP_SECRETS`.

A real environment variable with the same name wins over the file, so you can override a value without editing it. Keep credentials in `secrets.env`, not in your agent's config — nothing secret needs to live in `opencode.jsonc` or `.mcp.json`.

To see what the server can actually resolve, call the `hosts` tool: it shows `password WEB01_PASSWORD` when the value is found, or `password WEB01_PASSWORD (NOT SET)` when it is not.

## Install

One line, no clone. The script checks for Node.js 20+, copies the source and
installs dependencies under `~/.local/share/sshmcp` (Windows:
`%LOCALAPPDATA%\sshmcp`), drops a `sshmcp` launcher in `~/.local/bin`, and
creates the config templates. It never overwrites an existing config and never
edits your agent config.

Linux / macOS / WSL:

```sh
curl -fsSL https://raw.githubusercontent.com/unkistudio/sshmcp/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/unkistudio/sshmcp/main/install.ps1 | iex
```

Pin a branch, tag or commit with `SSHMCP_REF`; override the source or locations
with `SSHMCP_REPO`, `SSHMCP_HOME` and `SSHMCP_BIN`:

```sh
curl -fsSL https://raw.githubusercontent.com/unkistudio/sshmcp/main/install.sh \
  | SSHMCP_REF=v0.1.0 sh
```

### Let an AI agent install it

Paste this into your coding agent (OpenCode, Claude Code, Cursor, …). It reads
the README and follows its install steps, so the commands stay in sync with the
docs. It never asks for credentials in chat and never puts them in the agent
config: it explains where hosts and secrets go and lets you fill those files in.

```text
Read the sshmcp README first and treat it as the source of truth:
https://raw.githubusercontent.com/unkistudio/sshmcp/main/README.md

Then install sshmcp on this machine by following the "Install" section exactly
for my OS (the official installer, or the clone fallback). Do not improvise
paths or commands — use what the README and the installer print.

- If Node.js 20+ or npm is missing, stop and tell me how to install them; do not install Node.js yourself.
- Register sshmcp in my agent config (OpenCode: mcp.servers; Claude Code: mcpServers) using only the command and args. No environment block, no credentials in that file.
- Do not ask me for hosts, passwords or keys in chat, and never echo or store secrets yourself. The installer already created the two config files.
- Explain the config instead: hosts (alias, address, user, and the names of the auth variables) go in ~/.config/sshmcp/hosts.yaml, which holds no secrets; the values those names refer to go in ~/.config/sshmcp/secrets.env as KEY=VALUE, kept at mode 600. A real environment variable with the same name overrides the file, so I can also export a value without editing it.
- Tell me to copy or edit those files myself, using hosts.example.yaml and secrets.example.env for the format.
- Once I say the files are ready, verify with the "hosts" tool and report which hosts resolve; an auth name shows "(NOT SET)" until I fill in its value. Do not commit or push anything.
```

### From source

```sh
git clone https://github.com/unkistudio/sshmcp && cd sshmcp
npm install
mkdir -p ~/.config/sshmcp
cp hosts.example.yaml ~/.config/sshmcp/hosts.yaml
cp secrets.example.env ~/.config/sshmcp/secrets.env
chmod 600 ~/.config/sshmcp/secrets.env
```

Edit `hosts.yaml` with your hosts and `secrets.env` with their passwords or key paths, then either point the agent at the script:

```sh
node src/mcp.js        # speaks MCP on stdio
```

or install it globally so the agent can start it by name:

```sh
npm install -g .
sshmcp
```

## Wire it into an agent

Point the agent at the server's entry script and nothing else. sshmcp reads
`~/.config/sshmcp/secrets.env` itself, so **do not** put credentials in the
agent's JSON. The installer prints the exact path — use it wherever
`/path/to/sshmcp` appears below.

OpenCode (`opencode.jsonc`; servers live under `mcp.servers`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "sshmcp": {
        "type": "local",
        "command": ["node", "/path/to/sshmcp/src/mcp.js"]
      }
    }
  }
}
```

Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "sshmcp": {
      "command": "node",
      "args": ["/path/to/sshmcp/src/mcp.js"]
    }
  }
}
```

## Behaviour worth knowing

- Host keys are trusted on first use and pinned in `~/.config/sshmcp/known_hosts.json`. A changed key fails with an explicit message instead of prompting.
- Connections are pooled per host, so a sequence of calls reuses one session.
- Output is capped at 64 KB per stream (`run`) and 256 KB (`read`), with a truncation note.
- A non-zero exit code is returned as a result, not an error; only connection and configuration problems are errors.
- Each `run` opens a new session channel. On hosts with slow PAM/NSS (sssd, LDAP), expect up to ~1 s per call — that cost is on the server, not in sshmcp. The SFTP channel is reused across `read`/`write` calls.

## Uninstall

The installer only writes to three places: the install directory, a launcher,
and `~/.config/sshmcp`. Remove those, then delete the server from your agent
config.

Linux / macOS / WSL:

```sh
rm -rf ~/.local/share/sshmcp        # source + node_modules
rm -f  ~/.local/bin/sshmcp          # launcher
rm -rf ~/.config/sshmcp             # hosts.yaml, secrets.env, known_hosts.json
npm uninstall -g sshmcp 2>/dev/null || true   # only if installed with npm -g
```

Windows (PowerShell):

```powershell
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\sshmcp"
Remove-Item -Force "$HOME\.local\bin\sshmcp.cmd"
Remove-Item -Recurse -Force "$HOME\.config\sshmcp"
npm uninstall -g sshmcp   # only if installed with npm -g
```

Then remove the entry from your agent config:

- **OpenCode** — delete `sshmcp` under `mcp.servers` in `opencode.jsonc`.
- **Claude Code** — delete `sshmcp` under `mcpServers` in `.mcp.json`.

`~/.config/sshmcp` holds your host list, credentials, and pinned host keys, so
that line is the one that removes secrets. To keep your hosts and credentials,
skip it. If you set `SSHMCP_HOME` or `SSHMCP_BIN`, remove those paths instead.
The installer never changes your `PATH`, so there is nothing to revert there.

### Let an AI agent uninstall it

Paste this into your coding agent. It reads the README and follows its uninstall
steps, so the paths stay in sync with the docs.

```text
Read the sshmcp README first and treat it as the source of truth:
https://raw.githubusercontent.com/unkistudio/sshmcp/main/README.md

Then uninstall sshmcp from this machine by following the "Uninstall" section
exactly for my OS.

- Ask me before deleting ~/.config/sshmcp: it holds my hosts, credentials and pinned host keys.
- Remove the sshmcp entry from my agent config (OpenCode: mcp.servers; Claude Code: mcpServers).
- Do not touch Node.js, my other global npm packages, or my PATH.
- Report what was removed and what was kept.
```

## License

MIT
