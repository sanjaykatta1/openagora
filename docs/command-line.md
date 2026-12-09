# OpenAgora on the command line

The `openagora` command is the engine inside the desktop app. Install it on its
own if you prefer a terminal or want to script it.

## Native packages

Choose your CPU architecture on the
[latest release page](https://github.com/sanjaykatta1/openagora/releases/latest).
These install for all users. Each download has an adjacent `.sha256` checksum file.
Download links follow `https://github.com/sanjaykatta1/openagora/releases/download/v<version>/<filename>`.

| Platform | Download filename | Install |
|---|---|---|
| macOS, Apple Silicon + Intel | `OpenAgora-CLI-<version>.pkg` (universal, signed and notarized on official builds) | Double-click the `.pkg` |
| Windows x64 | `OpenAgora-CLI-<version>-x64.msi` | Double-click the `.msi` |
| Debian / Ubuntu | `openagora_<version>-1_<amd64 or arm64>.deb` | `sudo apt install ./openagora_*.deb` |
| Fedora / RHEL / openSUSE | `openagora-<version>-1.<x86_64 or aarch64>.rpm` | `sudo dnf install ./openagora-*.rpm` (openSUSE: `sudo zypper install ./openagora-*.rpm`) |
| Arch / derivatives | `openagora-<version>-1-<x86_64 or aarch64>.pkg.tar.zst` | `sudo pacman -U openagora-*.pkg.tar.zst` |
| Alpine | `openagora-<version>-r1.<x86_64 or aarch64>.apk` | `sudo apk add --allow-untrusted openagora-*.apk` |
| Other Linux | `openagora-<x86_64 or aarch64>-unknown-linux-musl.tar.gz` | Use the one-line installer below |

Keep just the intended package in the directory when using these wildcard
commands. The Windows installer is **unsigned for now**: if SmartScreen appears,
choose **More info → Run anyway** after checking you downloaded the official
release. It adds `C:\Program Files\OpenAgora` to the system PATH; open a new
terminal afterwards. macOS installs to `/usr/local/bin/openagora`; Linux packages
install to `/usr/bin/openagora`.

## One-line installer (per user)

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/sanjaykatta1/openagora/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/sanjaykatta1/openagora/main/install.ps1 | iex
```

The installer downloads the `openagora` binary for your system from the latest
[release](https://github.com/sanjaykatta1/openagora/releases), checks its SHA-256
checksum, and puts it in `~/.local/bin` (`%LOCALAPPDATA%\OpenAgora\bin` on
Windows). Set `OPENAGORA_VERSION=v0.1.0` to pin a version.

## Using it

```sh
openagora catalog            # browse the store
openagora catalog clipboard  # search
openagora show handy         # what installing it involves on this machine
openagora install handy      # shows the steps and asks before doing anything
openagora start handy        # runs it in the background
openagora open handy         # shows its own window, including an already-running instance
openagora ps                 # installed apps and whether they're running
openagora logs handy         # the app's recent output
openagora stop handy
openagora update hermes      # runs Hermes’s own updater, after asking
openagora uninstall handy    # stops it and removes its folder
openagora adopt t3code       # an app that's already on this computer: use it as it is
```

`adopt` records an app you installed yourself, without running its installer.
Removing an adopted app only makes OpenAgora forget it; its own uninstaller is
not run.

Apps live in their own folder under `~/Library/Application Support/OpenAgora`
(macOS), `~/.local/share/openagora` (Linux) or `%APPDATA%\OpenAgora`
(Windows). Set `OPENAGORA_HOME` to use another location.

The catalog is built into the binary. `--catalog <dir>` reads a local copy
instead.

## Sunday

Sunday, OpenAgora's personal agent, is Hermes running under its own `sunday`
profile. See [Sunday](personal-agents.md).

```sh
openagora install hermes      # official installer; a Hermes already here is used as it is
openagora sunday status       # Hermes, Sunday's profile, its dashboard and gateway
openagora sunday setup        # create the `sunday` profile and Sunday's SOUL.md
openagora start hermes        # Hermes's dashboard for Sunday's profile
openagora uninstall hermes    # remove Sunday: deletes only the `sunday` profile
```

`openagora sunday setup` options:

- `--fresh`: a new, empty setup. This is the default when OpenAgora installed
  Hermes itself.
- `--clone`: bring your current Hermes setup (settings, keys, `SOUL.md`, skills
  and memory; not history). Required, or `--fresh`, when you already used Hermes.
- `--clone-channels` (with `--clone`): also copy your messaging bots. A bot can
  answer for only one profile at a time.
- `--use-existing`: use a profile named `sunday` that OpenAgora didn't create.

Sunday needs Hermes 0.21.3 or later; `openagora update hermes` runs Hermes's own
`hermes update`. `openagora sunday status --json` prints the same information as
JSON for scripts and the desktop app.

### Letting Sunday use OpenAgora

```sh
openagora sunday connect      # asks first, then configures Sunday's profile
openagora sunday disconnect   # removes only what connect added
```

`connect` uses Hermes's own `hermes -p sunday config set` to add four things to
Sunday's profile, and nothing else:

- `mcp_servers.openagora`: OpenAgora's MCP gateway, run as
  `<data folder>/bin/openagora mcp --client sunday` (a copy of the engine at a
  fixed place, because the desktop app's own copy can move);
- a `pre_llm_call` hook, `openagora context --hook --client sunday`, that tells
  Sunday what changed in OpenAgora since its last reply (your own hooks are kept);
- OpenAgora's skills folder in `skills.external_dirs`;
- `hooks_auto_accept: true`, for Sunday's profile only, so Hermes runs the hook
  without asking each session (also when Sunday answers on a messaging channel).

If Sunday's profile already had other MCP servers (from a copied setup), `connect`
names them and leaves them alone.

## The engine service

The desktop app starts the engine as a service; `openagora mcp` starts it too
when needed. It listens on a local socket only this user can reach
(`<data folder>/run/engine.sock`; a named pipe on Windows).

```sh
openagora daemon start        # start it in the background (no-op if running)
openagora daemon status       # pid and address
openagora daemon stop
openagora serve               # run it in the foreground instead
openagora mcp --client sunday # the MCP server on stdin/stdout, for an agent's config
openagora context             # what the per-reply hook would tell Sunday now
openagora audit               # every app action and capture, who asked and who confirmed
```

Through the MCP gateway, Sunday gets the store tools: `store_search`,
`store_show`, `app_install`, `app_update`, `app_uninstall`, `app_start`,
`app_stop`, `app_status` and `app_open`. Install, update and uninstall always
wait for your confirmation, which the engine asks for itself: in Sunday's chat
(Hermes shows its own approval prompt, wherever the conversation is), or in
OpenAgora's window when the asking agent can't ask in chat. If neither can ask,
nothing happens. Sunday can't update, stop or remove itself this way.

## What Sunday can see

Sunday sees a window only when you press Sunday's shortcut in OpenAgora's
desktop app, or Sunday asks, and only for apps you allowed. These commands show
and change the same settings as **Settings → Privacy**.

```sh
openagora focus                          # the windows in front, front first, and whether Sunday may see each
openagora grants                         # the apps Sunday may see
openagora grants allow firefox --name Firefox   # allow an app, by the key `focus` shows (add --once for one capture)
openagora grants revoke Firefox          # take it back (by key or name)
openagora never                          # the never-capture list: built in, and yours
openagora never add Banking --title "My Bank"   # never capture windows with these words in their title
openagora never add Signal --app Signal         # never capture an app (by name or key)
openagora never remove Banking           # remove one of your own rules
openagora desk                           # what's on the desk (kept for 24 hours)
openagora desk add --text "…"            # put text or a link on the desk for Sunday (or --file <path>)
openagora desk show <id> --out shot.png  # save an item
openagora desk clear                     # clear the desk
```

An app's key is its bundle id on macOS (`com.google.Chrome`), its executable on
Windows (`chrome.exe`) and its window class on Linux (`google-chrome`).
Password managers, private browser windows and Tor Browser are never captured;
the built-in list can be extended but not shortened. `openagora focus` needs a
macOS, Windows or X11 desktop (on macOS, window titles need Screen Recording
permission); Wayland doesn't let apps see other apps' windows.

The engine gives Sunday these tools through its gateway: `capture_window`,
`read_window` (the window's text, through the system's accessibility support),
`desk_list`, `desk_get` and `allow_app`. `allow_app` asks you in OpenAgora's
window. Sunday isn't told the names of your never-capture rules, nor of apps it
may not see unless you pressed the shortcut over them. Every capture, allowed or
refused, every grant and revocation, and every desk read is in `openagora audit`,
rules included.

### Background mode

Off unless you turn it on. While it's on and OpenAgora runs, OpenAgora keeps
what apps you always allowed Sunday to see show (a picture and the window's
text, on each switch and every few minutes while you stay) on this computer,
for Sunday to search with `history_search` and `history_get`. The same as
background mode in **Settings → Memory**:

```sh
openagora background                     # on or off, and how much it kept
openagora background on                  # asks first (--yes for scripts)
openagora background pause --minutes 60  # or until `resume`, without --minutes
openagora background resume
openagora background keep 3              # keep captures 1 to 30 days (7 unless you change it)
openagora background search "invoice"    # search what it kept, as Sunday does (--since, --app, --json)
openagora background clear               # delete everything it kept (asks first)
openagora background off                 # what it kept stays until it expires or you clear it
```

The menu bar or tray icon shows a dot while it captures. Apps you allowed only
once, and the never-capture list, are never captured; taking back an app takes
its captures out of what Sunday can find. Every capture is in `openagora audit`.

## Coding agents

Sunday sends what you're working on to your coding agents. Each agent reads it
through OpenAgora's MCP server, which these commands add to the agent's own
settings with the agent's own command (they show it and ask first):

```sh
openagora agents                         # coding agents on this computer, and whether each is set up
openagora agents list --json             # the same, with the exact commands, for scripts
openagora agents setup claude-code       # claude mcp add … (and its prompt-hook plugin; --no-hook leaves it out)
openagora agents setup codex             # codex mcp add openagora -- …
openagora agents setup opencode          # opencode mcp add openagora -- … (--global for OpenCode 2)
openagora agents remove claude-code      # with the agent's own command (OpenCode has none: OpenAgora says how)
openagora agents add zed --name Zed      # another MCP agent you set up yourself
openagora grants allow Notes --for claude-code   # let an agent see what comes from an app, without Sunday sending it
openagora grants revoke firefox --to claude-code # Sunday asks again before sending Firefox to Claude Code
openagora connect t3code                 # approve OpenAgora on T3 Code's own page (it opens in your browser)
openagora connections                    # the apps OpenAgora is connected to
openagora disconnect t3code              # forget that sign-in
```

In the agent, ask "what did Sunday send me?": it calls `context_inbox` and
`context_get`. T3 Code needs `connect` once (choose Supervised or more, so Sunday
can start threads); after that Sunday starts threads there with `start_task`.
Sunday starts OpenCode sessions with `start_task` too, in a folder OpenCode
knows, through OpenCode 2's background service (started with `opencode service
start` if needed) or an `opencode serve` OpenAgora runs for OpenCode 1 (its log:
`<data folder>/logs/opencode-serve.log`). OpenCode asks before it edits files or
runs commands, and OpenAgora asks you about each in its window.
The sign-in lasts 30 days and is kept in a file only you can open. For any
other agent or app, Sunday can put one item on the clipboard (`clipboard`) or
save items into a folder in your home (`folder`); OpenAgora's window must be
open, since it asks you each time before saving into a folder.

## Sunday's memory and your coding sessions

```sh
openagora sessions list --since today      # your sessions in Claude Code, Codex, OpenCode and T3 Code
openagora sessions list --agent codex --json
openagora sessions allow claude-code       # let Sunday always read them (otherwise it asks each time)
openagora sessions revoke claude-code
openagora sunday memory                    # Sunday's memory, the digest, which sessions Sunday may read
openagora sunday memory use holographic    # long-term memory, with Hermes's own commands (asks first)
openagora sunday memory off                # back to Hermes's built-in memory
openagora sunday memory wiki on            # browse compiled subject pages & daily logs in dashboard (asks first)
openagora sunday memory wiki off
openagora sunday memory digest on          # every 2 hours, Sunday saves what's worth remembering (asks first)
openagora sunday memory digest off
```

Sunday answers "what did I do in my coding sessions today?" from the same
sessions, after asking you in OpenAgora's window. Holographic is installed with
`hermes -p sunday plugins install holographic` and `hermes -p sunday memory
setup holographic`, for Sunday's profile only. Memory Wiki (Hermes 0.21.6 or
later) installs/enables the official `hermes-memory-wiki` plugin on Sunday's
profile to browse compiled subjects, daily logs, and `MEMORY.md`/`USER.md` in
Sunday's dashboard (`/memory-wiki`) with zero model calls (restart Sunday if its
dashboard was already running and backend plugin routes need to reload/unload).
The digest runs while OpenAgora
runs, as one turn of Sunday's (`hermes -p sunday -z …`) with only its memory and
OpenAgora's tools.

## Uninstall the command line tool

- macOS `.pkg`: `sudo rm /usr/local/bin/openagora && sudo pkgutil --forget app.openagora.cli`
- Windows `.msi`: **Settings → Apps → Installed apps → OpenAgora → Uninstall**.
- Debian / Ubuntu: `sudo apt remove openagora`
- Fedora / RHEL: `sudo dnf remove openagora`; openSUSE: `sudo zypper remove openagora`
- Arch: `sudo pacman -R openagora` (use `openagora-bin` if installed from the AUR recipe)
- Alpine: `sudo apk del openagora`
- macOS / Linux one-line installer: `rm ~/.local/bin/openagora`
- Windows one-line installer: remove `%LOCALAPPDATA%\OpenAgora\bin\openagora.exe`
  and remove that directory from your **user** PATH in Environment Variables.

## Handy on Linux

New installs retain the upstream AppImage and launch it with AppImage’s supported
FUSE-free extract-and-run mode. Handy’s original AppImage path and restart
context are preserved for its own updater. Existing raw-AppImage installations
show “Reinstall missing app” once so OpenAgora can add the launcher.

On Ubuntu, missing runtime libraries are supplied by `libgtk-layer-shell0` and
`libegl1`. Use **Open** to reach Handy’s own setup. Ubuntu 26.04 GNOME/Wayland
needs Handy’s upstream ydotool/desktop-shortcut setup for dictation; a visible
window alone does not prove that microphone capture or typing works. Follow
[Handy’s Linux notes](https://github.com/cjpais/Handy#linux-notes).

When startup fails, `openagora logs handy` shows the app’s output. Report the
OS/version, architecture, session type and a redacted error excerpt. See the
[reliability review](reliability-review.md) for the testing and AI-tool strategy.
