/* =========================================================================
 * Watch Party - the sync maths
 *
 * Every function here is pure: same inputs, same outputs, no clocks, no DOM,
 * no player. That is the point. This is the part that decides whether two
 * people are actually watching the same frame, and it is the part that is
 * hardest to check by eye, so it lives apart from the UI where it can be
 * tested directly.
 *
 * Plain arithmetic, so it behaves identically on Linux and Windows.
 *
 * The model:
 *
 *   The host owns  { video_id, playing, position, rate, updated_at }, where
 *   `updated_at` is stamped on the host's clock. A guest cannot compare that
 *   stamp against its own clock directly - the two disagree - so it estimates
 *   the offset from a ping/pong round trip and projects the timeline forward:
 *
 *       expected = position + (server_now - updated_at) / 1000 * rate
 * ========================================================================= */

/** Weight given to each new clock sample. Lower is smoother but slower. */
export const SMOOTHING = 0.2;

/** Round trips longer than this are treated as garbage and discarded. */
export const MAX_PLAUSIBLE_RTT_MS = 30000;

/** Drift beyond this many seconds is corrected with a seek. */
export const DRIFT_S = 1.5;

/**
 * The host's clock, as best we can estimate it.
 *
 * @param {number} localNow     this machine's clock, in ms
 * @param {number|null} offset  estimated offset, or null before the first pong
 */
export function serverNow(localNow, offset) {
  return localNow + (offset ?? 0);
}

/**
 * Turn one ping/pong exchange into a clock estimate.
 *
 * Assumes the trip took about as long each way, so the host's clock at the
 * moment we received the reply was roughly `serverTime + rtt / 2`.
 *
 * @returns {{rtt: number, offset: number}|null} null if the sample is unusable
 */
export function measureClock(clientTime, serverTime, now) {
  const rtt = now - clientTime;

  // A negative round trip means the clock moved backwards mid-flight; an
  // enormous one means the reply sat in a queue and says nothing useful about
  // the offset. Neither is worth folding in.
  if (!(rtt >= 0) || rtt > MAX_PLAUSIBLE_RTT_MS) return null;

  return { rtt, offset: serverTime + rtt / 2 - now };
}

/**
 * Fold a new clock sample into the running estimate.
 *
 * The first sample is adopted outright; later ones are smoothed, so a single
 * slow reply cannot yank the timeline.
 *
 * `null` means "no estimate yet". An earlier version used 0 as that sentinel,
 * which misfires when the true offset really is near zero - both people on one
 * machine, say - because every sample then looks like the first and is adopted
 * without smoothing.
 *
 * @param {number|null} current
 * @param {number} sample
 */
export function smoothOffset(current, sample) {
  if (current === null || current === undefined) return sample;
  return current * (1 - SMOOTHING) + sample * SMOOTHING;
}

/**
 * Where the video should be right now, in seconds.
 *
 * @param {{video_id: ?string, playing: boolean, position: number, rate: number,
 *          updated_at: number}} state
 * @param {number} serverNowMs  host clock in ms, from `serverNow`
 */
export function expectedPosition(state, serverNowMs) {
  if (!state.video_id) return 0;

  // While paused the timeline is frozen, so the stamp is irrelevant.
  if (!state.playing) return state.position;

  const elapsed = ((serverNowMs - state.updated_at) / 1000) * state.rate;
  return Math.max(0, state.position + elapsed);
}

/**
 * Whether the local player has drifted far enough to be worth a seek.
 *
 * Seeking is visible and interrupts playback, so small drift is left alone.
 */
export function needsCorrection(actual, target, threshold = DRIFT_S) {
  return Math.abs(actual - target) > threshold;
}
