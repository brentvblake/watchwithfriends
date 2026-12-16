/* =========================================================================
 * Watch Party - update checks
 *
 * Friends should not have to remember to visit a web page to find out whether
 * there is a newer version. The app asks GitHub itself and says so.
 *
 * The check runs in the browser rather than in the Rust binary on purpose:
 * GitHub's API allows cross-origin requests, so no HTTP client, no TLS stack
 * and no extra megabyte of binary are needed for it.
 *
 * What leaves the machine: one unauthenticated GET to api.github.com, which
 * tells GitHub the person's IP address and nothing else. No identifiers, no
 * usage data. The result is cached so a launch does not cost a request.
 *
 * Pure functions here; the network call is injected.
 * ========================================================================= */

/** Unauthenticated GitHub allows 60 requests an hour per address. */
export const CACHE_MS = 6 * 60 * 60 * 1000;

export const CACHE_KEY = 'watchparty:update-check';

/**
 * Split a version into comparable numbers.
 *
 * Accepts the `v` prefix that git tags carry and the bare form that
 * `CARGO_PKG_VERSION` gives, so the two can be compared directly.
 *
 * @returns {number[]|null} null if it is not a version at all
 */
export function parseVersion(text) {
  if (typeof text !== 'string') return null;

  const match = text.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;

  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Whether `candidate` is a later version than `current`.
 *
 * Unparseable input is never treated as newer: a release named something
 * unexpected should not nag everybody to upgrade.
 */
export function isNewer(candidate, current) {
  const next = parseVersion(candidate);
  const now = parseVersion(current);
  if (!next || !now) return false;

  for (let i = 0; i < 3; i += 1) {
    if (next[i] > now[i]) return true;
    if (next[i] < now[i]) return false;
  }
  return false;
}

/** Which build this computer needs. */
export function platformAsset(platform = globalThis.navigator?.platform ?? '') {
  if (/win/i.test(platform)) return 'watch-party-windows.exe';
  if (/mac|darwin/i.test(platform)) return null; // no macOS build yet
  return 'watch-party-linux';
}

/**
 * Pull what we need out of a GitHub release payload.
 *
 * Everything in it was written by whoever published the release, so only the
 * fields we understand are read, and the download link is required to be on
 * GitHub's own domain rather than trusted as given.
 *
 * @returns {{version: string, url: string, assetUrl: string|null}|null}
 */
export function readRelease(payload, assetName = platformAsset()) {
  const version = parseVersion(payload?.tag_name) ? payload.tag_name : null;
  if (!version) return null;

  let assetUrl = null;
  if (assetName && Array.isArray(payload.assets)) {
    const asset = payload.assets.find((a) => a?.name === assetName);
    const candidate = asset?.browser_download_url;

    // Only ever hand the person a link to GitHub's own download host.
    if (typeof candidate === 'string') {
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
          assetUrl = parsed.href;
        }
      } catch {
        /* not a URL; leave it null */
      }
    }
  }

  return {
    version,
    // Likewise: build the page link ourselves rather than taking html_url.
    url: `https://github.com/${payload.full_name ?? ''}`,
    assetUrl,
  };
}

/**
 * Check whether a newer release exists.
 *
 * @param {{
 *   repo: string,
 *   current: string,
 *   fetchJson?: (url: string) => Promise<object>,
 *   storage?: Storage,
 *   now?: () => number,
 *   assetName?: string,
 * }} options
 * @returns {Promise<{update: boolean, version?: string, assetUrl?: string,
 *                    releaseUrl?: string, reason?: string}>}
 */
export async function checkForUpdate(options) {
  const {
    repo,
    current,
    fetchJson = defaultFetchJson,
    storage = globalThis.localStorage,
    now = () => Date.now(),
    assetName = platformAsset(),
    force = false,
  } = options;

  // What is cached is the latest release, never the verdict.
  //
  // Caching the verdict was wrong: after updating, a stored "v0.1.16 is
  // available" was replayed to someone already running v0.1.17, and the bar
  // claimed an update that did not exist. The comparison is cheap, so it is
  // redone against the version actually running every time.
  //
  // A check the person asked for skips the cache entirely: pressing a button
  // and being told a six-hour-old answer is worse than waiting.
  let release = force ? null : readCache(storage, now);

  if (!release) {
    let payload;
    try {
      payload = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
    } catch (err) {
      // Being offline, or rate limited, is not worth telling anybody about.
      return { update: false, reason: `could not reach GitHub: ${err.message}` };
    }

    release = readRelease(payload, assetName);
    if (!release) return { update: false, reason: 'no usable release found' };

    writeCache(storage, now, release);
  }

  return isNewer(release.version, current)
    ? {
        update: true,
        version: release.version,
        assetUrl: release.assetUrl,
        releaseUrl: `https://github.com/${repo}/releases/latest`,
      }
    : { update: false, version: release.version };
}

async function defaultFetchJson(url) {
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function readCache(storage, now) {
  try {
    const raw = storage?.getItem(CACHE_KEY);
    if (!raw) return null;

    const entry = JSON.parse(raw);
    if (typeof entry?.at !== 'number' || now() - entry.at > CACHE_MS) return null;

    // Only a release with a version is usable; anything else is discarded
    // rather than trusted, including entries written by an older build that
    // cached a verdict here instead.
    return parseVersion(entry.release?.version) ? entry.release : null;
  } catch {
    return null;
  }
}

function writeCache(storage, now, release) {
  try {
    storage?.setItem(CACHE_KEY, JSON.stringify({ at: now(), release }));
  } catch {
    // Private browsing refuses storage; checking again next launch is fine.
  }
}
