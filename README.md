<div align="center">
  <img src="public/logo.svg" alt="Nassaj logo" width="64" height="64">
  <h1>Nassaj</h1>
  <p><b>English</b> · <a href="README.ar.md">العربية</a></p>
</div>

Nassaj (نسّاج) is a self-hosted web workspace for coding agents such as Claude Code, Codex and
OpenCode. It runs on your own server and uses the agent programs installed there, so you can start a
session, follow it live, approve its tool requests and pick it up later from any browser or phone.
Arabic with full right-to-left layout and English are the two complete interface languages. Nassaj is
not an AI provider: each agent uses its own account or API key.

## Features

- **Chat with agents.** Follow replies live, approve or refuse tool requests, attach files and images,
  and send guidance while the agent is still working.
- **Project tools in one place.** Browse and edit files, open a terminal, use Git, and see which files
  each agent turn changed.
- **Teams.** Three roles (owner, admin, user), invitations, and a choice between showing every project
  to everyone or only to its members. Sign in with a password, a passkey or single sign-on (OIDC).
- **Project board and team wiki.** The board shows tasks, decisions and issues, and updates live.
- **Connectors, MCP servers and skills.** Give agents access to other tools, with ready-made connectors
  for services such as Notion and Slack.
- **Sharing.** Create a read-only link to a conversation that expires after the time you choose.
- **Notifications.** Get a browser push notification when an agent needs a decision, stops or fails.
- **Secret hiding.** Nassaj masks known keys and passwords in tool results for Claude Code,
  Codex, OpenCode 2 and DeepSeek Harness. Coverage varies by agent and transport. Codex can
  still send background output, errors from connected tools and earlier chat history to the
  model. Check Settings and the conversation warnings for the current protection.
- **Languages.** Ten more interface languages are partly translated and fall back to English.

## Supported agents

| Agent | Command | Models |
|---|---|---|
| Claude Code | `claude` | Anthropic; GLM, Kimi or DeepSeek with that vendor's API key; local models |
| Codex | `codex` | OpenAI; local models |
| OpenCode 2 | `opencode` | Models from the providers you set up in OpenCode |
| Antigravity | `agy` | Chosen by Antigravity |
| DeepSeek Harness | `dsh` | DeepSeek; local models |

You need at least one agent. An agent can be used once it is installed on the server and signed in. The
owner or an admin can also install agents from **Settings → Agents**. Local models must first be turned
on by an administrator.

## Requirements

- A Linux server, or a Windows computer (beta, see [Windows](#windows-beta)).
- Node.js 22 or 24, as declared in [package.json](package.json). The installer brings its own copy.
  DeepSeek Harness needs 24.9 or later.
- Git.
- About 2.7 GB of free memory when an update is being built.
- An account or API key for each agent you want to use.

## Install

On an x64 server with Debian 13, Ubuntu 24.04 or newer, sign in as a normal user (not root) and run:

```bash
curl -fsSL https://github.com/AlKindy-OSS/nassaj/releases/latest/download/install.sh | bash
```

It downloads about 95 MB, needs 5 GB of free disk space and 1 GB of available memory, and does not use
`sudo`. Node.js does not have to be installed. If `git`, `curl`, `tar` or `xz` is missing, the installer
stops and shows the command that adds it.

At the end it shows the address, the owner name and a password. **The password is shown only once**, so
save it. Nassaj listens only on the server itself (`127.0.0.1`), port 3001. To open it from your own
computer, start a tunnel there and then visit `http://127.0.0.1:3001`:

```bash
ssh -L 3001:127.0.0.1:3001 you@your-server
```

- **Another port:** put `NASSAJ_PORT=8080` before `bash` in the command.
- **Files:** the application is in `~/nassaj`; Node.js, PM2 and the database are in
  `~/.local/share/nassaj`.
- **Claude Code setting:** the first start sets `cleanupPeriodDays` to 3650 in `~/.claude/settings.json`, so
  that Claude Code does not delete old conversations. Uninstalling does not change it back; the installer
  shows the earlier value.
- **Start at boot and uninstall:** the installer prints both commands when it finishes.
- **Already installed:** running it again changes nothing. Use the update button in Nassaj.

You can [read the script](https://github.com/AlKindy-OSS/nassaj/releases/latest/download/install.sh)
first. It checks every download against a checksum fixed in the release.

## Windows (beta)

For 64-bit Windows 10 (1809 or later) and Windows 11, without a server. Releases that include it list the file
`Nassaj-Setup-x64.exe`; not every release does. Take it from the newest one that lists it, on the
[releases page](https://github.com/AlKindy-OSS/nassaj/releases). It needs no administrator rights and updates itself.
Claude Code and OpenCode work in it; the other agents do not yet.

The installer is not signed, so Windows shows a warning: choose **More info**, then **Run anyway**. Some computers,
for example with Smart App Control, block it completely.

## First run

1. Open the server address in a browser. The default port is 3001, so on the same machine that is
   `http://localhost:3001`.
2. Sign in as `owner` with the password the installer showed. Without the installer, Nassaj creates this
   account on the first start and prints a random password **once** in the server log. To choose the name
   and password yourself, set `BOOTSTRAP_OWNER_USERNAME` and `BOOTSTRAP_OWNER_PASSWORD` (at least 12
   characters) before that first start.
3. If the password was generated, change it in **Settings → Profile**.
4. Open **Settings → Agents**, then install an agent if it is missing and sign in to it.
5. Add a project folder and start a session.

The user guide is in [docs/team-wiki](docs/team-wiki) and inside the app. It is written in Arabic; start
with [the first day](docs/team-wiki/11-first-day.md).

## Updating

Updates come from [GitHub Releases](https://github.com/AlKindy-OSS/nassaj/releases). When a new release
is available, the owner sees an update notice in the app and starts the update from there. Nassaj
prepares the new version, waits until no session or terminal is active, then restarts into it.

Do not update with `git pull` or a manual build. Nassaj is not published on npm.

## Configuration

Settings are read from a `.env` file in the Nassaj directory, and environment variables that are already
set take priority. Restart Nassaj after a change. [.env.example](.env.example) describes the variables.
The most common ones are:

| Variable | Meaning |
|---|---|
| `SERVER_PORT` | Server port. Default: `3001` |
| `HOST` | Address to listen on. Default: `0.0.0.0`, all network interfaces |
| `ALLOWED_ORIGINS` | Every public address the server is opened from, separated by commas |
| `NASSAJ_TRUSTED_PROXY_HOPS` | Number of reverse proxies in front of Nassaj, such as `1` for one nginx |
| `DATABASE_PATH` | SQLite database file. Default: `~/.cloudcli/auth.db` |
| `NASSAJ_DB_BACKUP_INTERVAL_HOURS` | Hours between database backups. Default: `24`; `0` turns them off |
| `JWT_SECRET` | Sign-in secret, at least 32 characters. Generated and kept if you leave it unset |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN` | Your domain and full address, required for passkeys |
| `NASSAJ_SECURITY_POSTURE` | Set to `strict` when some users are not trusted on the host |

The newest seven database backups are kept in `scheduled-backups`, next to the database file. Single
sign-on is set up by the owner in **Settings → Single sign-on**.

Agents start with a [neutral set of working rules](server/governance/default-AGENTS.md). To use your own,
create `~/.claude/AGENTS.md` on the server.

## Security

- **Invite only people you trust.** Agents run commands and read files on the server under the account
  that runs Nassaj. Roles control what the Nassaj screens allow; they do not isolate members from the
  server.
- **Do not expose the plain HTTP port to the internet.** Put Nassaj behind a reverse proxy or tunnel
  with HTTPS, set `HOST=127.0.0.1`, and list the public address in `ALLOWED_ORIGINS`.
- **Keep the service account out of the `docker` group.** Docker access is equivalent to root. By
  default Nassaj only warns about it; with `NASSAJ_SECURITY_POSTURE=strict` it refuses to start.
- **Leave `VITE_IS_PLATFORM` unset.** Setting it to `true` turns off sign-in.

To report a vulnerability, follow [SECURITY.md](SECURITY.md). Do not open a public issue.

## Getting help

- Search the [existing issues](https://github.com/AlKindy-OSS/nassaj/issues), then
  [open a new one](https://github.com/AlKindy-OSS/nassaj/issues/new/choose).
- Include your Nassaj version from **Settings → About**. Remove passwords, keys and private paths from
  logs and screenshots.
- See [GitHub Releases](https://github.com/AlKindy-OSS/nassaj/releases) for what changed.

## Contributing

Development happens in a private repository, and each commit in this public repository is one release.
Bug reports and pull requests are welcome here; an accepted change ships in a later release. See
[CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).

## Origin and licence

Nassaj is a modified version of CloudCLI UI (https://github.com/siteboon/claudecodeui), originally
developed by Siteboon AI B.V. and its contributors. It is a separate project, not endorsed by them.

Nassaj is licensed under the GNU Affero General Public License, version 3 or later
(AGPL-3.0-or-later), with additional terms under section 7. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
If you modify Nassaj and let people use it over a network, section 13 requires you to offer those users
the source code of your version. Set `VITE_PUBLIC_SOURCE_URL` when building so the source links in the
app point to it.
