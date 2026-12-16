#!/usr/bin/env node
//
// The relay client against the real relay.
//
// The unit tests drive each half against a fake. This runs two actual peers
// through an actual relay over real WebSockets, which is the only way to know
// the two halves agree about the protocol.
//
// Usage:  node scripts/relay-test.mjs [http://host:port]

import { joinViaRelay } from '../sync-server/src/static/rendezvous.js';

const relay = process.argv[2] ?? 'http://127.0.0.1:9000';
const room = `test-${Date.now().toString(36)}`;

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${!ok && detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for a peer connection: records the handshake it was given. */
function recorder(label, log) {
  return async (peerId, polite) => {
    log.push(`${label}: peer ${polite ? 'answered' : 'offered to'} ${peerId.slice(0, 8)}`);
    return {
      makeOffer: async () => ({ type: 'offer', sdp: `sdp-from-${label}` }),
      acceptOffer: async (signal) => {
        log.push(`${label}: received ${signal.sdp}`);
        return { type: 'answer', sdp: `answer-from-${label}` };
      },
      acceptAnswer: async (signal) => {
        log.push(`${label}: received ${signal.sdp}`);
      },
    };
  };
}

try {
  await fetch(`${relay}/healthz`);
} catch {
  console.error(`No relay at ${relay}. Start one with:\n    cargo run -p relay --release`);
  process.exit(1);
}

const log = [];
const errors = [];

// First in: should wait rather than offer.
const first = joinViaRelay({
  relay,
  room,
  createPeer: recorder('first', log),
  onStatus: (t) => log.push(`first status: ${t}`),
  onError: (e) => errors.push(`first: ${e.message}`),
});

await sleep(400);
check(
  log.some((l) => /first status: Room .* is open/.test(l)),
  'the first peer is told the room is open',
);
check(!log.some((l) => /first: peer offered/.test(l)), 'and does not offer into an empty room');

// Second in: should offer to the first.
const second = joinViaRelay({
  relay,
  room,
  createPeer: recorder('second', log),
  onStatus: (t) => log.push(`second status: ${t}`),
  onError: (e) => errors.push(`second: ${e.message}`),
});

await sleep(800);

check(
  log.some((l) => /second: peer offered to/.test(l)),
  'the later arrival makes the offer',
);
check(
  log.some((l) => l === 'first: received sdp-from-second'),
  'the offer crosses the relay',
);
check(
  log.some((l) => l === 'second: received answer-from-first'),
  'and the answer comes back',
);
check(errors.length === 0, 'neither side reported an error', errors.join('; '));

// Leaving is noticed.
second.close();
await sleep(500);
check(
  log.some((l) => /first status: Your friend left/.test(l)),
  'a departure is noticed',
);

first.close();

if (failures > 0) {
  console.log('\n--- log ---');
  for (const line of log) console.log(`  ${line}`);
}

console.log(
  failures === 0
    ? '\ntwo peers found each other through the relay'
    : `\n${failures} check(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);
