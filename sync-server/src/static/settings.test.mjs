//
// Tests for the client side of the settings file.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadSettings, resetSettings, saveSettings, settings } from './settings.js';

const ok = (body) => ({ ok: true, json: async () => body });

test('settings are read once and remembered', async () => {
  resetSettings();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return ok({ name: 'Brent' });
  };

  assert.equal((await loadSettings(fetchImpl)).name, 'Brent');
  await loadSettings(fetchImpl);

  assert.equal(calls, 1, 'reading twice should not cost two requests');
  assert.equal(settings().name, 'Brent');
});

test('an unreadable settings file is not fatal', async () => {
  // Being unable to read preferences is no reason to refuse to run.
  resetSettings();

  const fromError = await loadSettings(async () => {
    throw new Error('offline');
  });
  assert.deepEqual(fromError, {});

  resetSettings();
  const fromFailure = await loadSettings(async () => ({ ok: false }));
  assert.deepEqual(fromFailure, {});
});

test('a save sends what changed and keeps the merged result', async () => {
  resetSettings();
  const sent = [];

  await saveSettings(
    { name: 'Brent' },
    {
      delay: 0,
      fetchImpl: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body) });
        return ok({ name: 'Brent', quality: 'medium' });
      },
    },
  );

  assert.equal(sent[0].url, '/settings');
  assert.deepEqual(sent[0].body, { name: 'Brent' });
  assert.equal(settings().quality, 'medium', 'the merged result is kept');
});

test('a burst of edits becomes one write containing all of them', async () => {
  // Typing a name should not be one request per keystroke.
  resetSettings();
  const bodies = [];
  const options = {
    delay: 10,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return ok({});
    },
  };

  saveSettings({ name: 'B' }, options);
  saveSettings({ name: 'Br' }, options);
  await saveSettings({ name: 'Brent', room: 'friday' }, options);

  assert.equal(bodies.length, 1, 'three edits, one request');
  assert.deepEqual(bodies[0], { name: 'Brent', room: 'friday' });
});

test('a value is readable straight away, before it is written', async () => {
  // The UI should not have to wait for a round trip to see its own change.
  resetSettings();

  const saving = saveSettings({ name: 'Brent' }, { delay: 5, fetchImpl: async () => ok({}) });
  assert.equal(settings().name, 'Brent');

  await saving;
});

test('a failed write loses nothing from this session', async () => {
  resetSettings();

  await saveSettings(
    { name: 'Brent' },
    {
      delay: 0,
      fetchImpl: async () => {
        throw new Error('read-only filesystem');
      },
    },
  );

  assert.equal(settings().name, 'Brent');
});
