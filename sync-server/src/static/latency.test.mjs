//
// Tests for the low-latency tuning.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TARGET_BUFFER_SECONDS,
  describeLatency,
  keepLatencyLow,
  readLatency,
  tuneReceiver,
} from './latency.js';

function fakeReceiver({ standard = true, legacy = true, kind = 'video' } = {}) {
  const r = { track: { kind } };
  if (standard) r.jitterBufferTarget = null;
  if (legacy) r.playoutDelayHint = null;
  return r;
}

function fakePc(receivers = []) {
  const listeners = new Map();
  return {
    getReceivers: () => receivers,
    addEventListener: (t, fn) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    removeEventListener: (t, fn) => listeners.set(t, (listeners.get(t) ?? []).filter((f) => f !== fn)),
    addReceiver(r) {
      receivers.push(r);
      (listeners.get('track') ?? []).forEach((fn) => fn({}));
    },
  };
}

test('the standard control is set in milliseconds', () => {
  // The two properties use different units. Confusing them would ask for an
  // eighty-second buffer instead of eighty milliseconds.
  const r = fakeReceiver({ legacy: false });
  tuneReceiver(r, 0.08);

  assert.equal(r.jitterBufferTarget, 80);
});

test('the older control is set in seconds', () => {
  const r = fakeReceiver({ standard: false });
  tuneReceiver(r, 0.08);

  assert.equal(r.playoutDelayHint, 0.08);
});

test('both are set where both exist', () => {
  const r = fakeReceiver();
  const applied = tuneReceiver(r, 0.08);

  assert.deepEqual(applied, ['jitterBufferTarget', 'playoutDelayHint']);
});

test('a receiver with neither control is left alone', () => {
  assert.deepEqual(tuneReceiver({ track: { kind: 'video' } }), []);
  assert.deepEqual(tuneReceiver(null), []);
});

test('a control that refuses does not stop the other', () => {
  const r = { track: { kind: 'video' }, playoutDelayHint: null };
  Object.defineProperty(r, 'jitterBufferTarget', {
    get: () => null,
    set: () => {
      throw new Error('not allowed here');
    },
  });

  assert.deepEqual(tuneReceiver(r, 0.08), ['playoutDelayHint']);
});

test('the target is small but not zero', () => {
  // Zero asks for no cushion at all, which stutters on any jitter.
  assert.ok(TARGET_BUFFER_SECONDS > 0);
  assert.ok(TARGET_BUFFER_SECONDS < 0.3, 'and far below the default');
});

test('a track arriving later is tuned too', () => {
  // A screen share arrives after the connection is up, so tuning only what
  // exists at the time would miss the track that actually matters.
  const pc = fakePc([]);
  keepLatencyLow(pc);

  const late = fakeReceiver();
  pc.addReceiver(late);

  assert.equal(late.jitterBufferTarget, Math.round(TARGET_BUFFER_SECONDS * 1000));
});

test('tuning can be stopped', () => {
  const pc = fakePc([]);
  const stop = keepLatencyLow(pc);
  stop();

  const late = fakeReceiver();
  pc.addReceiver(late);

  assert.equal(late.jitterBufferTarget, null);
});

/* ------------------------------------------------------------- reporting */

test('the delay is read from the connection statistics', async () => {
  const pc = {
    async getStats() {
      return {
        forEach(fn) {
          fn({
            type: 'inbound-rtp',
            kind: 'video',
            jitterBufferDelay: 12,
            jitterBufferEmittedCount: 100,
            framesPerSecond: 58,
          });
          fn({ type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.024 });
        },
      };
    },
  };

  const stats = await readLatency(pc);

  // 12 seconds of waiting across 100 frames is 120ms each.
  assert.equal(Math.round(stats.bufferMs), 120);
  assert.equal(Math.round(stats.roundTripMs), 24);
  assert.equal(stats.framesPerSecond, 58);
});

test('missing statistics are absent rather than zero', async () => {
  assert.equal(await readLatency({}), null);
  assert.equal(await readLatency({ async getStats() { return { forEach() {} }; } }), null);
});

test('the delay is described in terms a person can act on', () => {
  const text = describeLatency({ roundTripMs: 24.4, bufferMs: 120.2, framesPerSecond: 58 });

  assert.match(text, /24ms round trip/);
  assert.match(text, /120ms buffered/);
  assert.match(text, /58fps/);
});

test('nothing is described when there is nothing to say', () => {
  assert.equal(describeLatency(null), null);
  assert.equal(describeLatency({ roundTripMs: null, bufferMs: null, framesPerSecond: null }), null);
});
