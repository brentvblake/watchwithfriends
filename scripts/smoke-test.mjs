#!/usr/bin/env node
//
// Browser-path smoke test.
//
// The Rust tests drive the server with hand-written JSON. This one checks the
// thing they cannot: that the JSON `static/app.js` actually builds is the JSON
// the server accepts. The two sides drifted apart once already - every
// playback command was being silently dropped - so this guards the seam.
//
// Usage:  node scripts/smoke-test.mjs [http://host:port]

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const appJsPath = join(here, '..', 'sync-server', 'src', 'static', 'app.js');
const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const wsBase = base.replace(/^http/, 'ws');
const room = `smoke-${Date.now().toString(36)}`;

let failures = 0;
const check = (ok, label, detail = '') => {
  // The detail explains a failure, so it is noise on a pass.
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${!ok && detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};

// --- 1. Static check: commands must be spread, not nested ----------------
const appJs = readFileSync(appJsPath, 'utf8');
const sendCommandBody = appJs.match(/function sendCommand\(cmd\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';

check(
  /\.\.\.cmd/.test(sendCommandBody),
  'app.js spreads the command onto the message',
  sendCommandBody.includes('command: cmd')
    ? 'found the old nested `command: cmd` shape, which the server rejects'
    : '',
);

// --- 2. The ES module graph ---------------------------------------------
// The client is a graph of ES modules fetched by URL. A missing route or a
// renamed export leaves a blank page and a console error that no Rust test can
// see, so the whole graph is walked here.
const importsOf = (source) =>
  [...source.matchAll(/import\s*(?:\{([^}]*)\}\s*from\s*)?'([^']+)'/g)].map(
    ([, names, specifier]) => ({
      specifier,
      names: (names ?? '')
        .split(',')
        .map((n) => n.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean),
    }),
  );

/** Resolve a specifier the way a browser would, relative to the importer. */
const resolve = (specifier, fromPath) =>
  specifier.startsWith('/')
    ? specifier
    : new URL(specifier, `http://x${fromPath}`).pathname;

const visited = new Set();
const queue = [{ path: '/app.js', source: appJs }];
let graphOk = true;

while (queue.length > 0) {
  const { path, source } = queue.shift();
  if (visited.has(path)) continue;
  visited.add(path);

  for (const { specifier, names } of importsOf(source)) {
    const target = resolve(specifier, path);

    const response = await fetch(`${base}${target}`);
    if (!response.ok) {
      check(false, `${path} imports ${specifier}`, `HTTP ${response.status} for ${target}`);
      graphOk = false;
      continue;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('javascript')) {
      check(false, `${target} is served as JavaScript`, `got "${contentType}"`);
      graphOk = false;
      continue;
    }

    const body = await response.text();

    // Check every imported name is actually exported.
    const missing = names.filter(
      (name) =>
        !new RegExp(`export\\s+(?:const|function|class|async function)\\s+${name}\\b`).test(body) &&
        !new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`).test(body),
    );
    if (missing.length > 0) {
      check(false, `${target} exports what ${path} imports`, `missing: ${missing.join(', ')}`);
      graphOk = false;
      continue;
    }

    queue.push({ path: target, source: body });
  }
}

check(graphOk, `the module graph resolves (${visited.size} modules)`);

// An app window's icon comes from the manifest. Without it Chrome draws a
// letter on a coloured circle, which is what it did.
const manifestResponse = await fetch(`${base}/manifest.webmanifest`);
check(manifestResponse.ok, 'the web app manifest is served');

if (manifestResponse.ok) {
  const manifest = await manifestResponse.json();
  check(
    Array.isArray(manifest.icons) && manifest.icons.length > 0,
    `the manifest declares icons (${manifest.icons?.length ?? 0})`,
  );

  for (const icon of manifest.icons ?? []) {
    const res = await fetch(`${base}${icon.src}`);
    check(
      res.ok && (res.headers.get('content-type') ?? '').includes('image'),
      `the manifest's ${icon.sizes} ${icon.purpose} icon is served`,
      `HTTP ${res.status}`,
    );
  }
}

const indexHtml = await fetch(base).then((r) => r.text());
check(
  /<link[^>]+rel="manifest"/.test(indexHtml),
  'the page links to the manifest',
);

check(
  /<script[^>]+type="module"[^>]+src="\/app.js"/.test(indexHtml),
  'index.html loads app.js as a module',
  'an ES module loaded without type="module" throws on its first import',
);

// Every element the peer-to-peer UI reaches for must exist, or the handshake
// silently does nothing.
const requiredIds = [
  'host-btn',
  'join-btn',
  'p2p-panel',
  'p2p-status',
  'p2p-code',
  'p2p-code-box',
  'p2p-code-label',
  'p2p-copy',
  'p2p-paste',
  'p2p-paste-box',
  'p2p-paste-label',
  'p2p-paste-form',
  'share-btn',
  'share-quality',
  'share-status',
  'share-stats',
  'audio-source',
  'audio-hint',
  'share-hint',
  'shared-wrap',
  'shared-video',
  'update-bar',
  'update-text',
  'update-link',
  'update-now',
  'update-note',
  'check-updates',
  'check-updates-status',
  'pairing-row',
  'pairing-go',
  'pairing-forget',
  'relay-room',
  'relay-url',
  'relay-go',
  'relay-status',
  'shortcut-help',
  'log-panel',
  'log-body',
  'show-log',
  'copy-log',
  'relay-advanced',
  'relay-builtin',
];
const missingIds = requiredIds.filter((id) => !indexHtml.includes(`id="${id}"`));
check(missingIds.length === 0, 'the page has every element the UI needs', missingIds.join(', '));

// Existing is not the same as findable. A misplaced </details> once swallowed
// the whole screen-sharing panel and the update button into a collapsed
// section labelled as a connection fallback, and every check above still
// passed. These controls must not be nested inside a <details>.
const mustBeVisible = [
  'share-btn',
  'share-quality',
  'check-updates',
  'relay-room',
  'relay-go',
];

const nestingDepth = (html, id) => {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return -1;

  const before = html.slice(0, at);
  const opened = (before.match(/<details\b/g) ?? []).length;
  const closed = (before.match(/<\/details>/g) ?? []).length;
  return opened - closed;
};

const buried = mustBeVisible.filter((id) => nestingDepth(indexHtml, id) > 0);
check(
  buried.length === 0,
  'the main controls are not hidden inside a collapsed section',
  buried.length ? `buried: ${buried.join(', ')}` : '',
);

// --- 3. Live check: drive a real session ---------------------------------
const open = (url) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)), {
      once: true,
    });
  });

/** Wait for a message of a given type, ignoring the rest. */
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

// Mirrors app.js: send({ type: 'command', ...cmd })
const sendCommand = (ws, cmd) => ws.send(JSON.stringify({ type: 'command', ...cmd }));

try {
  const health = await fetch(`${base}/healthz`).then((r) => r.text());
  check(health.trim() === 'ok', 'server answers /healthz');

  const host = await open(`${wsBase}/ws/${room}`);
  const guest = await open(`${wsBase}/ws/${room}`);

  host.send(JSON.stringify({ type: 'join', name: 'Host' }));
  const welcome = await waitFor(host, 'welcome');
  check(typeof welcome.peer_id === 'string' && welcome.peer_id.length > 0,
    'join is answered with a welcome carrying a peer id');

  check(welcome.host === welcome.peer_id, 'creating a room makes you the host');

  guest.send(JSON.stringify({ type: 'join', name: 'Guest' }));
  const guestWelcome = await waitFor(guest, 'welcome');
  check(guestWelcome.host === welcome.peer_id, 'the guest is told who hosts');
  check(
    guestWelcome.host !== guestWelcome.peer_id,
    'joining an existing room does not make you host',
  );

  // Each command app.js can send, checked against what the guest receives.
  sendCommand(host, { kind: 'load', video_id: 'dQw4w9WgXcQ' });
  let sync = await waitFor(guest, 'sync');
  check(sync.state.video_id === 'dQw4w9WgXcQ', 'load reaches the other peer');

  sendCommand(host, { kind: 'play', position: 30 });
  sync = await waitFor(guest, 'sync');
  check(sync.state.playing === true && sync.state.position === 30, 'play reaches the other peer');
  check(sync.origin === welcome.peer_id, 'sync names the peer that caused it');

  sendCommand(host, { kind: 'seek', position: 90 });
  sync = await waitFor(guest, 'sync');
  check(sync.state.position === 90 && sync.state.playing === true,
    'seek moves the playhead without pausing');

  sendCommand(host, { kind: 'rate', rate: 1.5 });
  sync = await waitFor(guest, 'sync');
  check(sync.state.rate === 1.5, 'rate change reaches the other peer');

  sendCommand(host, { kind: 'pause', position: 95 });
  sync = await waitFor(guest, 'sync');
  check(sync.state.playing === false, 'pause reaches the other peer');

  // Clock sync: the drift correction is built on this round trip.
  const sent = Date.now();
  host.send(JSON.stringify({ type: 'ping', client_time: sent }));
  const pong = await waitFor(host, 'pong');
  check(pong.client_time === sent, 'ping is echoed back for round-trip measurement');
  check(typeof pong.server_time === 'number' && pong.server_time > 0,
    'pong carries the server clock');

  host.send(JSON.stringify({ type: 'chat', text: 'ready?' }));
  const chat = await waitFor(guest, 'chat');
  check(chat.text === 'ready?', 'chat reaches the other peer');

  // The room should outlive its host, passing the role on.
  host.close();
  const handover = await waitFor(guest, 'members');
  check(handover.host === guestWelcome.peer_id, 'the room survives its host leaving');

  guest.close();
} catch (err) {
  check(false, 'live session', err.message);
}

console.log(failures === 0 ? '\nall smoke checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
