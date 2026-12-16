#!/usr/bin/env node
//
// Conformance test: the JavaScript port vs the Rust original.
//
// Replays identical scenarios through both and compares the result. The Rust
// `Room` is the specification, so any disagreement is a bug in the port - this
// is what makes the transport swap safe to do.
//
// Clocks and peer ids necessarily differ between the two, so only the
// semantically meaningful fields are compared.
//
// Usage:  node scripts/conformance.mjs [http://host:port]

import { Room, handleClientMessage } from '../sync-server/src/static/room-state.js';

const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const wsBase = base.replace(/^http/, 'ws');

let failures = 0;
const report = (ok, label, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${!ok && detail ? `\n        ${detail}` : ''}`);
  if (!ok) failures += 1;
};

/* ----------------------------------------------------------- scenarios */

// Each step is [peer, message]. "host" is the first peer to join.
const scenarios = {
  'basic playback': [
    ['host', { type: 'join', name: 'Host' }],
    ['guest', { type: 'join', name: 'Guest' }],
    ['host', { type: 'command', kind: 'load', video_id: 'dQw4w9WgXcQ' }],
    ['host', { type: 'command', kind: 'play', position: 30 }],
    ['host', { type: 'command', kind: 'seek', position: 90.5 }],
    ['host', { type: 'command', kind: 'rate', rate: 1.5 }],
    ['host', { type: 'command', kind: 'pause', position: 95.25 }],
  ],

  'clamping': [
    ['host', { type: 'join', name: 'Host' }],
    ['host', { type: 'command', kind: 'play', position: -50 }],
    ['host', { type: 'command', kind: 'rate', rate: 99 }],
  ],

  'rate floors': [
    ['host', { type: 'join', name: 'Host' }],
    ['host', { type: 'command', kind: 'rate', rate: 0.01 }],
  ],

  'load resets the playhead': [
    ['host', { type: 'join', name: 'Host' }],
    ['host', { type: 'command', kind: 'play', position: 600 }],
    ['host', { type: 'command', kind: 'load', video_id: 'newvideo01' }],
  ],

  'seek does not change play state': [
    ['host', { type: 'join', name: 'Host' }],
    ['host', { type: 'command', kind: 'play', position: 10 }],
    ['host', { type: 'command', kind: 'seek', position: 200 }],
  ],

  'names are trimmed and capped': [
    ['host', { type: 'join', name: '   ' }],
    ['guest', { type: 'join', name: 'y'.repeat(80) }],
  ],

  'renaming keeps one entry': [
    ['host', { type: 'join', name: 'Host' }],
    ['guest', { type: 'join', name: 'Guest' }],
    ['guest', { type: 'join', name: 'Guest renamed' }],
  ],

  'members sort case-insensitively': [
    ['host', { type: 'join', name: 'zoe' }],
    ['guest', { type: 'join', name: 'Alice' }],
    ['third', { type: 'join', name: 'bob' }],
  ],

  'malformed messages are ignored': [
    ['host', { type: 'join', name: 'Host' }],
    ['host', { type: 'command', kind: 'play', position: 42 }],
    ['host', { type: 'nonsense' }],
    ['host', { type: 'command', command: { kind: 'pause', position: 0 } }],
    ['host', { kind: 'seek', position: 999 }],
  ],

  'unknown command kinds are ignored': [
    ['host', { type: 'join', name: 'Host' }],
    ['host', { type: 'command', kind: 'play', position: 15 }],
    ['host', { type: 'command', kind: 'self-destruct' }],
  ],
};

/** The fields worth comparing: not clocks, not generated ids. */
const summarise = (state, members, hostPeer) => ({
  video_id: state.video_id,
  playing: state.playing,
  position: state.position,
  rate: state.rate,
  members: members.map((m) => m.name),
  host: hostPeer,
});

/* ------------------------------------------------------- the JS version */

function runPort(steps) {
  const room = new Room('conformance', { emit: () => {} });
  const joined = new Set();
  const peerIds = new Map();
  let next = 0;

  for (const [peer, message] of steps) {
    if (!peerIds.has(peer)) peerIds.set(peer, `peer-${next++}`);
    const peerId = peerIds.get(peer);

    handleClientMessage(room, peerId, message, { joined: joined.has(peer) });
    if (message.type === 'join') joined.add(peer);
  }

  // Report the host by its scenario name rather than its generated id.
  const hostName = [...peerIds].find(([, id]) => id === room.host())?.[0] ?? null;
  return summarise(room.snapshot(), room.memberList(), hostName);
}

/* ----------------------------------------------------- the Rust version */

const open = (url) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)), {
      once: true,
    });
  });

const waitFor = (ws, type, ms = 4000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error(`timed out waiting for "${type}"`));
    }, ms);

    function onMessage(event) {
      const msg = JSON.parse(event.data);
      if (msg.type !== type) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(msg);
    }
    ws.addEventListener('message', onMessage);
  });

/** Let the server finish processing before we read the result back. */
const settle = () => new Promise((r) => setTimeout(r, 120));

async function runRust(steps, room) {
  const sockets = new Map();
  const peerIds = new Map();
  let latestMembers = null;

  // Track the member list as it changes, since there is no endpoint for it.
  const trackMembers = (ws) => {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'members') latestMembers = msg;
      if (msg.type === 'welcome') latestMembers = { members: msg.members, host: msg.host };
    });
  };

  for (const [peer, message] of steps) {
    if (!sockets.has(peer)) {
      const ws = await open(`${wsBase}/ws/${room}`);
      trackMembers(ws);
      sockets.set(peer, ws);
    }
    const ws = sockets.get(peer);

    if (message.type === 'join' && !peerIds.has(peer)) {
      const pending = waitFor(ws, 'welcome');
      ws.send(JSON.stringify(message));
      const welcome = await pending;
      peerIds.set(peer, welcome.peer_id);
    } else {
      ws.send(JSON.stringify(message));
    }
    await settle();
  }

  // Read the final timeline from a fresh peer's welcome, which is the one
  // place the server states it outright.
  const probe = await open(`${wsBase}/ws/${room}`);
  const probePending = waitFor(probe, 'welcome');
  probe.send(JSON.stringify({ type: 'join', name: '\u0000probe' }));
  const welcome = await probePending;

  // Exclude the probe itself from the comparison.
  const members = welcome.members.filter((m) => m.id !== welcome.peer_id);
  const hostName = [...peerIds].find(([, id]) => id === welcome.host)?.[0] ?? null;

  probe.close();
  for (const ws of sockets.values()) ws.close();

  return summarise(welcome.state, members, hostName);
}

/* -------------------------------------------------------------- compare */

try {
  await fetch(`${base}/healthz`);
} catch {
  console.error(`No server at ${base}. Start one with:\n    cargo run -p sync-server --release`);
  process.exit(1);
}

let n = 0;
for (const [name, steps] of Object.entries(scenarios)) {
  const roomId = `conf-${(n += 1)}-${Date.now().toString(36)}`.slice(0, 32);

  const port = runPort(steps);
  let rust;
  try {
    rust = await runRust(steps, roomId);
  } catch (err) {
    report(false, name, err.message);
    continue;
  }

  const same = JSON.stringify(port) === JSON.stringify(rust);
  report(
    same,
    name,
    same ? '' : `rust: ${JSON.stringify(rust)}\n        port: ${JSON.stringify(port)}`,
  );
}

console.log(
  failures === 0
    ? '\nthe port matches the Rust original on every scenario'
    : `\n${failures} scenario(s) disagree`,
);
process.exit(failures === 0 ? 0 : 1);
