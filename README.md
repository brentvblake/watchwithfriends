# Watch Party

Watch YouTube videos together with friends, in sync.

Both people run the app, whoever creates a room hosts it, and the two browsers
connect directly to each other. Playback state (play/pause/seek/speed/video) is
shared, and every client continuously corrects its own drift against the host's
timeline.

Nothing is hosted and nothing needs port forwarding - the two of you exchange a
connection code once per session. There is also a plain LAN mode, where friends
on the same network just open a link.

Works on Windows and Linux.

## How the sync works

The server holds the single source of truth:

    { video_id, playing, position, rate, updated_at }

`updated_at` is stamped on the **server** clock. Each client:

1. Pings the server every 5s and estimates `server_now = local_now + offset`,
   where `offset = server_time + rtt/2 - local_now` (smoothed with an EMA).
2. Projects the shared timeline forward:
   `expected = position + (server_now - updated_at) / 1000 * rate`
3. Runs a watchdog every 400ms. If the local player drifts more than 1.5s from
   `expected`, or is in the wrong play/pause state, it snaps back.

Every state change is tagged with the peer that caused it, so a client never
fights its own command.

## For your friends: one line

**Windows** - paste into PowerShell:

    irm https://raw.githubusercontent.com/brentvblake/watchwithfriends/master/install/install.ps1 | iex

**Linux** - paste into a terminal:

    curl -fsSL https://raw.githubusercontent.com/brentvblake/watchwithfriends/master/install/install.sh | bash

Either one downloads the latest release, checks it against the SHA-256
published with it, installs it under your own user folder, and adds it to the
Start Menu or applications menu. No administrator rights and nothing outside
your home directory. It updates itself from then on.

Or just download the file from the [latest release](../../releases/latest) and
open it - `watch-party-windows.exe` or `watch-party-linux`.

Then: open the app, type the same room name as your friend, press **Open
room**.

**Stopping it.** Just close the Watch Party window. On Windows there is no
console window to close, so the program watches for the page going away and
stops itself within about a minute - otherwise every launch would leave
another copy running.

**Updates.** The app checks GitHub for a newer release when it starts and shows
a bar at the top when there is one, with an **Update now** button that
downloads and installs it in a single click. Restart the app and you are on the
new version. You never have to come back here.

Before replacing anything it checks the download against the `.sha256` published
with the release, so an interrupted download cannot leave you with a broken app,
and it keeps your previous version alongside as `.old` in case the new one
misbehaves. It will decline to update a build running from a `target/` directory
or from a folder it cannot write to, and says so.

The check is one anonymous request to GitHub's API, cached for six hours, and it
sends nothing about you. Offline, it simply says nothing.

On Windows, SmartScreen may say it does not recognise the program. That is
because it is not signed by a company, not because anything is wrong with it;
choose "More info" then "Run anyway".

### Where your settings live

Your name, room and quality are kept in a file, so clearing your browser does
not lose them:

- **Windows** - `%APPDATA%\watch-party\settings.json`
- **Linux** - `~/.config/watch-party/settings.json`

If the app ever fails to start on Windows there is no console to print to, so
the reason is written to `last-error.log` beside that file.

Releases are built by [`.github/workflows/release.yml`](.github/workflows/release.yml)
when a tag is pushed:

    git tag v0.1.0 && git push origin v0.1.0

## Building it yourself

### 1. Run it

    cargo run -p sync-server --release

Same command on Windows (PowerShell). No port flag needed: the server starts at
port 8080 and, if something else already has it, moves up to the next free one
(8081, 8082, ... up to 8099). Pass `--port <n>` only if you need one specific
port; it then fails rather than moving, so port forwarding stays predictable.

### 2. Share the link

On startup the server prints the exact link to send, for example:

    Send your friends this link:

        http://192.168.1.42:8081/room/friday-night

Copy that line to your friends. Anyone can open it in a browser, no install
needed. Any room name works - everyone on the same link watches together.

If you're behind a router, forward **the port the server printed** to this
machine, or use a tunnel such as `tailscale` or `cloudflared`.

### 3. (Optional) Native desktop window

Use the same host and port the server printed:

    cargo run -p sync-client --release -- http://192.168.1.42:8081 --room friday-night

Linux system dependencies for the native window (WebKitGTK):

    sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libssl-dev pkg-config

(Older distros may need `libwebkit2gtk-4.0-dev` and `libsoup2.4-dev` instead.)

## Tests

    ./scripts/test-all.sh          # Linux
    .\scripts\test-all.ps1         # Windows

**Syntax** (`node scripts/check-syntax.mjs`) - parses every client module.
`app.js` reaches for the DOM so Node cannot import it, and a syntax error there
would leave a blank page that no other test would catch.

**Rust** (`cargo test -p sync-server`) - 47 unit tests over the room state
machine, the host role and the exact JSON the browser client expects, plus 32
end-to-end tests that start the real server on an ephemeral port and drive it
over real WebSockets.

**JavaScript** (`node --test "sync-server/src/static/*.test.mjs"`) - 147 tests
over the pure logic: the clock-offset and drift projection
(`static/sync-math.js`), the room state machine (`static/room-state.js`), the
transports, connection codes and handshake (`static/transport.js`,
`handshake.js`, `peer.js`), and screen capture and renegotiation
(`static/screen.js`, `negotiation.js`) - the browser APIs against fakes. No
browser needed.

The glob is quoted so Node expands it rather than the shell: `node --test`
given a bare directory does not discover tests on every Node version.

**Browser path** - checks the seams the others cannot reach: that the JSON
`static/app.js` builds is the JSON the server accepts, that the whole ES module
graph resolves over HTTP with every imported name exported, and that the page
has every element the handshake UI reaches for. Needs a running server:

    node scripts/smoke-test.mjs http://127.0.0.1:8080

**Conformance** - replays identical scenarios through the Rust `Room` and the
JavaScript port and compares the results. The Rust version is the
specification, so a disagreement is a bug in the port. Needs a running server:

    node scripts/conformance.mjs http://127.0.0.1:8080

**Real browser** - drives headless Chrome over the DevTools Protocol: no
Playwright, no downloads, just the browser already installed. Checks the things
only a browser can answer - that the page boots without a console error, that
the modules load and run, that the clock converges, and that two pages really
do connect over WebRTC and see each other. Needs a running server and Chrome or
Chromium on `PATH`:

    node scripts/browser-test.mjs http://127.0.0.1:8080

See [ROADMAP.md](ROADMAP.md) for what is not yet covered, and for the
screen-sharing plan.

## CLI

### sync-server

| Flag | Default | Description |
| --- | --- | --- |
| `--host <addr>` | `0.0.0.0` | Address to bind |
| `-p, --port <n>` | auto | Exact port to bind. Omitted: first free port from 8080 up |
| `--no-open` | off | Do not open a browser on startup |

Useful endpoints:

- `GET /version` - what this build is, and the repo it checks for updates

Useful endpoints:

- `GET /healthz` - liveness check
- `GET /rooms` - JSON list of active rooms

### sync-client

| Flag | Default | Description |
| --- | --- | --- |
| `<server>` | required | Base URL of the server |
| `-r, --room <id>` | none | Open a room directly |
| `--title <s>` | `Watch Party` | Window title |
| `--width` / `--height` | `1280` / `800` | Initial window size |
| `--devtools` | off | Open the web inspector |

## Notes and limitations

- **Volume is local.** Each person controls their own volume; sharing it would
  be a poor experience when someone is on headphones.
- **Anyone can control playback.** Creating a room makes you the host, but the
  role only decides who streams, not who is in charge. Anyone can pause.
- **No TURN relay.** If two networks cannot be hole-punched, the connection
  fails rather than falling back; the host can forward a port to work around it.
- **If the relay drops**, the app keeps retrying with a widening gap, and
  anyone already connected stays connected - media does not go through the
  relay. A friend who drops out is reintroduced when they come back.
- **Screen sharing** goes up to 4K60, through 1440p60 and 1080p60. What you
  actually get is capped by your upload speed and by the size of the window you
  share; the picker states the uplink each setting needs, and the app says so
  when a capture comes back smaller than you asked for.
- **Embedding.** Some videos block embedding; the client shows a clear message
  when that happens.
- **Clock sync accuracy** is roughly half your round-trip time, typically
  10-50ms on a LAN.

## Rooms you can just open

**Your friends do nothing.** They download the app, type a room name, and press
**Open room**. One person - whoever maintains the build - deploys a relay once,
and every copy of the app carries its address.

### The one-time setup, for whoever publishes releases

    cd relay/worker
    npx wrangler login      # a browser sign-in, once
    npx wrangler deploy

It prints a URL. Put that in the repository under **Settings -> Secrets and
variables -> Actions -> Variables** as `WATCH_PARTY_RELAY`, and every release
built after that has it baked in. Building by hand:

    WATCH_PARTY_RELAY=https://watch-party-relay.you.workers.dev \
      cargo build -p sync-server --release

Without it the app still works; it asks for an address, and the code exchange
is there as a fallback.

### What the relay does

It carries only the WebRTC handshake - a few kilobytes per session. **Video
and audio never pass through it**, and it stores nothing, so a saved room is
just a name you both remember. Whoever is in a room first owns the playback
timeline. See [relay/worker/README.md](relay/worker/README.md).

## When something does not work

Press **Debug log** in the sidebar, then **Copy log**, and send it over. It
records which addresses WebRTC found, what the connection state did, and what
the relay said - which is what decides why two people could not meet, and none
of it is visible otherwise.

The line to look for is the one listing the addresses found. If it says only
`host`, the STUN lookup did not get through and a connection to someone
outside your own network cannot form. If both sides show `srflx` and the
connection still fails, the two networks will not punch through to each other,
and with no TURN relay there is nothing to fall back to.

**Check both people are on the same version**, shown under "Check for
updates". Older builds have no relay in them at all.

### "Could not replace the program: Access is denied"

An update was installed and the app was never restarted, so the previous
version is still running and holds its own file open. **Close the app
completely - the window and the small console window - then open it again.**
The leftover file is cleared on startup and the update will work.

The app now refuses a second update before a restart rather than failing this
way, so this should only affect copies older than v0.1.17.

### The installer says "Cannot create a file when that file already exists"

The same cause, seen from the installer: the app is open, so the file it
wants to move aside is locked. The installer now offers to close the app for
you and falls back to another name if it cannot clear the old one, so
re-running the one-line command is enough.

## Keyboard

| Key | Does |
| --- | --- |
| `Space` or `K` | Play or pause, **for everyone** |
| `J` or `←` | Back 10 seconds, for everyone |
| `L` or `→` | Forward 10 seconds, for everyone |
| `M` | Mute - only for you |
| `F` | Fullscreen |
| `/` | Jump to the chat box |
| `?` | Show this list in the app |

They do nothing while you are typing, so a message is never eaten by one.

## Watching with the same person often

The app remembers who you last watched with, the room, your name and your
quality setting, and offers a single button - "Host for Alex" or "Join Alex" -
that goes straight into the half of the exchange you did last time, with the
code already on your clipboard.

The two codes themselves cannot be saved. An offer contains ICE credentials
and a port mapping that only last for one session, so a stored one would fail
to connect. Removing the exchange altogether needs one side reachable at a
fixed address, which means forwarding a port on the router.

## What is next

See [ROADMAP.md](ROADMAP.md) for the plan, what is decided and what is still
open. The short version: screen sharing, so you can watch anything rather than
only YouTube.
