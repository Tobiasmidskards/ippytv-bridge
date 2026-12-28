# ippytv-bridge

[![ippytv-bridge MCP server](https://glama.ai/mcp/servers/saibotmidskard/ippytv-bridge/badges/score.svg)](https://glama.ai/mcp/servers/saibotmidskard/ippytv-bridge)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-tobiasmidskards-ippytv-bridge-f127c8d4/badge.svg)](https://www.tensorblock.co/mcp/servers/github-tobiasmidskards-ippytv-bridge-f127c8d4)


**An MCP server that lets your AI assistant watch live TV with you on Apple TV.**
Other Apple TV MCP servers can switch the TV on and off, open apps and press
remote buttons. ippytv-bridge works with the [IPPYTV](https://apps.apple.com/app/id6807158447)
app and also knows **your own channels and programme guide**, **starts a
specific live channel by name** ("put DR1 on"), **takes a screenshot of what is
really playing, video included**, **sees whether a channel stutters or is dead,
and why** (and finds a version of it that works), and **confirms that the
channel is actually on the TV**, not hidden behind the screen saver.

It works with Claude Desktop, Claude Code, ChatGPT and any other MCP client.
In Claude Desktop it installs with one click: download
[`ippytv-bridge.mcpb`](https://github.com/Tobiasmidskards/ippytv-bridge/releases/latest/download/ippytv-bridge.mcpb)
and open it (see [Claude Desktop](#claude-desktop)).

> **IPPYTV is only a player.** It does not provide, sell or recommend
> channels. Use it with your own legal IPTV subscription or playlist.
> [IPPYTV on the App Store](https://apps.apple.com/app/id6807158447) is free for
> iPhone, iPad, Mac and Apple TV; remote control by an assistant is in the
> Apple TV app.

```
MCP client ──MCP (HTTP on 127.0.0.1 + token, or stdio)──► ippytv-bridge
                                                         ├─ ws://…:8787/app ◄── IPPYTV on Apple TV (connects out)
                                                         ├─ http://…:8789/live/<token>/ ──► browser ("Live in browser", optional)
                                                         └─ atvremote (pyatv) ──► Apple TV (wake, remote, open app)
```

Two levels:

- **Apple TV level** (works without the app's help): [pyatv](https://pyatv.dev)
  wakes the Apple TV, sends remote presses and opens IPPYTV with a link such
  as `ippytv://play?name=DR1`.
- **App level:** while IPPYTV is open and remote control is on, the app
  connects out to the bridge. Channel lists, programme guide, status,
  screenshots and diagnosis are available from then on.

The app ↔ bridge protocol is documented in [PROTOCOL.md](PROTOCOL.md).

## Requirements

- An **Apple TV** (tvOS 17 or later) with [IPPYTV](https://apps.apple.com/app/id6807158447)
  and your own playlist or Xtream account already added in the app.
- A **computer that stays on**, on the same home network as the Apple TV,
  with **Node.js 22 or later** (not for the Claude Desktop extension: Claude
  Desktop brings its own). The bridge is developed and used daily on Linux.
  macOS should work but has not been tested (Bonjour there shares port 5353
  with the system's mDNSResponder).
- **pyatv** (optional, but needed to wake the Apple TV and open IPPYTV when it
  is not running).
- An **MCP client**: Claude Code, Claude Desktop, ChatGPT or any other.

IPPYTV's interface is currently only in Danish. This guide quotes the Danish
button names exactly as the app shows them, with an English translation, e.g.
**Fjernstyring** (Remote control).

## Quick start

> **Using Claude Desktop?** Install the bridge with one click instead of
> steps 1, 3 and 4: see [Claude Desktop](#claude-desktop). Then continue with
> step 2 (optional) and step 5.

### 1. Install the bridge

No npm account needed. Clone the repository and install; `npm ci` also builds
the bridge:

```sh
git clone https://github.com/Tobiasmidskards/ippytv-bridge.git
cd ippytv-bridge
npm ci
npm link            # gives you the `ippytv-bridge` command (may need sudo)
ippytv-bridge --help
```

Without `npm link`, run it as `node /path/to/ippytv-bridge/dist/cli.js …`.
To update later: `git pull && npm ci`.

(`npm install -g github:Tobiasmidskards/ippytv-bridge` does not work with
current npm versions, which skip the build step's dependencies in a global
install from git. Use the clone above.)

### 2. Pair pyatv with the Apple TV (optional, recommended)

```sh
pipx install pyatv
atvremote scan                          # shows the Apple TV's IP address and identifier
atvremote -s <apple-tv-ip> wizard       # pair both Companion and AirPlay
atvremote -s <apple-tv-ip> power_state  # check: prints PowerState.On or PowerState.Off
```

The wizard asks for the codes the Apple TV shows. pyatv stores the
credentials in `~/.pyatv.conf` for the user that runs the bridge, so pair as
that user. Then tell the bridge which Apple TV to use:

```sh
export IPPYTV_APPLETV=<apple-tv-ip>     # or the identifier from `atvremote scan`
```

With the Claude Desktop extension, enter the address or identifier in the
extension's settings (**Apple TV address or pyatv id**) instead: see
[One-click install](#one-click-install).

Without pyatv the assistant can still do everything while IPPYTV is open on
the TV, but it cannot wake the TV or open the app.

### 3. Start the bridge

```sh
ippytv-bridge serve
```

On first start it creates its MCP token and announces itself on the home
network with Bonjour. Leave it running (see [Run as a service](#run-as-a-service-systemd)
to start it automatically).

> **Using Claude Desktop? Skip this step.** Claude Desktop starts the bridge
> itself over stdio (see [Claude Desktop](#claude-desktop)). Only one bridge
> can listen for the Apple TV on port 8787, so if `ippytv-bridge serve` is
> already running, also as a service, stop it first (Ctrl+C, or
> `systemctl --user disable --now ippytv-bridge`).

### 4. Connect your MCP client

```sh
ippytv-bridge mcp-url
```

prints the one URL to add to your MCP client, e.g.
`http://127.0.0.1:8788/mcp/<token>`. The token is part of the URL, so there is
nothing else to copy. Treat the URL like a password. See
[MCP clients](#mcp-clients) for Claude Code, ChatGPT and others.

With Claude Desktop you need no URL: install the extension in
[Claude Desktop](#claude-desktop) instead.

### 5. Turn on remote control on the Apple TV

Remote control is off by default. The bridge must be running while you pair
and whenever the assistant controls the TV. With Claude Desktop that means
Claude Desktop is open with the IPPYTV extension (or the `ippytv` server)
enabled: the bridge listens for the Apple TV only while Claude Desktop runs it.

1. Open IPPYTV and select **Profiler** (Profiles), the two-people icon at the
   top of the channel list.
2. Select **Administrer profiler** (Manage profiles).
3. In the left column, select the **Fjernstyring** (Remote control) card.
4. Select **Forbind til IPPYTV-bro på …** (Connect to IPPYTV bridge on …). The
   bridge finds itself on the network; the name is `IPPYTV-bro på <hostname>`
   unless you set `IPPYTV_BRIDGE_NAME`.
5. The TV shows **Sig koden til din assistent** (Tell your assistant the code)
   and a 6-digit code. Tell the assistant: *"Approve the IPPYTV code 123 456"*
   (it calls `ippytv_approve_device`), or run `ippytv-bridge approve 123456` on
   the computer. The code is valid for 10 minutes.
6. The card shows **Forbundet til …** (Connected to …). The app keeps the
   pairing in the Keychain and reconnects by itself whenever it is open, also
   after the app, the Apple TV or the bridge restarts, and when the
   computer's IP address changes.

### 6. Try it

Ask your assistant: *"Put DR1 on the TV."* Then: *"What's on DR2 tonight?"*,
*"Take a screenshot of the TV"*, or *"The picture keeps freezing, what's wrong?"*

## MCP clients

### Claude Code

```sh
claude mcp add --transport http ippytv "$(ippytv-bridge mcp-url)"
```

### Claude Desktop

Claude Desktop starts local servers itself over stdio, so it runs its own
bridge and you do not run `ippytv-bridge serve`.

> **Stop any running `ippytv-bridge serve` first**, including the systemd
> service (`systemctl --user disable --now ippytv-bridge`). Otherwise Claude
> Desktop's bridge cannot listen for the Apple TV on port 8787, fails with "address
> already in use" (`EADDRINUSE`), and the `ippytv_*` tools never appear.

#### One-click install

The extension contains the bridge and everything it needs. You do not need
to clone anything or install Node.js.

1. Download [`ippytv-bridge.mcpb`](https://github.com/Tobiasmidskards/ippytv-bridge/releases/latest/download/ippytv-bridge.mcpb)
   from the [latest release](https://github.com/Tobiasmidskards/ippytv-bridge/releases/latest).
2. Double-click it, or drag it into Claude Desktop's window or its
   Settings → Extensions, and select **Install**.
3. Optionally enter the **Apple TV address or pyatv id** in the extension's
   settings, after pairing pyatv in a terminal as in
   [step 2](#2-pair-pyatv-with-the-apple-tv-optional-recommended). The bridge
   finds `atvremote` by itself on `PATH` and in pipx's and Homebrew's usual
   folders (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`); pick the
   file only if it is somewhere else. Both settings can stay empty: Claude can
   then control IPPYTV while it is open on the TV, but not wake the TV.
4. Turn on remote control on the Apple TV as in
   [step 5](#5-turn-on-remote-control-on-the-apple-tv) and tell Claude the
   code.

If you used the manual setup before, remove the `ippytv` entry from
`claude_desktop_config.json` first, or the two bridges collide on port 8787.
An Apple TV you already paired stays paired: the extension uses the same
state file (`~/.config/ippytv-bridge/state.json`). To update, download and
install the newest file the same way.

#### Manual setup

Without the extension, clone and install the bridge as in
[step 1](#1-install-the-bridge), then add this to `claude_desktop_config.json`
(Settings → Developer → Edit Config) and restart Claude Desktop:

```json
{
  "mcpServers": {
    "ippytv": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/ippytv-bridge/dist/cli.js", "stdio"],
      "env": {
        "IPPYTV_APPLETV": "<apple-tv-ip>",
        "IPPYTV_ATVREMOTE": "/absolute/path/to/atvremote"
      }
    }
  }
}
```

Use absolute paths, because Claude Desktop starts the server with a short
`PATH`: `which node` and `which atvremote` show them, and the CLI is
`dist/cli.js` in the folder you cloned.

Check that the `ippytv` server runs (Settings → Developer).

Either way, the bridge listens for the Apple TV only while Claude Desktop
runs it, so keep Claude Desktop open while you pair the TV and while the
assistant controls it. If the bridge should be reachable all the time, run
`serve` as a service and use a client that supports HTTP instead.

### ChatGPT and other cloud clients

ChatGPT, Claude.ai custom connectors and other clients that run in the cloud
cannot reach `127.0.0.1` on your computer. They need a public **HTTPS**
address for the MCP port:

1. Keep the MCP server on `127.0.0.1:8788` and put **only that port** behind a
   TLS tunnel or reverse proxy, for example Tailscale Funnel or Cloudflare
   Tunnel, or Caddy/nginx with a certificate. Pass the path through unchanged.
2. The public URL is `https://<your-public-host>/mcp/<token>`, with the token
   from `ippytv-bridge mcp-url`. Anyone with this URL can control your TV:
   treat it as a password.
3. Add it in the client as a custom MCP server or connector (in ChatGPT this
   requires developer mode; see the client's own documentation).

Never expose port 8787 (the Apple TV link) or 8789 (live in browser) to the
internet.

### Other MCP clients

Any client that speaks streamable HTTP can use the single URL from
`ippytv-bridge mcp-url`. The token is accepted in the path (`/mcp/<token>`),
as `?token=`, or as an `Authorization: Bearer <token>` header. Clients that
only start local servers can use stdio as with Claude Desktop. A typical
`mcpServers` entry:

```json
{
  "mcpServers": {
    "ippytv": { "url": "http://127.0.0.1:8788/mcp/<token>" }
  }
}
```

## Troubleshooting

**The TV says no bridge was found** ("Ingen bro fundet på netværket").
Check that `ippytv-bridge serve` is running (with Claude Desktop: that
Claude Desktop is open and the IPPYTV extension or its `ippytv` server runs)
and that the computer and the Apple TV are on the same network (not a guest
network, and the computer's firewall allows TCP 8787 and mDNS on UDP 5353). Bonjour is off with
`IPPYTV_BRIDGE_MDNS=0`. You can always select **Indtast adresse manuelt**
(Enter address manually) and type the computer's IP address, e.g.
`<computer-ip>` (port 8787 is the default). Leave the code empty to get a code
to approve, or enter a code from `ippytv-bridge pair` to connect at once.

**The assistant says "IPPYTV is not connected".** IPPYTV must be open on
the Apple TV with remote control on: the **Fjernstyring** card shows
**Forbundet til …** (Connected to …). The connection is closed while the app
is in the background. With pyatv configured, the bridge opens the app by
itself when you ask for a channel. If the card shows **Prøv igen nu** (Try
again now) and **Ret adresse** (Edit address), the app cannot reach the
bridge; both keep the pairing.

**The Apple TV does not wake up or the app does not open.** Check that
pyatv is installed for the user running the bridge (`atvremote --version`),
that `IPPYTV_APPLETV` is set, and that `atvremote -s <apple-tv-ip> power_state`
works without asking for pairing. If it fails, run the `wizard` again as that
user. For Claude Desktop, pick `atvremote` in the extension's settings, or set
`IPPYTV_ATVREMOTE` to the absolute path in the manual setup.

**The assistant says a channel is playing, but you see something else.**
Ask it for `ippytv_status`: `tv.showing` says what is really on the screen
(see [Is it really on the TV?](#is-it-really-on-the-tv)).

## Tools

| Tool | What it does |
| --- | --- |
| `ippytv_status` | Bridge, app and Apple TV status, and what is really on the TV. |
| `ippytv_list_groups`, `ippytv_list_channels` | The channel groups and channels in the active profile, favourites and recent. |
| `ippytv_search_channels` | Finds channels from everyday speech: typos, "dr one", "Danish DR1 HD", or what is on now ("TV Avisen"). |
| `ippytv_get_guide` | Now and next for a channel. |
| `ippytv_play_channel` | Starts a live channel by name or id, waking the TV and opening IPPYTV if needed, and confirms it is on the TV. |
| `ippytv_playback` | Pause, play, stop, back. |
| `ippytv_screenshot` | A screenshot of what IPPYTV shows, video included. |
| `ippytv_diagnose_channel` | Why a channel does not play or stutters, with measurements and a ready-made report. |
| `ippytv_probe_channels`, `ippytv_find_alternatives` | Tests other versions of a channel without interrupting what plays, and recommends one that works. |
| `ippytv_list_profiles`, `ippytv_switch_profile` | Lists and switches IPPYTV profiles. |
| `ippytv_set_favorite` | Adds or removes a favourite. |
| `ippytv_refresh_library` | Reloads the channel list and programme guide. |
| `ippytv_working_start`, `ippytv_working_done` | Shows and hides the "AI working" glow on the TV. |
| `ippytv_show_message` | Writes one short sentence on the TV, such as what was put on and why. |
| `appletv_power`, `appletv_open_ippytv`, `appletv_remote` | Wake or sleep the Apple TV, bring IPPYTV forward, press remote buttons (pyatv). |
| `ippytv_approve_device`, `ippytv_create_pairing_code` | Pair an Apple TV with the bridge. |

No answer contains stream addresses, logo addresses, server addresses or
logins. Channels have ids like `c_9b1e…` and profiles like `p_4c0a…`, which
only mean something to the same IPPYTV installation.

Some text comes from the app itself and is currently in Danish: the
diagnosis `report` and findings, and some error messages. Field names and
codes are in English; your assistant can translate the text for you.

### Finding the right channel, and one that works

- Versions of the same channel are chosen automatically: "DR1" starts the
  normal version (or your favourite, or the one you watched last), "DR1 raw"
  starts the RAW version. Quality and tags are also read when the provider
  writes them in superscript ("DK: DR1 ᴴᴰ", "ᴿᴬᵂ").
- If several different channels match (for example "svt" → SVT1 and SVT2),
  `ippytv_play_channel` answers `ambiguous` with the candidates instead of
  guessing.
- If IPPYTV is on its profile picker (for example right after the Apple TV
  woke up), `ippytv_play_channel` opens the most recently used profile itself.
- `ippytv_diagnose_channel` without arguments explains the playing channel:
  not responding, refused, too many connections, expired account, placeholder
  picture, black or frozen picture, audio and video out of sync, stuttering,
  format, and more, with stream facts, player measurements and a timeline.
- `ippytv_find_alternatives` checks up to five other versions with one
  playlist request each and gives a `recommended` id. If the account allows
  only one connection and it is in use, nothing is tested and the answer
  says so instead of calling the channels dead.

### Is it really on the TV?

A running player does not mean the channel is on the TV: under the screen
saver or tvOS' user picker the channel keeps playing behind them. The app
therefore reports its `foreground` state, and the bridge combines it with
pyatv into `tv` in the answers from `ippytv_status`, `ippytv_play_channel`,
`ippytv_screenshot` and `appletv_open_ippytv`:

| `tv.showing` | Meaning |
|---|---|
| `channel` | The channel is on the TV with picture (`onScreen: true`) |
| `ippytv` | IPPYTV is in front, on another screen or without picture yet |
| `covered` | IPPYTV runs, but the screen saver, tvOS' user picker or Control Center is on top |
| `not_in_front` | The home screen, another app, or remote control is off |
| `apple_tv_off` | The Apple TV is asleep |
| `unknown` | Cannot be told (for example an older IPPYTV without the field) |

- When a channel is requested while IPPYTV is covered, the bridge starts the
  channel and brings the app forward with `launch_app` (`turn_on` only when
  the Apple TV is not on). It never presses select, menu or other keys: on
  the screen saver that opens its menu, and on the user picker it would pick
  another person's account.
- "Playing" is reported only when the requested channel plays full screen
  with picture and the app is in front. If the app is still covered after two
  attempts, the answer is `confirmed: false` with `tv.showing: "covered"` and
  what the user can do (press back on the remote or pick their user).

### "AI working" glow

While the assistant works, the TV can show a living, glowing edge around the
screen, like Siri on iPhone, but square like the TV, with soft waves of light
running along it. There is no text, the programme stays
undisturbed, and everyone in the room can see that the assistant is changing
the channel and that nothing is wrong with the TV.

- `ippytv_working_start` turns it on (optional `timeout_seconds`, 15–600,
  default 60). `ippytv_working_done` turns it off. Both can be called more
  than once.
- Every other tool call keeps it alive. It disappears by itself after
  `timeout_seconds` without calls, at the latest 10 minutes after start, and
  when the app loses its connection to the bridge.
- It never wakes the Apple TV or opens the app.

The bridge's server instructions ask the client to call start first and done
last. If your client ignores server instructions, add to its system prompt:

> When a request is about the TV or IPPYTV, call `ippytv_working_start` first
> and `ippytv_working_done` when you are done (also after an error).

### A short message on the TV

After the assistant has put something on, it can tell the people watching
what it chose and why, right on the TV: "DR2: Deadline, live now. The UHD
version did not respond, so this is the best one in 1080p." A small card at
the top of the screen, lit by the same light as the glow, writes the sentence
out like a streamed AI answer, stays a few seconds and disappears by itself.

- `ippytv_show_message` takes one sentence of at most 140 characters. A new
  message replaces the one on screen. Addresses are removed before the text
  reaches the TV.
- It never wakes the Apple TV or opens the app. When IPPYTV is not connected,
  nothing is shown and nothing is saved for later; the answer says so, and
  also when IPPYTV is not in front.

The server instructions and the play tool remind the client to send one. If
your client ignores server instructions, add to its system prompt:

> After you have put something on the TV, call `ippytv_show_message` once with
> one short sentence in my language: what is on, and why this one.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `IPPYTV_BRIDGE_MCP_TOKEN` | generated | MCP token. Without it, `serve` creates a 256-bit token and stores it in the state file. |
| `IPPYTV_BRIDGE_MCP_HOST` / `_PORT` | `127.0.0.1` / `8788` | MCP over HTTP (`/mcp/<token>`). |
| `IPPYTV_BRIDGE_APP_HOST` / `_PORT` | `0.0.0.0` / `8787` | Where IPPYTV connects (`/app`). |
| `IPPYTV_APPLETV` | – | The Apple TV's IP address (`-s`) or pyatv identifier (`--id`). Without it only the app level is available. |
| `IPPYTV_ATVREMOTE` | `atvremote` | Path to pyatv's `atvremote`. If it is not on `PATH`, the bridge also looks in `~/.local/bin` (pipx), `/opt/homebrew/bin` and `/usr/local/bin`. |
| `IPPYTV_BRIDGE_STATE` | `~/.config/ippytv-bridge/state.json` | Paired devices (only SHA-256 of their tokens), MCP token and pending pairings, mode 0600. |
| `IPPYTV_BRIDGE_MDNS` | `1` | `0` turns off the Bonjour announcement (`_ippytv-bridge._tcp`). The address must then be entered on the TV. |
| `IPPYTV_BRIDGE_NAME` | `IPPYTV-bro på <hostname>` | The name the Apple TV shows. The default is Danish for "IPPYTV bridge on <hostname>". |
| `IPPYTV_APP_BUNDLE_ID` | `dk.ippytv` | Used when the Apple TV will not open the `ippytv://` link directly. |
| `IPPYTV_BRIDGE_LIVE` | `1` | `0` turns off "Live in browser" (no port 8789; the app's uploads get 404). |
| `IPPYTV_BRIDGE_LIVE_HOST` / `_PORT` | `0.0.0.0` / `8789` | The viewer port for browsers (`/live/<token>/…`). |

The flags `--app-host`, `--app-port`, `--mcp-host`, `--mcp-port`,
`--live-host`, `--live-port`, `--state` and `--apple-tv` override the
variables.

### Commands

```sh
ippytv-bridge serve            # run the bridge with MCP over HTTP
ippytv-bridge stdio            # run the bridge with MCP over stdio (started by the client)
ippytv-bridge mcp-url          # the one URL to add to your MCP client
ippytv-bridge pair             # a code to enter on the TV together with the bridge's address
ippytv-bridge approve 123456   # approve the code the TV shows
ippytv-bridge devices          # paired devices and Apple TVs waiting for approval
ippytv-bridge revoke d_3f2a…   # remove a device; it is rejected at once
ippytv-bridge live-url         # the "Live in browser" addresses (--rotate: new token)
ippytv-bridge hosted           # hosted mode for many households (see "Hosted mode")
```

## Run as a service (systemd)

`~/.config/systemd/user/ippytv-bridge.service`:

```ini
[Unit]
Description=IPPYTV bridge for MCP
After=network-online.target

[Service]
ExecStart=/usr/bin/node /path/to/ippytv-bridge/dist/cli.js serve
Environment=IPPYTV_APPLETV=<apple-tv-ip>
EnvironmentFile=-%h/.config/ippytv-bridge/env
Restart=on-failure

[Install]
WantedBy=default.target
```

`~/.config/ippytv-bridge/env` (mode 0600) is optional and can set, for
example, `IPPYTV_BRIDGE_NAME`. Start it with:

```sh
systemctl --user daemon-reload
systemctl --user enable --now ippytv-bridge
loginctl enable-linger "$USER"   # keep it running without an active login
```

## Live in browser

Optionally, you can watch and hear what the Apple TV plays live in a
browser, for example Safari on an iPhone, VLC, or a Home Assistant camera.
It is the same bytes the TV plays, about one segment behind (typically 6–12
seconds). Neither the bridge nor the browser ever opens the channel itself,
so an account with one connection still uses only one. The contract (viewer
API, ingest, `set_live_viewers`, `AppState.liveShare`) is in
[PROTOCOL.md](PROTOCOL.md#live-in-browser).

1. **Apple TV:** on the **Fjernstyring** card, set **Vis live i browser**
   (Show live in browser) to **Til** (On). It applies from the next channel,
   so switch channel.
2. **Computer:** `ippytv-bridge live-url` prints two addresses: an HLS
   playlist (`…/live/<token>/index.m3u8`, with audio) and a status document
   (`…/live/<token>/status.json`: channel, now/next, whether there is video).
   The first call creates a 256-bit token; `--rotate` creates a new one and
   the old address stops working at once.
3. **On the home network:** open the playlist in Safari or VLC. The first
   picture comes after a few seconds, because the app only uploads while
   someone is watching.

It cannot be shared when the channel plays in the compatibility engine, is
direct MPEG-TS, fMP4 or encrypted, or started before the setting was turned
on. The card on the TV and `status.json` (`video.reason`) say why, and the
playlist then answers `503`. Turning remote control off turns sharing off
too. The bridge keeps at most 8 segments (160 MB) in memory and nothing on
disk. `status.json` does not count as a viewer, so a dashboard can poll it
without starting uploads.

**Away from home**, never port-forward 8789: anyone with the address can
watch, over plain HTTP. Instead use Home Assistant's *Generic Camera* with the
playlist as *Stream Source URL* (shown behind Home Assistant's own login), a
VPN such as Tailscale (`ippytv-bridge live-url --live-host <tailscale-ip>`
prints that address), or a TLS reverse proxy behind a login.

## Hosted mode

`ippytv-bridge hosted` runs one bridge for many households, for whoever offers
IPPYTV Connect: the in-app subscription that gives users a ready-made
connection to Claude or ChatGPT without running a server themselves. You do
not need it for your own setup; `serve` and `stdio` above work as before, for
free.

How it differs from `serve`:

- A household is one App Store subscription. The app proves it with the
  StoreKit 2 signed transaction, which the bridge verifies offline against the
  pinned Apple Root CA G3 (no App Store Server API key is needed). There is no
  pairing, no pyatv and no live in browser.
- Each household gets its own secret MCP address (`https://<host>/mcp/<token>`)
  and its own app connection. One household's address or transaction never
  reaches another household's Apple TV.
- The hosted connection only works while IPPYTV is open on the Apple TV: it
  cannot turn on the TV or open the app.
- When the subscription period ends, the app connection is closed and every
  tool answers that the subscription has ended. A renewal restores the same
  address. Households are forgotten 90 days after their subscription ended.

```sh
IPPYTV_HOSTED_PUBLIC_URL=https://connect.example.com ippytv-bridge hosted
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `IPPYTV_HOSTED_PUBLIC_URL` | – (required) | The public `https://` base address. It must use the default port 443: Claude connects to remote MCP servers only on 443. |
| `IPPYTV_HOSTED_HOST` / `_PORT` | `127.0.0.1` / `8790` | Where the hosted bridge listens. Put an https reverse proxy in front that forwards everything (including WebSocket upgrades on `/app`) to it. |
| `IPPYTV_HOSTED_STATE` | `~/.config/ippytv-bridge/hosted.json` | Households (a random id, the subscription key, the MCP token and the period end), mode 0600. |
| `IPPYTV_HOSTED_ENVIRONMENTS` | `Production,Sandbox` | Accepted App Store environments. `Sandbox` covers TestFlight. |
| `IPPYTV_HOSTED_PRODUCT_IDS` | `dk.ippytv.connect.monthly` | Accepted subscription product ids, comma-separated. |
| `IPPYTV_HOSTED_TRUST_PROXY` | `0` | `1` reads the client address for rate limiting from `X-Forwarded-For`. Only behind your own proxy. |

Endpoints on the one address: `POST /v1/connection` and
`POST /v1/connection/rotate` (the app fetches or replaces its MCP address),
`/app` (the Apple TV's WebSocket), `POST /mcp/<token>` (MCP), and
`GET /health`. See "Hosted bridge" in [PROTOCOL.md](PROTOCOL.md).

The hosted bridge never logs MCP tokens, signed transactions, transaction ids
or full addresses, and never stores screenshots: they pass through memory to
the MCP client only.

## Security

- Never port-forward 8787, 8788 or 8789 from your router.
- `ws://` is unencrypted: use it only on your own home network. The app
  refuses `ws://` to public addresses. To reach the bridge from outside, use a
  VPN or a reverse proxy with TLS (`wss://`).
- MCP over HTTP binds to `127.0.0.1` and always requires a token. Browser
  requests from other sites are rejected (Origin check).
- The Bonjour announcement reveals only name, port and path. A device on the
  network can ask to pair, but is approved only when the owner gives the
  assistant the code shown on their own TV.
- Codes expire after 10 minutes. A requested code is invalidated after 5
  wrong attempts, and at most three Apple TVs can wait for approval. After 20
  failed attempts in an hour, all pairing is refused until a new code is
  requested.
- "Live in browser": anyone with the `live-url` address can watch, so share
  it only with people in your home, and rotate it with
  `ippytv-bridge live-url --rotate` if it leaks. Only the connected, paired
  Apple TV can upload segments.
- Screenshots are never stored on disk, and the app refuses them while
  profile or account editing is open.

## Time limits

Requests to the app: 10 seconds (`set_activity` and `show_message` 3 seconds; screenshot 12
seconds, because the app waits briefly for a video frame; catalogue lookups
and `play_channel` 25 seconds, because right after launch the app waits up to
20 seconds for the profile's channels; `probe_channels` 90 seconds for up to
five checks in a row; `refresh_library` and `switch_profile` 3 minutes,
because they may load a large channel list and guide; the same applies to
`play_channel` while the app is on the profile picker or starting, because it
then opens a profile itself). `ippytv_play_channel` waits up to 25 seconds for
the app to connect after launching it with pyatv, up to 2 × 10 seconds for a
covered app to come forward, and up to 15 seconds for confirmed playback. It
never reports success without `playing` from an app that is in front. If the
Apple TV rejects the `ippytv://` link twice, the app is opened by its bundle
id (`dk.ippytv`) and the channel is sent over the app connection.

## Development

```sh
npm ci
npm test            # vitest: fake pyatv, real WebSockets on random ports
npm run typecheck
npm run build
```

### Releasing

The bridge is published to the [MCP Registry](https://registry.modelcontextprotocol.io)
as `dk.hrmis/ippytv-bridge`, with the `.mcpb` file of a GitHub release as its
package (`server.json`). A version can be published only once, so every
release needs a new version.

1. Set the new version: `npm version <version> --no-git-tag-version`
   (`package.json` and `package-lock.json`), and by hand in `manifest.json`,
   `server.json` (`version` and the `v<version>` in `packages[0].identifier`)
   and `BRIDGE_VERSION` in `src/appLink.ts`. `npm test` fails if they differ.
2. `npm run pack:mcpb` builds `ippytv-bridge.mcpb` from the lockfile's
   production dependencies and writes its SHA-256 to `server.json`.
3. `gh release create v<version> ippytv-bridge.mcpb --repo Tobiasmidskards/ippytv-bridge`.
   Upload exactly this file: packing again gives a new hash, and clients
   refuse a file whose hash differs from `server.json`.
4. Commit `server.json`.
5. Log in with the DNS key of `hrmis.dk` and publish:
   `MCP_PRIVATE_KEY=… mcp-publisher login dns --domain hrmis.dk`, then
   `mcp-publisher publish`.

## License

[MIT](LICENSE)
