//
// Tests for the in-app log.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_ENTRIES,
  describeCandidate,
  diagnoseCandidates,
  entriesSnapshot,
  formatEntry,
  formatLog,
  log,
  onEntry,
  resetLog,
} from './log.js';

test('entries are kept in order with a source and level', () => {
  resetLog();
  log.info('relay', 'waiting');
  log.error('peer', 'failed');

  const all = entriesSnapshot();
  assert.equal(all.length, 2);
  assert.equal(all[0].source, 'relay');
  assert.equal(all[1].level, 'error');
});

test('the log does not grow without limit', () => {
  // It is a diagnostic, not a recording.
  resetLog();
  for (let i = 0; i < MAX_ENTRIES + 50; i += 1) log.info('x', `entry ${i}`);

  const all = entriesSnapshot();
  assert.equal(all.length, MAX_ENTRIES);
  assert.match(all.at(-1).message, /entry 549/);
  assert.ok(!all.some((e) => e.message === 'entry 0'), 'the oldest should have gone');
});

test('an absurdly long message is truncated', () => {
  resetLog();
  log.info('x', 'y'.repeat(10_000));

  assert.ok(entriesSnapshot()[0].message.length <= 2000);
});

test('a listener hears new entries', () => {
  resetLog();
  const heard = [];
  onEntry((e) => heard.push(e.message));

  log.info('x', 'one');
  log.info('x', 'two');

  assert.deepEqual(heard, ['one', 'two']);
});

test('a listener can stop listening', () => {
  resetLog();
  const heard = [];
  const stop = onEntry((e) => heard.push(e.message));

  log.info('x', 'one');
  stop();
  log.info('x', 'two');

  assert.deepEqual(heard, ['one']);
});

test('a line is readable at a glance', () => {
  resetLog();
  const entry = log.warn('peer', 'connection interrupted');

  const line = formatEntry(entry);
  assert.match(line, /WARN/);
  assert.match(line, /peer: connection interrupted/);
  assert.match(line, /^\s*\d+\.\d+s/, 'it should lead with the time');
});

test('the copied log leads with what determines the next question', () => {
  resetLog();
  log.info('relay', 'waiting');

  const text = formatLog({
    version: '0.1.14',
    relay: 'https://relay.example',
    room: 'friday',
    userAgent: 'Chrome/999',
  });

  assert.match(text, /version: 0\.1\.14/);
  assert.match(text, /relay: https:\/\/relay\.example/);
  assert.match(text, /room: friday/);
  assert.match(text, /browser: Chrome\/999/);
  assert.match(text, /relay: waiting/);
});

test('missing context is said to be missing rather than left blank', () => {
  resetLog();
  const text = formatLog();

  assert.match(text, /version: unknown/);
  assert.match(text, /relay: none/);
});

test('a truncated log says so', () => {
  resetLog();
  for (let i = 0; i < MAX_ENTRIES + 5; i += 1) log.info('x', `${i}`);

  assert.match(formatLog(), /oldest discarded/);
});

/* ------------------------------------------------------------ candidates */

test('candidate types are named in the terms that matter', () => {
  assert.equal(
    describeCandidate({ candidate: 'candidate:1 1 udp 2113 192.168.1.5 50000 typ host', protocol: 'udp' }),
    'host (udp)',
  );
  assert.equal(
    describeCandidate({ candidate: 'candidate:2 1 udp 1677 86.21.44.9 50000 typ srflx', protocol: 'udp' }),
    'srflx (udp)',
  );
});

test('the end of gathering is recognised', () => {
  assert.equal(describeCandidate({ candidate: '' }), 'gathering finished');
  assert.equal(describeCandidate(null), null);
});

test('only local addresses is diagnosed, because it is the usual cause', () => {
  // Without a reflexive candidate, nothing outside the network can connect,
  // and that is invisible otherwise.
  const advice = diagnoseCandidates(['host', 'host']);

  assert.match(advice, /Only local addresses/);
  assert.match(advice, /STUN/);
});

test('nothing gathered at all is diagnosed differently', () => {
  assert.match(diagnoseCandidates([]), /blocking WebRTC entirely/);
});

test('a healthy set says nothing', () => {
  assert.equal(diagnoseCandidates(['host', 'srflx']), null);
  assert.equal(diagnoseCandidates(['host', 'relay']), null);
});
