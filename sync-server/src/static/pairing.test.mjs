//
// Tests for remembering who you watch with.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  GUEST,
  HOST,
  MAX_LABEL,
  STORE_KEY,
  describePairing,
  forgetPairing,
  loadPairing,
  roomFor,
  savePairing,
} from './pairing.js';

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
}

const hostile = {
  getItem() {
    throw new Error('denied');
  },
  setItem() {
    throw new Error('denied');
  },
  removeItem() {
    throw new Error('denied');
  },
};

test('nothing is remembered to begin with', () => {
  assert.equal(loadPairing(fakeStorage()), null);
});

test('a session round trips', () => {
  const storage = fakeStorage();

  savePairing({ friend: 'Alex', room: 'friday-night', role: HOST }, storage);
  const back = loadPairing(storage);

  assert.equal(back.friend, 'Alex');
  assert.equal(back.room, 'friday-night');
  assert.equal(back.role, HOST);
});

test('saving part of it keeps the rest', () => {
  // Recording the quality must not wipe who you were watching with.
  const storage = fakeStorage();
  savePairing({ friend: 'Alex', room: 'friday-night', role: GUEST }, storage);

  savePairing({ quality: 'sharp' }, storage);

  const back = loadPairing(storage);
  assert.equal(back.friend, 'Alex');
  assert.equal(back.room, 'friday-night');
  assert.equal(back.role, GUEST);
  assert.equal(back.quality, 'sharp');
});

test('a friend label is trimmed and capped', () => {
  const storage = fakeStorage();
  savePairing({ friend: '   Alex   ', room: 'r' }, storage);
  assert.equal(loadPairing(storage).friend, 'Alex');

  savePairing({ friend: 'y'.repeat(80), room: 'r' }, storage);
  assert.equal([...loadPairing(storage).friend].length, MAX_LABEL);
});

test('a label of astral characters is not cut in half', () => {
  const storage = fakeStorage();
  savePairing({ friend: '👋'.repeat(40), room: 'r' }, storage);

  const friend = loadPairing(storage).friend;
  assert.equal([...friend].length, MAX_LABEL);
  assert.ok(!friend.includes('�'));
});

test('a session with no friend or no room is not stored', () => {
  const storage = fakeStorage();

  assert.equal(savePairing({ room: 'r' }, storage), null);
  assert.equal(savePairing({ friend: 'Alex' }, storage), null);
  assert.equal(savePairing({ friend: '   ', room: 'r' }, storage), null);
  assert.equal(loadPairing(storage), null);
});

test('a corrupt entry is treated as absent, not repaired', () => {
  // A bad entry must not be able to put the app into a strange state.
  for (const bad of ['not json', '{}', '[]', 'null', '{"friend":"Alex"}', '{"room":"r"}']) {
    assert.equal(loadPairing(fakeStorage({ [STORE_KEY]: bad })), null, `${bad} should be ignored`);
  }
});

test('an unknown role falls back to host', () => {
  const storage = fakeStorage({
    [STORE_KEY]: JSON.stringify({ friend: 'Alex', room: 'r', role: 'overlord' }),
  });

  assert.equal(loadPairing(storage).role, HOST);
});

test('storage being refused is survivable', () => {
  assert.equal(loadPairing(hostile), null);
  assert.doesNotThrow(() => savePairing({ friend: 'Alex', room: 'r' }, hostile));
  assert.doesNotThrow(() => forgetPairing(hostile));
});

test('forgetting works', () => {
  const storage = fakeStorage();
  savePairing({ friend: 'Alex', room: 'r' }, storage);

  forgetPairing(storage);

  assert.equal(loadPairing(storage), null);
});

test('the button says what it will do', () => {
  assert.equal(describePairing({ friend: 'Alex', room: 'r', role: HOST }), 'Host for Alex');
  assert.equal(describePairing({ friend: 'Alex', room: 'r', role: GUEST }), 'Join Alex');
  assert.equal(describePairing(null), null);
});

test('the room is reused so it feels like the same place', () => {
  assert.equal(roomFor({ friend: 'Alex', room: 'friday-night' }), 'friday-night');
  assert.equal(roomFor(null), 'main');
  assert.equal(roomFor(null, 'movie-night'), 'movie-night');
  assert.equal(roomFor({ friend: 'Alex', room: '' }, 'movie-night'), 'movie-night');
});

test('the time of last use is recorded', () => {
  const storage = fakeStorage();
  savePairing({ friend: 'Alex', room: 'r' }, storage, () => 1_700_000_000_000);

  assert.equal(loadPairing(storage).lastUsed, 1_700_000_000_000);
});
