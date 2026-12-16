# Roadmap

Where this project is, what we want it to become, and the constraints that
decide how. Living document - edit freely.

## Where we are now

Working, and covered by tests:

- One self-contained binary. It serves the web client, so friends need only a
  link and a browser.
- Automatic port selection, and it prints the link to share.
- Rooms, membership, chat, server-authoritative playback timeline, clock sync.
- 56 tests: 31 unit, 25 end-to-end over real HTTP and real WebSockets, plus a
  browser-path smoke test.

### Three bugs the tests found

Worth recording, because the app had never actually worked end to end and all
three failed silently rather than loudly.

1. **Every playback command was dropped.** `app.js` sent
   `{type:'command', command:{...}}`, but `ClientMessage::Command` is a newtype
   variant, so serde expects the command's fields flattened alongside the tag.
   The server logged "ignoring malformed message" and did nothing. Play, pause,
   seek, load and rate were all dead.
2. **`welcome` was never delivered.** `direct_tx.send(...)` is an `async fn`,
   and the call site was `let _ = direct_tx.send(...)` - which builds a future
   and drops it unawaited. The client therefore never learned its own peer id
   or the current room state.
3. **`pong` was never delivered**, same cause. Clock sync could never converge,
   so the drift correction had nothing to correct against.

`cargo clippy` had been reporting 2 and 3 as `non-binding let on a future`.
Worth keeping clippy clean, since it was right.

## The two modes we want

These are genuinely different features that happen to share a room, a member
list and a chat box. Keeping them separate keeps each one simple.

### Mode A - synchronised YouTube (built)

Each person's browser plays its own copy; the server shares only a timeline.
Costs almost no bandwidth and survives a bad connection, because a struggling
client just re-seeks. This is what exists today.

### Mode B - screen share (wanted)

The host captures a window and streams pixels. Whatever the host can play, the
guest can watch - Stremio, a local file, anything. No timeline sync needed:
the pixels *are* the sync.

This is the Stremio case, and it is the more useful of the two.

## The architecture: peer to peer, like a co-op game

**Decided.** Both people install the app. Creating a room makes you the host.
Your friend's app connects directly to yours. Playback state and screen share
both travel over that direct connection. Nothing of ours runs in between.

The app is no longer "Brent's server that friends visit" - it is a program two
people run, either of whom can host. This is the direct-IP model from games
like Minecraft, not the Steam matchmaking model.

### What this unlocks

Running the app locally means its UI is served from `127.0.0.1`, and
**`localhost` counts as a secure context**. So `getDisplayMedia` works with no
certificates, no tunnel and no deployed host. The HTTPS obstacle that blocked
screen capture over a LAN link simply does not exist in this model.

### Finding each other: paste a connection code

The only step that cannot be purely local is the first handshake - two machines
behind home routers cannot open a connection unaided. We do it by hand, with no
third party:

1. Host creates a room; their app shows a connection code (a compressed WebRTC
   offer plus candidates).
2. Host pastes it to their friend over Discord.
3. Friend pastes it into their app, which produces an answer code.
4. Friend sends that back; host pastes it in. Connected.

Four copy-pastes between two people, once per session. Not elegant, but it
needs nothing at all beyond the app and a chat window they already have.

Hole punching is assisted by public STUN servers, which are free and run by
Google and others. **No TURN relay**, so if a particular pair of networks
cannot be punched through, the connection fails rather than falling back.

Worth knowing: this is not a dice roll each session. Whether hole punching
works is a property of your two networks, so if it works once it will keep
working. If it turns out your pair is one of the roughly 15% that cannot
connect directly, the remedy is a forwarded port on the host's router - the
Minecraft answer - and we will deal with that if it happens rather than
building for it now.

### The cost

The guest's browser talks to the host's browser, so the playback timeline has
to be owned by the host's browser. **The room state machine moves from Rust
into JavaScript.** The Rust binary's job shrinks to serving the UI locally and
helping with the handshake.

**Done.** The state machine now exists in both languages: `room.rs` remains the
specification, `static/room-state.js` is the port, and `scripts/conformance.mjs`
proves they agree by replaying the same scenarios through each. The Rust tests
were not wasted - they were the specification the port was written against.

Keeping both for now is deliberate: the Rust version is what the conformance
test checks against, and it still serves the UI over WebSocket while the
WebRTC transport is built. Once the data channel works and is trusted, the
server side can go.

## Screen sharing

The host captures a window and streams it. Whatever the host can play, the
guest can watch, Stremio included. No timeline sync needed: the pixels are the
sync. This is the feature that matters most.

### Where the quality comes from

Discord's free tier caps at 720p30 by policy, not physics. We set the encoder
ourselves:

- `maxBitrate` raised explicitly. WebRTC defaults to a conservative ~2.5 Mbps;
  1080p60 of moving video wants 10-15.
- `contentHint = 'motion'`, which biases the encoder towards framerate over
  per-frame detail - right for video playback.
- `degradationPreference = 'maintain-framerate'`.
- Prefer AV1 or VP9 for quality per bit; H.264 when hardware encoding matters
  more.

### The two remaining constraints

- **Linux cannot capture system audio** through `getDisplayMedia`. **Decided:
  share a browser tab.** Tab audio works on both platforms, so there is one
  code path rather than two, and `audioAdvice()` explains the fix when a
  capture arrives silent. For Stremio that means Stremio Web in a tab. The
  PipeWire-monitor route would keep the desktop app but is Linux-only.
- **Upload bandwidth is the ceiling**, and it is the real limit rather than
  anything in WebRTC: 1080p60 wants 8-12 Mbps sustained, 1440p60 about 22, 4K60
  about 45. The picker states each figure. No encoder setting fixes a slow
  uplink, though WebRTC degrades rather than breaking when it cannot keep up.
- **The source caps the resolution.** Capture constraints are upper bounds, so
  sharing a 1080p monitor at the 1440p setting gives 1080p.

DRM is a related limit: Widevine content (Netflix, Disney+) captures as black
frames. Stremio's usual non-DRM sources are fine. Not fixable.

### Scale

More than two people works: the host holds one connection per guest, and
"Host a room" can be pressed again to invite the next one. Anyone connected
can share - it is not a host-only power - because both sides run the same
negotiation and the politeness guard was already in place for it.

A mesh is fine for one or two guests. Past about three the host's upload is
divided between them and screen sharing degrades; that would need an SFU,
which is a real server and a different project. Playback sync alone costs
almost nothing, so a larger room is fine as long as nobody is sharing.

## Test gaps

What the current tests do *not* cover, worst first:

- ~~The drift-correction maths.~~ Extracted to `static/sync-math.js` and
  covered by 29 tests. Extracting it turned up a latent bug: `0` was being used
  to mean "no clock estimate yet", so a genuinely near-zero offset - both
  people on one machine - was re-seeded unsmoothed on every sample. The
  sentinel is now `null`.
- **ICE and NAT traversal.** The handshake wiring is tested against a fake
  `RTCPeerConnection` - who gets which message, what the codes look like, how
  failures are reported - but whether two particular networks can actually be
  punched through is not something a test can answer. Two real machines, two
  real networks.
- **Playing an actual video.** `scripts/browser-test.mjs` now drives real
  Chrome and covers booting, the module graph, clock convergence and a genuine
  two-page WebRTC connection, but it stops short of loading a YouTube video and
  checking both players stay in step, which needs the network.
- **`sync-client`** has no tests at all.
- **Reconnection.** The client reconnects on drop; nothing checks it resyncs.
- The smoke test's live half mirrors `app.js`'s message shape rather than
  importing it, so it catches server regressions but leans on its static check
  to catch client drift.

## Plan

### 1. Done
- [x] Automatic port selection and a printed share link
- [x] 56 tests; fixed the three bugs they found

### 2. Make the app self-hosting
- [x] Creating a room makes you its host; the role passes to the
      longest-present peer if the host leaves, so the room outlives them
- [x] Empty rooms are discarded instead of accumulating for the life of the
      process
- [x] The binary opens the default browser on startup, on `localhost` rather
      than the LAN address, because only a secure origin may capture a screen
- [x] Prebuilt downloads per platform, so friends need no Rust and no terminal
- [x] Extract the drift maths into `static/sync-math.js` as pure functions,
      with 29 tests. This is the specification the ported version has to match

### 3. Peer to peer
- [x] Port the room state machine to `static/room-state.js`, with the Rust
      tests as the specification. 46 ported tests, plus `scripts/conformance.mjs`
      which replays identical scenarios through both and compares them
- [x] WebRTC data channel between the two browsers, public STUN
      (`static/peer.js`), non-trickle ICE with a timeout so a slow network
      cannot hang the UI
- [x] Connection codes: deflate + base64url, roughly 550-1200 characters
      (`static/handshake.js`)
- [x] Transport abstraction (`static/transport.js`): the UI talks to a
      WebSocket, to the room in its own page when hosting, or to the host over
      a data channel, and cannot tell which
- [x] Paste-a-code handshake UI on both sides
- [x] Verified in real Chrome: two pages connect over real ICE and a real data
      channel (`scripts/browser-test.mjs`)
- [ ] **Verify across two real machines on different networks.** Loopback
      proves the handshake and the code format; it says nothing about whether
      two home routers can be punched through

### 4. Screen sharing
- [x] Linux audio: **share a browser tab**. Tab audio is captured on Windows
      and Linux alike, so one code path serves both; a window or a whole screen
      gives silence on Linux. The UI says so when a capture arrives silent.
- [x] Capture and send over the existing peer connection (`static/screen.js`)
- [x] Renegotiation over the data channel (`static/negotiation.js`), so
      starting a share needs no further code swapping
- [x] Encoder settings exposed, with a quality picker that takes effect
      mid-share without renegotiating. 720p30 up to **4K60**, via 1440p30 and
      1440p60; each option states the uplink it needs, since that is what
      decides whether it is realistic. 1080p was never a technical ceiling.
- [x] A capture smaller than the setting asked for is explained, rather than
      leaving the picker looking broken when a 1080p monitor is shared at 1440p
- [x] Outbound stats shown, so "it looks bad" has an explanation
- [ ] **Try it on a real pair of machines.** Untested against a real encoder, a
      real uplink and a real Stremio window

### 5. Polish
- [x] Update check: the app asks GitHub on startup and shows a direct download
      link when a newer release exists, so nobody has to go looking. Runs in
      the browser, so it costs no Rust dependency and no binary size. The
      release workflow now refuses a tag that disagrees with the crate version,
      because a mismatch makes the check either nag forever or never fire.
- [x] One-click self-update (`src/update.rs`). Each release now publishes a
      `.sha256`, which is verified before anything is replaced; the current
      binary is renamed aside rather than overwritten, which is what makes it
      work on Windows, and is kept so a bad update can be undone. Refuses to
      run from a build tree or a folder it cannot write to, and the client
      supplies no URL at all - the server derives it, so a page cannot choose
      what gets downloaded.
- [ ] Verify a self-update on Windows. The rename-while-running behaviour is
      the part that differs most between the two platforms
- [x] One-line installers (`install/`) that verify the published SHA-256
      before installing anything. The Linux one was run end to end; the
      PowerShell one could not be parse-checked here, as this machine has no
      pwsh.
- [x] A settings file (`src/settings.rs`) rather than `localStorage`, so
      clearing browser data does not lose your name. Writes merge server-side
      and are debounced.
- [x] No console window on Windows in release builds, with fatal errors
      written to `last-error.log` since a GUI-subsystem program has nowhere
      to print.
- [x] Keyboard shortcuts (`static/shortcuts.js`), with the keymap as a pure
      function so "not while typing" is tested rather than hoped for.
- [x] Reconnecting: the relay socket retries with a doubling delay and
      jitter, and a peer that returns under a new id is reintroduced instead
      of ignored. Anyone already watching is unaffected, since media never
      went through the relay.
- [ ] **Unguessable room names by default.** The room name is currently the
      only thing keeping a stranger out of your session, and a name like
      `friday-night` is guessable. This is a gap rather than a nicety.
- [x] Opens as an app window rather than a browser tab: `--app=` on a
      Chromium browser gives no tab strip, no address bar and its own taskbar
      entry. `--tab` forces the old behaviour, and a machine with only Firefox
      falls back to an ordinary tab.
- [x] A "Check for updates" button, which skips the six-hour cache and says
      so when you are already up to date
- [x] Monochrome theme built around the app's icon
- [x] Remembers who you watch with, the room, your name and your quality, and
      offers a one-click "Host for Alex" / "Join Alex". Codes are copied to the
      clipboard the moment they exist.
- [x] The invite button copies the machine's network address rather than
      `localhost`, which was no use to anybody, and hides itself when there is
      no such address

### What cannot be removed without a forwarded port

The code exchange itself. An offer carries ICE credentials and a port mapping
that are valid for one session, so a saved one simply fails to connect.
Skipping the exchange needs one side reachable at a known address, which means
forwarding a port - declined, so the exchange stays. Everything around it is
now remembered, which takes it from roughly eight actions to two pastes.
- [ ] Graceful behaviour when the host's upload cannot keep up
- [ ] Guest-to-host sharing, if it is ever wanted (the glare guard is already
      in place for it)

## Why this is not a native-webview app

Measured, not assumed. A `wry`/`tao` window using the system webview was built
and probed on this machine (Fedora 44, KDE, Wayland):

- The generic `WebViewBuilder::new` fails outright under Wayland - "the window
  handle kind is not supported" - because the GTK backend only understands
  X11. `WebViewBuilderExtUnix::new_gtk` fixes that, and is now used.
- **WebKitGTK has no WebRTC.** `RTCPeerConnection` is undefined. Switching on
  `enable-webrtc` and `enable-media-stream` before the page loads changes
  nothing, because Fedora builds the library without it: `createOffer` and
  `setLocalDescription` do not appear in `libwebkit2gtk-4.1.so` at all, and
  neither does any `webrtcbin` glue. `getDisplayMedia` *is* present, which is
  worse than useless - a capture with nowhere to send it.

WebView2 on Windows is Chromium and would be fine, so going native would mean
the headline feature working on one platform only. Bundling Chromium, as
Electron does, would work everywhere and turn a 3 MB download into 150 MB.

So the app opens a Chromium window in `--app=` mode instead: no tab strip, no
address bar, its own taskbar entry, and the full WebRTC stack. The native
window code is kept and now works under Wayland, but it is not the default.

## Platform

Linux **and** Windows, both first class. Either person can host, so anything
that works on only one platform breaks the feature for whoever is on the other.

This bites hardest on screen-share audio: `getDisplayMedia` captures system
audio on Windows but not on Linux, and the PipeWire-monitor workaround is
Linux-only. Capturing a browser tab works on both, which is the strongest
argument for the Stremio Web approach over the desktop app.

The sync maths are plain arithmetic and the tests run under `node --test` on
both.

## Decisions made

- **Peer to peer, no backend of ours.** Both install the app; either can host.
- **The host is whoever created the room**, and the role is not sticky: if they
  leave, it passes to the longest-present peer rather than ending the session.
  Playback control stays shared - anyone can pause - because the host role is
  about who *streams*, not who is in charge.
- **No Tailscale**, no VPN mesh.
- **No TURN relay.** A pair of networks that cannot be punched through fails,
  and we fix it with a forwarded port if it ever actually happens.
- **No UPnP.** Fails silently and opens a port to the internet.
- **A deployed signalling relay** is now the main path, reversing the earlier
  decision. Everything else that gives a bookmarkable room - port forwarding,
  UPnP, a VPN mesh - needs the router touched, and UPnP was measured as
  refused outright by the FRITZ!Box here (`errorCode 403`). The relay carries
  only the handshake, never media, stores nothing, and fits a free tier many
  times over. The copy-paste exchange remains as the fallback for when no
  relay is configured or reachable.

## Open questions

- Does your friend ever need to share *their* screen, or is the host always the
  one streaming? One-way is simpler.
- Is the YouTube sync mode worth keeping once screen share works? Screen share
  handles YouTube too, at the cost of bandwidth. Keeping both means maintaining
  both.
- Two people, or more? Two is a meaningfully simpler program than eight.
