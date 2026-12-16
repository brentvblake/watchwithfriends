/* =========================================================================
 * Watch Party - settings that outlive the browser profile
 *
 * Your name and preferences live in a file next to the app rather than in
 * `localStorage`, so clearing browsing data does not lose them and opening
 * the app in a different browser still knows who you are.
 *
 * Writes are merged by the server, so saving one field never wipes another,
 * and they are debounced: typing a name should not be one request per
 * keystroke.
 * ========================================================================= */

/** How long to wait after the last change before writing. */
export const SAVE_DELAY_MS = 400;

/** What we have read, so the rest of the app can ask synchronously. */
let current = {};
let loaded = false;
let pending = null;
let timer = null;

/**
 * Read the settings file once.
 *
 * Failure is not fatal: the app falls back to whatever is in `localStorage`
 * and carries on, because being unable to read a preferences file is no
 * reason to refuse to run.
 */
export async function loadSettings(fetchImpl = fetch) {
  if (loaded) return current;

  try {
    const response = await fetchImpl('/settings');
    current = response.ok ? await response.json() : {};
  } catch {
    current = {};
  }

  loaded = true;
  return current;
}

/** Whatever was last read or written, without waiting. */
export function settings() {
  return current;
}

/**
 * Save some fields, merging with the rest.
 *
 * Debounced, and the queued changes are merged together, so a burst of edits
 * becomes one write with all of them in it.
 */
export function saveSettings(update, options = {}) {
  const {
    fetchImpl = fetch,
    delay = SAVE_DELAY_MS,
    schedule = setTimeout,
    cancel = clearTimeout,
  } = options;

  current = { ...current, ...update };
  pending = { ...(pending ?? {}), ...update };

  if (timer !== null) cancel(timer);

  return new Promise((resolve) => {
    timer = schedule(async () => {
      const body = pending;
      pending = null;
      timer = null;

      try {
        const response = await fetchImpl('/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

        if (response.ok) current = await response.json();
        resolve(current);
      } catch {
        // The file could not be written. Nothing is lost from this session.
        resolve(current);
      }
    }, delay);
  });
}

/** For tests: forget everything read so far. */
export function resetSettings() {
  current = {};
  loaded = false;
  pending = null;
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
