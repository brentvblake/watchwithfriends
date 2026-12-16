#!/usr/bin/env node
//
// Two real browsers, two app instances, one relay.
//
// This is the test that was missing. `relay-test.mjs` drives the relay with
// fake peers, so it proves the signalling and nothing about WebRTC;
// `browser-test.mjs` drives two pages of ONE server through the paste-a-code
// path. Neither covers what people actually do: two separate copies of the
// app, each on its own machine, meeting in a room through the relay.
//
// Everything here runs locally except the relay, which is the real one.
//
// Usage:  node scripts/two-browser-test.mjs <relay-url>

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const relay = process.argv[2] ?? 'https://watch-party-relay.brentvblake.workers.dev';
const room = `t${Date.now().toString(36)}`;

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${!ok && detail ? `\n        ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ----------------------------------------------- two app instances ----- */

const binary = 'target/release/sync-server';
const servers = [];

function startServer(label) {
  const proc = spawn(binary, ['--no-open', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  proc.stdout.on('data', (d) => lines.push(String(d)));
  proc.stderr.on('data', (d) => lines.push(String(d)));
  servers.push(proc);
  return { proc, lines, label };
}

async function portOf(server) {
  for (let i = 0; i < 40; i += 1) {
    const text = server.lines.join('');
    const m = text.match(/listening on http:\/\/0\.0\.0\.0:(\d+)/);
    if (m) return Number(m[1]);
    await sleep(150);
  }
  throw new Error(`${server.label} never reported a port:\n${server.lines.join('')}`);
}

/* ----------------------------------------------------------- chrome ---- */

function findChrome() {
  for (const name of ['google-chrome', 'chromium-browser', 'chromium']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch {
      /* next */
    }
  }
  throw new Error('no Chrome found');
}

const profile = mkdtempSync(join(tmpdir(), 'wwf-two-'));
const port = 9500 + Math.floor(Math.random() * 300);

const chrome = spawn(
  findChrome(),
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--disable-gpu',
    '--mute-audio',
    // Let getDisplayMedia answer itself, so a share can be tested unattended.
    '--auto-accept-this-tab-capture',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let ws;
let nextId = 1;
const waiting = new Map();
const sessions = new Map();

function cdp(method, params = {}, sessionId) {
  const id = nextId++;
  const message = { id, method, params };
  if (sessionId) message.sessionId = sessionId;

  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify(message));
    setTimeout(() => {
      if (waiting.delete(id)) reject(new Error(`${method} timed out`));
    }, 30000);
  });
}

async function openPage(url, label) {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });

  sessions.set(sessionId, { label, errors: [], logs: [] });
  await cdp('Runtime.enable', {}, sessionId);
  await cdp('Log.enable', {}, sessionId);
  await cdp('Page.enable', {}, sessionId);
  await cdp('Page.navigate', { url }, sessionId);
  return sessionId;
}

async function evaluate(sessionId, expression) {
  const result = await cdp(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed');
  }
  return result.result?.value;
}

async function waitFor(sessionId, expression, { timeoutMs = 25000, label = expression } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(sessionId, expression)) return true;
    } catch {
      /* still loading */
    }
    await sleep(250);
  }
  throw new Error(`timed out: ${label}`);
}

/* -------------------------------------------------------------- run ---- */

try {
  const a = startServer('first app');
  const b = startServer('second app');

  const portA = await portOf(a);
  const portB = await portOf(b);

  for (let i = 0; i < 80; i += 1) {
    try {
      const info = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
      ws = new WebSocket(info.webSocketDebuggerUrl);
      break;
    } catch {
      await sleep(250);
    }
  }
  if (!ws) throw new Error('Chrome never opened its debugging port');

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('cannot attach to Chrome')), { once: true });
  });

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);

    if (message.id && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }

    const record = sessions.get(message.sessionId);
    if (!record) return;

    if (message.method === 'Runtime.consoleAPICalled') {
      const text = (message.params.args ?? []).map((x) => x.value ?? x.description ?? '').join(' ');
      record.logs.push(text);
      if (message.params.type === 'error') record.errors.push(text);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      record.errors.push(
        message.params.exceptionDetails.exception?.description ??
          message.params.exceptionDetails.text,
      );
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      record.errors.push(message.params.entry.text);
    }
  });

  const pageA = await openPage(`http://127.0.0.1:${portA}/`, 'first');
  const pageB = await openPage(`http://127.0.0.1:${portB}/`, 'second');

  await waitFor(pageA, 'document.readyState === "complete"');
  await waitFor(pageB, 'document.readyState === "complete"');
  check(true, 'two separate app instances are running');

  // Point both at the relay and open the same room.
  const openRoom = async (session) =>
    evaluate(
      session,
      `(() => {
         document.getElementById('relay-advanced').hidden = false;
         document.getElementById('relay-url').value = ${JSON.stringify(relay)};
         document.getElementById('relay-room').value = ${JSON.stringify(room)};
         document.getElementById('relay-go').click();
         return true;
       })()`,
    );

  await openRoom(pageA);
  await sleep(2500);
  await openRoom(pageB);

  const statusOf = (s) =>
    evaluate(s, 'document.getElementById("relay-status").textContent');

  // --- did they connect? ------------------------------------------------
  let connected = false;
  try {
    await waitFor(
      pageB,
      'document.getElementById("relay-status").textContent.includes("Connected")',
      { timeoutMs: 30000, label: 'the second app to report Connected' },
    );
    connected = true;
  } catch { /* reported below */ }

  check(connected, 'the two apps connect to each other through the relay',
    connected ? '' : `first: ${await statusOf(pageA)}\n        second: ${await statusOf(pageB)}`);

  if (connected) {
    await waitFor(
      pageA,
      'document.getElementById("relay-status").textContent.includes("Connected")',
      { timeoutMs: 15000, label: 'the first app to see the connection' },
    );
    check(true, 'the first app sees the connection too');

    // --- do they share a room? -------------------------------------------
    const members = await evaluate(
      pageB,
      'document.getElementById("members").children.length',
    );
    check(members >= 2, `both people appear in the member list (${members})`);

    // --- does a video load for the other person? -------------------------
    //
    // Checked in both directions, because everyone in a room has the same
    // rights: whoever opened it is not in charge of what gets played.

    const loadVideo = (session, id) =>
      evaluate(
        session,
        `(() => {
           const f = document.getElementById('url-input');
           f.value = ${JSON.stringify('')} + ${JSON.stringify(id)};
           document.getElementById('load-form').requestSubmit();
           return true;
         })()`,
      );

    // The title stops saying "Nothing loaded yet" once a video is cued.
    const loaded = (session) =>
      waitFor(
        session,
        `!document.getElementById('np-title').textContent.includes('Nothing loaded')`,
        { timeoutMs: 15000, label: 'a video to appear' },
      );

    try {
      await loadVideo(pageA, 'dQw4w9WgXcQ');
      await loaded(pageA);
      await loaded(pageB);
      check(true, 'a video the first person loads appears for the second');
    } catch (err) {
      check(false, 'a video the first person loads appears for the second', err.message);
    }

    try {
      await loadVideo(pageB, '9bZkp7q19f0');
      await waitFor(
        pageA,
        `document.getElementById('np-title').textContent.length > 0`,
        { timeoutMs: 15000, label: 'the first person to follow the second' },
      );
      check(true, 'a video the SECOND person loads appears for the first');
    } catch (err) {
      check(false, 'a video the SECOND person loads appears for the first', err.message);
    }

    // --- chat, both ways --------------------------------------------------
    const say = (session, text) =>
      evaluate(
        session,
        `(() => {
           document.getElementById('chat-input').value = ${JSON.stringify('')} + ${JSON.stringify(text)};
           document.getElementById('chat-form').requestSubmit();
           return true;
         })()`,
      );

    for (const [from, to, text, label] of [
      [pageA, pageB, 'hello from one', 'chat reaches the second person'],
      [pageB, pageA, 'hello from two', 'chat reaches the first person'],
    ]) {
      try {
        await say(from, text);
        await waitFor(
          to,
          `document.getElementById('chat-log').textContent.includes(${JSON.stringify(text)})`,
          { timeoutMs: 8000, label },
        );
        check(true, label);
      } catch (err) {
        check(false, label, err.message);
      }
    }

    // --- screen share, both ways -----------------------------------------
    //
    // Chrome is started with --auto-accept-this-tab-capture, so the picker
    // answers itself and a share can run unattended.

    const share = (session) =>
      evaluate(session, `document.getElementById('share-btn').click()`);

    const sawShare = (session) =>
      waitFor(session, `document.getElementById('shared-wrap').hidden === false`, {
        timeoutMs: 20000,
        label: 'a shared screen to arrive',
      });

    const shareEnabled = async (session) =>
      evaluate(session, `!document.getElementById('share-btn').disabled`);

    check(await shareEnabled(pageA), 'the first person may share');
    check(await shareEnabled(pageB), 'the SECOND person may share too');

    // The receiver's panel appearing is not enough: the track can arrive and
    // then die, which looks exactly like this and is what a real session hit.
    const shareStatus = (session) =>
      evaluate(session, `document.getElementById('share-status').textContent`);

    await share(pageA);
    await sleep(6000);

    const sharerSays = await shareStatus(pageA);
    check(
      /Sharing at/.test(sharerSays),
      'the sharer reports that it is sharing',
      `it says: ${JSON.stringify(sharerSays)}`,
    );

    try {
      await sawShare(pageB);
      check(true, 'the shared screen reaches the second person');
    } catch (err) {
      check(false, 'the shared screen reaches the second person', err.message);
    }

    // And that it is actually showing something, rather than a dead element.
    const frames = await evaluate(
      pageB,
      `(() => {
         const v = document.getElementById('shared-video');
         return { w: v.videoWidth, h: v.videoHeight, paused: v.paused, ready: v.readyState };
       })()`,
    );
    check(
      frames.w > 0 && frames.h > 0,
      `the shared video actually has picture (${frames.w}x${frames.h})`,
      JSON.stringify(frames),
    );
  }

  for (const [, record] of sessions) {
    check(
      record.errors.length === 0,
      `the ${record.label} app logs no console errors`,
      record.errors.slice(0, 4).join('\n        '),
    );
  }
} catch (err) {
  check(false, 'two-browser test', err.stack ?? err.message);
} finally {
  try { ws?.close(); } catch { /* gone */ }
  chrome.kill();
  for (const s of servers) s.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

console.log(failures === 0 ? '\ntwo real apps met through the relay' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
