# Watch Party

Watch YouTube videos together with friends, in sync.

One person runs the server; everyone else opens the room link. Playback state
(play/pause/seek/speed/video) is shared, and every client continuously corrects
its own drift against a server-authoritative timeline.

Works on Windows and Linux. Pure Rust, no platform-specific code.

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

## Quick start

### 1. Run the server

    cargo run -p sync-server --release -- --port 8080

On Windows (PowerShell):

    cargo run -p sync-server --release -- --port 8080

### 2. Share the link

Send your friends `http://<your-ip>:8080/room/<name>`, for example:

    http://192.168.1.42:8080/room/friday-night

Anyone can open that link in a browser. No install needed.

If you're behind a router, forward port 8080 to the host machine, or use a
tunnel such as `tailscale` or `cloudflared`.

### 3. (Optional) Native desktop window

    cargo run -p sync-client --release -- http://192.168.1.42:8080 --room friday-night

Linux system dependencies for the native window (WebKitGTK):

    sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libssl-dev pkg-config

(Older distros may need `libwebkit2gtk-4.0-dev` and `libsoup2.4-dev` instead.)

## CLI

### sync-server

| Flag | Default | Description |
| --- | --- | --- |
| `--host <addr>` | `0.0.0.0` | Address to bind |
| `-p, --port <n>` | `8080` | Port to bind |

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
- **Anyone can control playback.** There is no host lock yet.
- **Embedding.** Some videos block embedding; the client shows a clear message
  when that happens.
- **Clock sync accuracy** is roughly half your round-trip time, typically
  10-50ms on a LAN.

## Ideas for next steps

- Host permissions (only the host can play/pause/seek)
- Up-next queue with voting
- Room passwords / private rooms
- Voice chat
- Reconnect with full state replay after a long disconnect
