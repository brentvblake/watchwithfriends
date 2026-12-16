# Signalling relay

Lets two browsers behind home routers find each other. It carries only the
WebRTC handshake - a couple of SDP blobs and some ICE candidates, a few
kilobytes per session. **Video and audio never pass through it**; those go
directly between the two machines. Nothing is stored: a room exists only
while someone is connected to it.

## Deploying it

One time, from this directory:

    npx wrangler login
    npx wrangler deploy

It prints a URL like `https://watch-party-relay.<you>.workers.dev`. Put that
in the app's relay box, or build with it as the default.

The free plan covers this many times over: a session is a handful of small
messages, against an allowance of 100,000 requests a day.

## Running it yourself instead

The same protocol is implemented in Rust in `../src/lib.rs`, which is what the
tests drive:

    cargo run -p relay --release -- --port 9000

## Protocol

Connect a WebSocket to `/r/<room>`. The room name is 1-64 characters of
`[A-Za-z0-9_-]`.

| Message | Direction | Meaning |
| --- | --- | --- |
| `{type:"hello", peer_id, peers}` | to you, on connect | your id, and who was already here |
| `{type:"peer-joined", peer_id}` | to the room | somebody arrived |
| `{type:"peer-left", peer_id}` | to the room | somebody left |
| anything else | you send | forwarded to `to`, or to everyone else when `to` is absent |

`from` is stamped by the relay, so a peer cannot claim to be somebody else.
Messages over 64 KB are dropped, and a room holds at most 8 peers.

**Whoever arrives later makes the offer.** `hello` lists who was already
present, which is how a joiner knows.
