//
// Tests for the update check.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CACHE_KEY,
  CACHE_MS,
  checkForUpdate,
  isNewer,
  parseVersion,
  platformAsset,
  readRelease,
} from './update.js';

/** A localStorage stand-in. */
function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
}

/** A storage that refuses everything, as private browsing does. */
const hostileStorage = {
  getItem() {
    throw new Error('denied');
  },
  setItem() {
    throw new Error('denied');
  },
};

const release = (tag, assets = []) => ({
  tag_name: tag,
  full_name: 'brentvblake/watchwithfriends',
  assets,
});

const asset = (name, url) => ({ name, browser_download_url: url });

const WINDOWS_ASSET = 'watch-party-windows.exe';
const WINDOWS_URL =
  'https://github.com/brentvblake/watchwithfriends/releases/download/v0.2.0/watch-party-windows.exe';

/* ------------------------------------------------------------ parsing */

test('a version parses with or without the v prefix', () => {
  // Git tags carry the v; CARGO_PKG_VERSION does not. Both must compare.
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseVersion('1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseVersion('  v0.1.1  '), [0, 1, 1]);
});

test('a version with a suffix still parses', () => {
  assert.deepEqual(parseVersion('v1.2.3-beta.1'), [1, 2, 3]);
});

test('nonsense is not a version', () => {
  for (const bad of ['', 'latest', 'v1.2', null, undefined, 42, {}]) {
    assert.equal(parseVersion(bad), null, `${JSON.stringify(bad)} should not parse`);
  }
});

/* --------------------------------------------------------- comparison */

test('a later version is newer', () => {
  assert.equal(isNewer('v0.1.2', '0.1.1'), true);
  assert.equal(isNewer('v0.2.0', '0.1.9'), true);
  assert.equal(isNewer('v1.0.0', '0.99.99'), true);
});

test('the same version is not newer', () => {
  assert.equal(isNewer('v0.1.1', '0.1.1'), false);
});

test('an older version is not newer', () => {
  assert.equal(isNewer('v0.1.0', '0.1.1'), false);
  assert.equal(isNewer('v0.9.9', '1.0.0'), false);
});

test('version parts compare numerically, not as text', () => {
  // The classic bug: "10" sorts before "9" as a string.
  assert.equal(isNewer('v0.10.0', '0.9.0'), true);
  assert.equal(isNewer('v0.9.0', '0.10.0'), false);
  assert.equal(isNewer('v2.0.0', '10.0.0'), false);
});

test('an unreadable version never nags', () => {
  // A release named something unexpected should not tell everyone to upgrade.
  assert.equal(isNewer('latest', '0.1.1'), false);
  assert.equal(isNewer('v0.1.2', 'unknown'), false);
  assert.equal(isNewer(null, '0.1.1'), false);
});

/* ------------------------------------------------------------ platform */

test('each platform is offered its own build', () => {
  assert.equal(platformAsset('Win32'), 'watch-party-windows.exe');
  assert.equal(platformAsset('Windows'), 'watch-party-windows.exe');
  assert.equal(platformAsset('Linux x86_64'), 'watch-party-linux');
});

test('macOS is offered nothing, because nothing is built for it', () => {
  // Better to say so than to hand someone a binary that will not run.
  assert.equal(platformAsset('MacIntel'), null);
});

/* ------------------------------------------------------------- release */

test('a release yields its version and the right download', () => {
  const read = readRelease(release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]), WINDOWS_ASSET);

  assert.equal(read.version, 'v0.2.0');
  assert.equal(read.assetUrl, WINDOWS_URL);
});

test('a release without our asset still reports its version', () => {
  const read = readRelease(release('v0.2.0', [asset('something-else', WINDOWS_URL)]), WINDOWS_ASSET);

  assert.equal(read.version, 'v0.2.0');
  assert.equal(read.assetUrl, null, 'no link rather than the wrong link');
});

test('a release with no usable tag is ignored', () => {
  assert.equal(readRelease(release('nightly')), null);
  assert.equal(readRelease({}), null);
  assert.equal(readRelease(null), null);
});

test('a download link off GitHub is refused', () => {
  // The payload is written by whoever published the release. If that account
  // were ever compromised, the one thing we must not do is hand somebody a
  // link to an executable on an arbitrary host.
  for (const hostile of [
    'https://evil.example.com/watch-party-windows.exe',
    'http://github.com/x/y/watch-party-windows.exe',
    'javascript:alert(1)',
    'not a url',
  ]) {
    const read = readRelease(release('v0.2.0', [asset(WINDOWS_ASSET, hostile)]), WINDOWS_ASSET);
    assert.equal(read.assetUrl, null, `${hostile} should have been refused`);
  }
});

test('a plain http GitHub link is refused too', () => {
  const read = readRelease(
    release('v0.2.0', [asset(WINDOWS_ASSET, 'http://github.com/a/b/c.exe')]),
    WINDOWS_ASSET,
  );
  assert.equal(read.assetUrl, null);
});

/* --------------------------------------------------------------- check */

test('a newer release is reported with a download link', async () => {
  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage: fakeStorage(),
    fetchJson: async () => release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]),
  });

  assert.equal(result.update, true);
  assert.equal(result.version, 'v0.2.0');
  assert.equal(result.assetUrl, WINDOWS_URL);
  assert.match(result.releaseUrl, /releases\/latest$/);
});

test('being up to date is reported quietly', async () => {
  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage: fakeStorage(),
    fetchJson: async () => release('v0.1.1', [asset(WINDOWS_ASSET, WINDOWS_URL)]),
  });

  assert.equal(result.update, false);
  assert.equal(result.version, 'v0.1.1');
});

test('being offline is not an error anybody needs to see', async () => {
  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    storage: fakeStorage(),
    fetchJson: async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    },
  });

  assert.equal(result.update, false);
  assert.match(result.reason, /could not reach GitHub/);
});

test('rate limiting is handled like any other failure', async () => {
  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    storage: fakeStorage(),
    fetchJson: async () => {
      throw new Error('HTTP 403');
    },
  });

  assert.equal(result.update, false);
});

test('the answer is cached, so launching does not cost a request', async () => {
  // Unauthenticated GitHub allows 60 an hour per address.
  const storage = fakeStorage();
  let calls = 0;
  const options = {
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage,
    fetchJson: async () => {
      calls += 1;
      return release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]);
    },
  };

  await checkForUpdate(options);
  await checkForUpdate(options);
  await checkForUpdate(options);

  assert.equal(calls, 1, 'only the first check should hit the network');
});

test('a stale cache is refreshed', async () => {
  const storage = fakeStorage();
  let calls = 0;
  let clock = 1_000_000;

  const options = {
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage,
    now: () => clock,
    fetchJson: async () => {
      calls += 1;
      return release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]);
    },
  };

  await checkForUpdate(options);
  clock += CACHE_MS + 1;
  await checkForUpdate(options);

  assert.equal(calls, 2);
});

test('a corrupt cache is ignored rather than fatal', async () => {
  const storage = fakeStorage({ [CACHE_KEY]: 'not json at all' });

  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage,
    fetchJson: async () => release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]),
  });

  assert.equal(result.update, true);
});

test('storage being refused does not break the check', async () => {
  // Private browsing throws on both get and set.
  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage: hostileStorage,
    fetchJson: async () => release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]),
  });

  assert.equal(result.update, true);
});

test('an unknown running version never claims an update', async () => {
  // If the server could not report its version, nagging would be guesswork.
  const result = await checkForUpdate({
    repo: 'brentvblake/watchwithfriends',
    current: 'unknown',
    assetName: WINDOWS_ASSET,
    storage: fakeStorage(),
    fetchJson: async () => release('v9.9.9', [asset(WINDOWS_ASSET, WINDOWS_URL)]),
  });

  assert.equal(result.update, false);
});

/* ------------------------------------------- the cache after an update */

test('a cached release is re-judged against the version now running', async () => {
  // The bug: a stored "v0.1.16 is available" was replayed to someone who had
  // since updated to 0.1.17, and the bar claimed an update that did not
  // exist. The release is cached; the verdict never is.
  const storage = fakeStorage();
  const fetchJson = async () => release('v0.1.16', [asset(WINDOWS_ASSET, WINDOWS_URL)]);

  const whenOld = await checkForUpdate({
    repo: 'r/r',
    current: '0.1.15',
    assetName: WINDOWS_ASSET,
    storage,
    fetchJson,
  });
  assert.equal(whenOld.update, true, 'an update was genuinely available then');

  // Now running the newer build, with the cache still warm.
  const whenNew = await checkForUpdate({
    repo: 'r/r',
    current: '0.1.17',
    assetName: WINDOWS_ASSET,
    storage,
    fetchJson,
  });

  assert.equal(whenNew.update, false, 'it must not claim an update that has been applied');
});

test('a cache written by an older build is discarded, not trusted', async () => {
  // Older versions stored the verdict under this key.
  const storage = fakeStorage({
    [CACHE_KEY]: JSON.stringify({ at: Date.now(), result: { update: true, version: 'v9.9.9' } }),
  });

  const result = await checkForUpdate({
    repo: 'r/r',
    current: '0.1.17',
    assetName: WINDOWS_ASSET,
    storage,
    fetchJson: async () => release('v0.1.17', [asset(WINDOWS_ASSET, WINDOWS_URL)]),
  });

  assert.equal(result.update, false);
});

test('the cache still spares the network a request', async () => {
  const storage = fakeStorage();
  let calls = 0;
  const options = {
    repo: 'r/r',
    current: '0.1.1',
    assetName: WINDOWS_ASSET,
    storage,
    fetchJson: async () => {
      calls += 1;
      return release('v0.2.0', [asset(WINDOWS_ASSET, WINDOWS_URL)]);
    },
  };

  await checkForUpdate(options);
  await checkForUpdate(options);

  assert.equal(calls, 1);
});
