/* =========================================================================
 * Watch Party - a log you can actually read
 *
 * When two people cannot connect, the useful facts are all in the browser:
 * which ICE candidates were gathered, what the connection state did, what
 * the relay said. None of that is visible to someone who is not sitting in
 * devtools, which is nobody we are building for.
 *
 * So the app keeps its own log and shows it on request, with a button to
 * copy the lot. The point is that a friend can send it to you and you can
 * tell what happened.
 *
 * Kept small and ring-buffered: it is a diagnostic, not a recording.
 * ========================================================================= */

/** How many entries to keep. Older ones fall off the end. */
export const MAX_ENTRIES = 500;

const entries = [];
const listeners = new Set();

/** Milliseconds since the app started, which is what matters when reading. */
let origin = Date.now();

function push(level, source, message) {
  const entry = {
    at: Date.now() - origin,
    level,
    source,
    message: String(message ?? '').slice(0, 2000),
  };

  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.shift();

  for (const listener of listeners) listener(entry);
  return entry;
}

export const log = {
  info: (source, message) => push('info', source, message),
  warn: (source, message) => push('warn', source, message),
  error: (source, message) => push('error', source, message),
};

/** Everything kept, oldest first. */
export function entriesSnapshot() {
  return entries.slice();
}

/** Be told about new entries, for a panel that is already open. */
export function onEntry(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** For tests. */
export function resetLog(now = Date.now()) {
  entries.length = 0;
  listeners.clear();
  origin = now;
}

/** One entry as a line of text. */
export function formatEntry(entry) {
  const seconds = (entry.at / 1000).toFixed(1).padStart(6);
  return `${seconds}s  ${entry.level.toUpperCase().padEnd(5)} ${entry.source}: ${entry.message}`;
}

/**
 * The whole log as text, with a header saying what it is from.
 *
 * Meant to be pasted into a chat window, so it leads with the facts that
 * determine what questions to ask next.
 */
export function formatLog(context = {}) {
  const header = [
    `Watch Party log`,
    `version: ${context.version ?? 'unknown'}`,
    `relay: ${context.relay ?? 'none'}`,
    `room: ${context.room ?? 'none'}`,
    `browser: ${context.userAgent ?? 'unknown'}`,
    `entries: ${entries.length}${entries.length === MAX_ENTRIES ? ' (oldest discarded)' : ''}`,
    '',
  ];

  return [...header, ...entries.map(formatEntry)].join('\n');
}

/**
 * Describe an ICE candidate in the terms that decide whether two people can
 * connect at all.
 *
 *   host  - your own address. Only reachable on the same network.
 *   srflx - your address as the outside world sees it, from a STUN server.
 *           This is the one hole punching needs.
 *   relay - a TURN server. We run none, so this never appears.
 *
 * A log with no `srflx` on one side is the usual reason a connection across
 * the internet never forms, and it is invisible without this.
 */
export function describeCandidate(candidate) {
  if (!candidate || typeof candidate.candidate !== 'string') return null;
  if (candidate.candidate === '') return 'gathering finished';

  const type = candidate.candidate.match(/ typ (\w+)/)?.[1] ?? 'unknown';
  const protocol = candidate.protocol ?? candidate.candidate.split(' ')[2] ?? '';

  return `${type} (${protocol})`;
}

/**
 * Judge what the gathered candidates mean for connecting.
 *
 * Returns advice when there is something worth saying, and null when things
 * look as they should.
 */
export function diagnoseCandidates(types) {
  const seen = new Set(types);

  if (seen.size === 0) {
    return 'No addresses were gathered at all. Something is blocking WebRTC entirely.';
  }

  if (!seen.has('srflx') && !seen.has('relay')) {
    return (
      'Only local addresses were found - the STUN lookup did not get through. ' +
      'Connecting to someone outside your network will not work until it does. ' +
      'A strict firewall or a VPN is the usual cause.'
    );
  }

  return null;
}
