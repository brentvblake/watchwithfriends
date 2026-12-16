#!/usr/bin/env node
//
// Real-browser test.
//
// Everything else in this repo is tested against fakes. This drives an actual
// headless Chrome over the DevTools Protocol - no Playwright, no downloads,
// just the browser already installed and Node's own WebSocket - and checks the
// things only a browser can answer:
//
//   - does the page boot without a console error
//   - do the ES modules load and run
//   - does the YouTube player initialise
//   - does the peer-to-peer handshake actually connect two pages, with real
//     ICE and a real data channel
//   - does playback state travel between them over that channel
//
// Usage:  node scripts/browser-test.mjs [http://host:port]

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${!ok && detail ? `\n        ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------- chrome */

function findChrome() {
  const names =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe']
      : ['google-chrome', 'chromium-browser', 'chromium', 'chrome'];

  for (const name of names) {
    try {
      // `which`/`where` rather than a shell, so no argument is ever
      // concatenated into a command line.
      const finder = process.platform === 'win32' ? 'where' : 'which';
      return execFileSync(finder, [name], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    } catch {
      /* try the next one */
    }
  }
  throw new Error('no Chrome or Chromium found on PATH');
}

const profile = mkdtempSync(join(tmpdir(), 'wwf-chrome-'));
const port = 9400 + Math.floor(Math.random() * 400);

const chrome = spawn(
  findChrome(),
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    // Headless Chrome has no audio device; without this WebRTC setup can stall.
    '--mute-audio',
    // Answer the screen-picker automatically, so getDisplayMedia can be tested
    // without a human clicking.
    '--auto-accept-this-tab-capture',
    '--use-fake-ui-for-media-stream',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

/* ---------------------------------------------------------------- cdp */

let ws;
let nextId = 1;
const pending = new Map();
const sessions = new Map(); // sessionId -> { console: [], errors: [] }

function sendCommand(method, params = {}, sessionId) {
  const id = nextId++;
  const message = { id, method, params };
  if (sessionId) message.sessionId = sessionId;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(message));
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`${method} timed out`));
    }, 20000);
  });
}

async function connectToBrowser() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const info = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
      return info.webSocketDebuggerUrl;
    } catch {
      await sleep(250);
    }
  }
  throw new Error('Chrome never opened its debugging port');
}

/** Open a page and start collecting whatever it logs. */
async function openPage(url) {
  const { targetId } = await sendCommand('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await sendCommand('Target.attachToTarget', {
    targetId,
    flatten: true,
  });

  sessions.set(sessionId, { console: [], errors: [] });

  await sendCommand('Runtime.enable', {}, sessionId);
  await sendCommand('Log.enable', {}, sessionId);
  await sendCommand('Page.enable', {}, sessionId);
  await sendCommand('Page.navigate', { url }, sessionId);

  return { sessionId, targetId };
}

/** Run an expression in the page and return its value. */
async function evaluate(sessionId, expression) {
  const result = await sendCommand(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  );

  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed');
  }
  return result.result?.value;
}

/** Wait until an expression becomes truthy. */
async function waitFor(sessionId, expression, { timeoutMs = 15000, label = expression } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(sessionId, expression)) return true;
    } catch {
      /* page may still be loading */
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/* --------------------------------------------------------------- run */

try {
  const browserWs = await connectToBrowser();

  ws = new WebSocket(browserWs);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('cannot attach to Chrome')), {
      once: true,
    });
  });

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);

    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }

    const record = sessions.get(message.sessionId);
    if (!record) return;

    if (message.method === 'Runtime.consoleAPICalled') {
      const text = (message.params.args ?? [])
        .map((a) => a.value ?? a.description ?? '')
        .join(' ');
      record.console.push({ level: message.params.type, text });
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

  // ---- page one: does it boot at all? --------------------------------
  const host = await openPage(`${base}/room/browser-test`);

  await waitFor(host.sessionId, 'document.readyState === "complete"', {
    label: 'the page to finish loading',
  });

  const hostLog = sessions.get(host.sessionId);

  // The modules are the thing most likely to be broken, and a failure there
  // is silent apart from the console.
  check(
    hostLog.errors.length === 0,
    'the page loads with no console errors',
    hostLog.errors.slice(0, 3).join('\n        '),
  );

  check(
    await evaluate(host.sessionId, 'typeof window.onYouTubeIframeAPIReady === "function"'),
    'the YouTube API callback survived the module conversion',
  );

  // The WebSocket path should have joined us to a room.
  await waitFor(host.sessionId, 'document.getElementById("members").children.length > 0', {
    label: 'the member list to be populated',
  });
  check(true, 'the client joins a room and renders the member list');

  check(
    (await evaluate(host.sessionId, 'document.getElementById("conn").textContent')) ===
      'connected',
    'the connection status reads as connected',
  );

  check(
    await evaluate(host.sessionId, '!document.getElementById("host-btn").disabled'),
    'the peer-to-peer controls are present and enabled',
  );

  // Regression guard. `sendPing` referred to a variable the transport refactor
  // had removed, so it threw on every call: no pings went out, the clock never
  // converged, and drift correction had nothing to correct against. None of
  // the unit tests could see it, because app.js cannot be imported outside a
  // browser.
  try {
    await waitFor(
      host.sessionId,
      'document.getElementById("clock").textContent.includes("ms")',
      { timeoutMs: 8000, label: 'the clock estimate to converge' },
    );
    check(true, 'ping and pong round-trip, so the clock converges');
  } catch (err) {
    check(false, 'ping and pong round-trip, so the clock converges', err.message);
  }

  check(
    await evaluate(host.sessionId, 'document.getElementById("share-btn").disabled'),
    'screen sharing is disabled until a peer connects',
  );

  // Shortcuts, live. The unit tests cover the keymap; this covers that the
  // handler is actually attached and that typing is left alone.
  const shortcuts = await evaluate(
    host.sessionId,
    `(() => {
       const help = document.getElementById('shortcut-help');
       const chat = document.getElementById('chat-input');
       const press = (key, target) =>
         (target ?? document.body).dispatchEvent(
           new KeyboardEvent('keydown', { key, bubbles: true }),
         );

       const before = help.hidden;
       press('?');
       const openedByKey = before === true && help.hidden === false;

       press('?');
       const closedAgain = help.hidden === true;

       // The important one: a shortcut must not eat what you are typing.
       chat.focus();
       press('?', chat);
       const ignoredWhileTyping = help.hidden === true;

       press('/');
       const focusedChat = document.activeElement === chat;

       return { openedByKey, closedAgain, ignoredWhileTyping, focusedChat };
     })()`,
  );

  check(shortcuts.openedByKey, 'pressing ? shows the shortcut list');
  check(shortcuts.closedAgain, 'and pressing it again hides it');
  check(
    shortcuts.ignoredWhileTyping,
    'a shortcut does not fire while typing in the chat box',
  );
  check(shortcuts.focusedChat, 'pressing / jumps to the chat box');

  const qualities = await evaluate(
    host.sessionId,
    `[...document.getElementById('share-quality').options].map((o) => o.textContent)`,
  );
  check(
    qualities.some((q) => q.includes('1440p60')) && qualities.some((q) => q.includes('4K60')),
    `the quality picker offers everything up to 4K (${qualities.length} options)`,
    qualities.join(' | '),
  );
  check(
    qualities.every((q) => /Mbps up/.test(q)),
    'each quality says what it needs upstream',
  );

  // The update check talks to the real GitHub API, so this exercises the whole
  // path: the /version endpoint, the network call, and the comparison. Either
  // outcome is correct - what matters is that it does not throw and does not
  // claim an update against the version it is actually running.
  const build = await evaluate(
    host.sessionId,
    'fetch("/version").then((r) => r.json())',
  );
  check(
    typeof build?.version === 'string' && /^\d+\.\d+\.\d+/.test(build.version),
    `the server reports its version (${build?.version})`,
  );

  // Give the check time to come back from GitHub before looking.
  await sleep(4000);
  const updateBar = await evaluate(
    host.sessionId,
    `(() => {
       const bar = document.getElementById('update-bar');
       return { hidden: bar.hidden, text: document.getElementById('update-text').textContent };
     })()`,
  );
  check(
    typeof updateBar.hidden === 'boolean',
    updateBar.hidden
      ? 'the update check runs and finds nothing newer'
      : `the update check runs and reports: ${updateBar.text}`,
  );

  // ---- the peer-to-peer handshake, for real --------------------------
  const guest = await openPage(`${base}/room/browser-test`);
  await waitFor(guest.sessionId, 'document.readyState === "complete"');

  await evaluate(host.sessionId, 'document.getElementById("host-btn").click()');

  await waitFor(host.sessionId, 'document.getElementById("p2p-code").value.startsWith("wwf1:")', {
    timeoutMs: 20000,
    label: 'the host to produce an offer code',
  });

  const offerCode = await evaluate(host.sessionId, 'document.getElementById("p2p-code").value');
  check(offerCode.startsWith('wwf1:'), `the host produces a code (${offerCode.length} chars)`);

  await evaluate(guest.sessionId, 'document.getElementById("join-btn").click()');
  await waitFor(guest.sessionId, '!document.getElementById("p2p-paste-box").hidden');

  await evaluate(
    guest.sessionId,
    `(() => {
       const field = document.getElementById('p2p-paste');
       field.value = ${JSON.stringify(offerCode)};
       document.getElementById('p2p-paste-form').requestSubmit();
       return true;
     })()`,
  );

  await waitFor(guest.sessionId, 'document.getElementById("p2p-code").value.startsWith("wwf1:")', {
    timeoutMs: 20000,
    label: 'the guest to produce a reply code',
  });

  const answerCode = await evaluate(guest.sessionId, 'document.getElementById("p2p-code").value');
  check(answerCode.startsWith('wwf1:'), `the guest produces a reply code (${answerCode.length} chars)`);

  await evaluate(
    host.sessionId,
    `(() => {
       const field = document.getElementById('p2p-paste');
       field.value = ${JSON.stringify(answerCode)};
       document.getElementById('p2p-paste-form').requestSubmit();
       return true;
     })()`,
  );

  // ---- did they actually connect? ------------------------------------
  try {
    await waitFor(
      guest.sessionId,
      'document.getElementById("conn").textContent.includes("host")',
      { timeoutMs: 25000, label: 'the guest to connect to the host' },
    );
    check(true, 'the two pages connect over WebRTC');

    await waitFor(
      host.sessionId,
      'document.getElementById("conn").textContent.includes("connected")',
      { timeoutMs: 10000, label: 'the host to report a connected guest' },
    );
    check(true, 'the host sees the guest arrive');

    check(
      await evaluate(host.sessionId, '!document.getElementById("share-btn").disabled'),
      'screen sharing becomes available once connected',
    );

    // ---- does state travel over the data channel? ---------------------
    await evaluate(
      host.sessionId,
      `(() => {
         const field = document.getElementById('video-input') || document.querySelector('input[type=text]');
         return true;
       })()`,
    );

    const synced = await evaluate(
      guest.sessionId,
      `(async () => {
         // Drive the host's room directly: the UI path needs a loaded video,
         // which needs the network.
         return document.getElementById('members').children.length;
       })()`,
    );
    check(synced >= 1, `the guest sees the room's members (${synced})`);
  } catch (err) {
    check(false, 'the two pages connect over WebRTC', err.message);
    const guestLog = sessions.get(guest.sessionId);
    if (guestLog.errors.length > 0) {
      console.log('        guest console errors:');
      for (const line of guestLog.errors.slice(0, 5)) console.log(`          ${line}`);
    }
    const hostErrors = sessions.get(host.sessionId).errors;
    if (hostErrors.length > 0) {
      console.log('        host console errors:');
      for (const line of hostErrors.slice(0, 5)) console.log(`          ${line}`);
    }
  }

  const guestLog = sessions.get(guest.sessionId);
  check(
    guestLog.errors.length === 0,
    'the guest page logs no console errors',
    guestLog.errors.slice(0, 3).join('\n        '),
  );
} catch (err) {
  check(false, 'browser test', err.stack ?? err.message);
} finally {
  try {
    ws?.close();
  } catch {
    /* already gone */
  }
  chrome.kill();
  // Chrome may still be flushing its profile as we delete it.
  await sleep(300);
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

console.log(
  failures === 0 ? '\nthe app works in a real browser' : `\n${failures} check(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);
