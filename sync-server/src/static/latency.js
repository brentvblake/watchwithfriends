/* =========================================================================
 * Watch Party - keeping the delay down
 *
 * A screen share that arrives half a second late is fine for a demo and
 * wrong for watching a show together, where one person reacts before the
 * other has seen it.
 *
 * Most of that delay is not the network. It is the receiver's jitter
 * buffer: a cushion WebRTC keeps so that packets arriving unevenly still
 * play smoothly. The default is tuned for a video call over a bad mobile
 * connection, and is far more than two people on home broadband need.
 *
 * Chrome lets it be asked for directly, so we ask for almost none, and
 * accept the trade: a brief stutter if the network hiccups, rather than a
 * constant lag.
 * ========================================================================= */

/**
 * Target buffer, in seconds.
 *
 * Not zero. Zero asks for no cushion at all, which on a connection with any
 * jitter means visible stuttering; a fraction of a second absorbs ordinary
 * variation while staying far below the default.
 */
export const TARGET_BUFFER_SECONDS = 0.08;

/**
 * Ask one receiver to hold as little as it can.
 *
 * Two properties because Chrome has both: `jitterBufferTarget` is the
 * standard one and `playoutDelayHint` is the older name, still honoured.
 * Setting whichever exists is harmless and covers more versions.
 *
 * @returns {string[]} which controls were actually applied
 */
export function tuneReceiver(receiver, seconds = TARGET_BUFFER_SECONDS) {
  const applied = [];
  if (!receiver) return applied;

  // The standard property is in milliseconds; the Chrome-specific one is in
  // seconds. Getting that backwards would ask for an eight-second buffer.
  try {
    if ('jitterBufferTarget' in receiver) {
      receiver.jitterBufferTarget = Math.round(seconds * 1000);
      applied.push('jitterBufferTarget');
    }
  } catch {
    /* refused; try the other */
  }

  try {
    if ('playoutDelayHint' in receiver) {
      receiver.playoutDelayHint = seconds;
      applied.push('playoutDelayHint');
    }
  } catch {
    /* nothing more to try */
  }

  return applied;
}

/**
 * Ask every receiver on a connection, including ones added later.
 *
 * A screen share arrives after the connection is already up, so tuning only
 * what exists at the time would miss the track that actually matters.
 *
 * @returns {() => void} stops watching
 */
export function keepLatencyLow(pc, { seconds = TARGET_BUFFER_SECONDS, onTuned = () => {} } = {}) {
  const tuneAll = () => {
    for (const receiver of pc.getReceivers?.() ?? []) {
      const applied = tuneReceiver(receiver, seconds);
      if (applied.length > 0) {
        onTuned(`${receiver.track?.kind ?? 'track'}: ${applied.join(', ')}`);
      }
    }
  };

  tuneAll();
  pc.addEventListener('track', tuneAll);
  return () => pc.removeEventListener?.('track', tuneAll);
}

/**
 * Round-trip time and the delay actually being added, from the connection's
 * own statistics.
 *
 * Worth showing: "it feels laggy" is otherwise unanswerable, and the two
 * numbers say whether the problem is the network or the buffer.
 */
export async function readLatency(pc) {
  if (typeof pc.getStats !== 'function') return null;

  const report = await pc.getStats();
  let inbound = null;
  let pair = null;

  report.forEach((entry) => {
    if (entry.type === 'inbound-rtp' && entry.kind === 'video') inbound = entry;
    if (entry.type === 'candidate-pair' && entry.nominated) pair = entry;
  });

  if (!inbound && !pair) return null;

  // jitterBufferDelay is cumulative seconds; divided by the number of
  // emitted frames it gives the average wait each frame actually had.
  const bufferMs =
    inbound?.jitterBufferDelay && inbound?.jitterBufferEmittedCount
      ? (inbound.jitterBufferDelay / inbound.jitterBufferEmittedCount) * 1000
      : null;

  return {
    roundTripMs: pair?.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
    bufferMs,
    framesPerSecond: inbound?.framesPerSecond ?? null,
  };
}

/** A short phrase for the delay, or null when there is nothing to say. */
export function describeLatency(stats) {
  if (!stats) return null;

  const parts = [];
  if (stats.roundTripMs != null) parts.push(`${Math.round(stats.roundTripMs)}ms round trip`);
  if (stats.bufferMs != null) parts.push(`${Math.round(stats.bufferMs)}ms buffered`);
  if (stats.framesPerSecond != null) parts.push(`${Math.round(stats.framesPerSecond)}fps`);

  return parts.length > 0 ? parts.join(' - ') : null;
}
