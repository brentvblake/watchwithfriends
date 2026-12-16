//
// Tests for the sync maths.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"
//
// Uses Node's built-in test runner, so there is nothing to install and these
// run the same on Linux and Windows.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DRIFT_S,
  MAX_PLAUSIBLE_RTT_MS,
  SMOOTHING,
  expectedPosition,
  measureClock,
  needsCorrection,
  serverNow,
  smoothOffset,
} from './sync-math.js';

/** A room state, with sensible defaults, for brevity below. */
const roomState = (over = {}) => ({
  video_id: 'abc123',
  playing: false,
  position: 0,
  rate: 1,
  updated_at: 0,
  ...over,
});

// --- serverNow -----------------------------------------------------------

test('serverNow applies the estimated offset', () => {
  assert.equal(serverNow(1000, 250), 1250);
  assert.equal(serverNow(1000, -250), 750);
});

test('serverNow falls back to the local clock before the first pong', () => {
  assert.equal(serverNow(1000, null), 1000);
  assert.equal(serverNow(1000, undefined), 1000);
});

// --- measureClock --------------------------------------------------------

test('measureClock splits the round trip in half', () => {
  // Sent at 1000, replied at 1100, so the trip took 100ms. The host said its
  // clock read 5050 when it replied, which was ~50ms before we got it, so by
  // now the host reads ~5100 while we read 1100: an offset of 4000.
  const sample = measureClock(1000, 5050, 1100);

  assert.equal(sample.rtt, 100);
  assert.equal(sample.offset, 4000);
});

test('measureClock reports a zero offset for clocks already in step', () => {
  const sample = measureClock(1000, 1050, 1100);

  assert.equal(sample.rtt, 100);
  assert.equal(sample.offset, 0);
});

test('measureClock handles an instant reply', () => {
  const sample = measureClock(1000, 3000, 1000);

  assert.equal(sample.rtt, 0);
  assert.equal(sample.offset, 2000);
});

test('measureClock rejects a negative round trip', () => {
  // The local clock jumped backwards mid-flight, so this says nothing useful.
  assert.equal(measureClock(1000, 5000, 900), null);
});

test('measureClock rejects an implausibly slow reply', () => {
  // A reply that sat in a queue for a minute tells us nothing about the offset,
  // and folding it in would wreck a good estimate.
  assert.equal(measureClock(0, 5000, MAX_PLAUSIBLE_RTT_MS + 1), null);
});

test('measureClock accepts a reply right on the limit', () => {
  const sample = measureClock(0, 5000, MAX_PLAUSIBLE_RTT_MS);

  assert.notEqual(sample, null);
  assert.equal(sample.rtt, MAX_PLAUSIBLE_RTT_MS);
});

test('measureClock rejects nonsense input rather than propagating NaN', () => {
  // `!(rtt >= 0)` is deliberately written to catch NaN, which `rtt < 0` would
  // let through and which would then poison every later estimate.
  assert.equal(measureClock(NaN, 5000, 1000), null);
  assert.equal(measureClock(1000, 5000, NaN), null);
});

// --- smoothOffset --------------------------------------------------------

test('the first sample is adopted outright', () => {
  assert.equal(smoothOffset(null, 4000), 4000);
  assert.equal(smoothOffset(undefined, 4000), 4000);
});

test('later samples are smoothed, not adopted', () => {
  // 4000 * 0.8 + 5000 * 0.2
  assert.equal(smoothOffset(4000, 5000), 4200);
});

test('smoothing weights match the declared constant', () => {
  const current = 100;
  const sample = 200;

  assert.equal(
    smoothOffset(current, sample),
    current * (1 - SMOOTHING) + sample * SMOOTHING,
  );
});

test('a single bad sample cannot yank the timeline', () => {
  // One outlier moves the estimate by a fifth of the gap, not the whole way.
  const settled = 4000;
  const afterOutlier = smoothOffset(settled, 40000);

  assert.equal(afterOutlier, 11200);
  assert.ok(
    Math.abs(afterOutlier - settled) < Math.abs(40000 - settled),
    'the outlier should be damped',
  );
});

test('repeated samples converge on the true offset', () => {
  let offset = null;
  for (let i = 0; i < 60; i += 1) {
    offset = smoothOffset(offset, 4000);
  }

  assert.ok(Math.abs(offset - 4000) < 0.001, `converged to ${offset}`);
});

test('a genuinely zero offset still smooths', () => {
  // The old sentinel was 0, so a true offset near zero - both people on one
  // machine - looked like "no estimate yet" on every sample and was adopted
  // unsmoothed. Regression guard.
  const afterFirst = smoothOffset(null, 0);
  assert.equal(afterFirst, 0);

  assert.equal(
    smoothOffset(afterFirst, 100),
    20,
    'a zero estimate is a real estimate and must be smoothed against',
  );
});

// --- expectedPosition ----------------------------------------------------

test('nothing loaded means position zero', () => {
  assert.equal(expectedPosition(roomState({ video_id: null }), 10_000), 0);
});

test('a paused room sits still however much time passes', () => {
  const state = roomState({ playing: false, position: 42, updated_at: 1000 });

  assert.equal(expectedPosition(state, 1000), 42);
  assert.equal(expectedPosition(state, 999_999), 42);
});

test('a playing room advances with the clock', () => {
  const state = roomState({ playing: true, position: 10, updated_at: 1000 });

  // Five seconds of host clock since the stamp.
  assert.equal(expectedPosition(state, 6000), 15);
});

test('playback rate scales the projection', () => {
  const state = roomState({ playing: true, position: 10, updated_at: 1000, rate: 2 });

  assert.equal(expectedPosition(state, 6000), 20, '5s at 2x is 10s of video');

  const slow = roomState({ playing: true, position: 10, updated_at: 1000, rate: 0.5 });
  assert.equal(expectedPosition(slow, 6000), 12.5);
});

test('the projection never goes negative', () => {
  // A guest whose clock estimate is behind the stamp would otherwise compute a
  // position before the start of the video and seek somewhere invalid.
  const state = roomState({ playing: true, position: 1, updated_at: 10_000 });

  assert.equal(expectedPosition(state, 0), 0);
});

test('a freshly stamped state projects to its own position', () => {
  const state = roomState({ playing: true, position: 300, updated_at: 50_000 });

  assert.equal(expectedPosition(state, 50_000), 300);
});

test('a late joiner lands where the room already is', () => {
  // The room started at 0 and has been playing for ten minutes.
  const state = roomState({ playing: true, position: 0, updated_at: 1_000_000 });
  const tenMinutesLater = 1_000_000 + 10 * 60 * 1000;

  assert.equal(expectedPosition(state, tenMinutesLater), 600);
});

// --- needsCorrection -----------------------------------------------------

test('small drift is left alone', () => {
  // Seeking is visible, so it is not worth doing for a fraction of a second.
  assert.equal(needsCorrection(100, 100), false);
  assert.equal(needsCorrection(100, 100.5), false);
  assert.equal(needsCorrection(100, 99.5), false);
});

test('drift past the threshold is corrected', () => {
  assert.equal(needsCorrection(100, 102), true);
  assert.equal(needsCorrection(100, 98), true);
});

test('correction triggers strictly above the threshold', () => {
  assert.equal(needsCorrection(0, DRIFT_S), false, 'exactly at the limit is fine');
  assert.equal(needsCorrection(0, DRIFT_S + 0.001), true);
});

test('drift is symmetric: ahead and behind are treated alike', () => {
  const gap = DRIFT_S + 1;

  assert.equal(needsCorrection(100, 100 + gap), needsCorrection(100, 100 - gap));
});

test('the threshold can be overridden', () => {
  assert.equal(needsCorrection(100, 101, 0.5), true);
  assert.equal(needsCorrection(100, 101, 5), false);
});

// --- the pieces working together -----------------------------------------

test('a guest with a skewed clock still lands on the right frame', () => {
  // The guest's clock is 4 seconds behind the host's.
  const skew = 4000;
  const hostClock = 1_000_000;
  const guestClock = hostClock - skew;

  // Host stamps "playing from 100s" on its own clock.
  const state = roomState({ playing: true, position: 100, updated_at: hostClock });

  // Guest measures the offset from one exchange, with a 100ms round trip.
  const sample = measureClock(guestClock, hostClock + 50, guestClock + 100);
  const offset = smoothOffset(null, sample.offset);

  // Two seconds later on the guest's own clock, where should it be?
  const target = expectedPosition(state, serverNow(guestClock + 2000, offset));

  assert.ok(
    Math.abs(target - 102) < 0.01,
    `expected ~102s, got ${target}s - a skewed clock must not shift the video`,
  );
});

test('ignoring a skewed clock would put the guest minutes out', () => {
  // Shows the problem the offset solves: without it, a guest whose clock is a
  // minute behind would project a position a minute early and fight the
  // watchdog forever.
  const hostClock = 1_000_000;
  const guestClock = hostClock - 60_000;
  const state = roomState({ playing: true, position: 100, updated_at: hostClock });

  const naive = expectedPosition(state, guestClock);
  const corrected = expectedPosition(state, serverNow(guestClock, 60_000));

  assert.equal(corrected, 100);
  assert.ok(naive < corrected, 'the naive projection lags by the clock skew');
  assert.ok(needsCorrection(naive, corrected), 'and it is far enough out to matter');
});
