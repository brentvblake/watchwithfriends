/* =========================================================================
 * Watch Party - remembering who you watch with
 *
 * Most people use this with the same one or two friends every time, so the
 * app should not start from nothing on every launch.
 *
 * What it cannot do, and why: the connection code itself is never reusable.
 * An offer carries ICE credentials and port mappings that are valid for one
 * session only - a saved one would simply fail to connect. Removing the
 * exchange entirely needs one side to be reachable at a known address, which
 * means forwarding a port. What *can* go is everything around it: naming your
 * friend, picking the room, choosing a quality, hunting for the Copy button.
 *
 * Pure functions over a storage object, so they test without a browser.
 * ========================================================================= */

export const STORE_KEY = 'watchparty:pairing';

/** Longest friend label kept, matching the display-name limit. */
export const MAX_LABEL = 24;

/** Who you were last time. */
export const HOST = 'host';
export const GUEST = 'guest';

/**
 * Read the remembered session.
 *
 * Anything unrecognised is treated as absent rather than repaired: a bad
 * entry should not be able to put the app into a strange state.
 *
 * @returns {{friend: string, room: string, role: string, quality: string|null,
 *            lastUsed: number}|null}
 */
export function loadPairing(storage = globalThis.localStorage) {
  let raw;
  try {
    raw = storage?.getItem(STORE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const friend = cleanLabel(parsed?.friend);
  const room = typeof parsed?.room === 'string' ? parsed.room : null;
  if (!friend || !room) return null;

  return {
    friend,
    room,
    role: parsed.role === GUEST ? GUEST : HOST,
    quality: typeof parsed.quality === 'string' ? parsed.quality : null,
    lastUsed: Number.isFinite(parsed.lastUsed) ? parsed.lastUsed : 0,
  };
}

/**
 * Remember this session.
 *
 * Merges with whatever is already stored, so recording the quality does not
 * wipe who you were watching with.
 */
export function savePairing(update, storage = globalThis.localStorage, now = () => Date.now()) {
  const existing = loadPairing(storage) ?? {};

  const merged = {
    friend: cleanLabel(update.friend ?? existing.friend),
    room: update.room ?? existing.room,
    role: update.role ?? existing.role ?? HOST,
    quality: update.quality ?? existing.quality ?? null,
    lastUsed: now(),
  };

  // Nothing worth remembering without both of these.
  if (!merged.friend || !merged.room) return null;

  try {
    storage?.setItem(STORE_KEY, JSON.stringify(merged));
  } catch {
    // Private browsing refuses storage; the session still works.
  }

  return merged;
}

/** Forget the remembered session. */
export function forgetPairing(storage = globalThis.localStorage) {
  try {
    storage?.removeItem(STORE_KEY);
  } catch {
    /* nothing to do */
  }
}

/** The label on the one-click reconnect button. */
export function describePairing(pairing) {
  if (!pairing) return null;

  return pairing.role === GUEST
    ? `Join ${pairing.friend}`
    : `Host for ${pairing.friend}`;
}

/**
 * A room name to reuse.
 *
 * Kept stable between sessions so the room, its chat and its member list feel
 * like the same place rather than a new one each time.
 */
export function roomFor(pairing, fallback = 'main') {
  return pairing?.room || fallback;
}

function cleanLabel(value) {
  const trimmed = String(value ?? '').trim();
  const capped = [...trimmed].slice(0, MAX_LABEL).join('');
  return capped.length > 0 ? capped : null;
}
