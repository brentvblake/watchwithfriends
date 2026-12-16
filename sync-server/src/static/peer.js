/* =========================================================================
 * Watch Party - the peer connection
 *
 * Establishing the direct link between two browsers. The host makes an offer,
 * the guest answers, and from then on everything travels directly between the
 * two machines with nothing of ours in between.
 *
 * Two things here are not how WebRTC is usually written, both because the
 * handshake is copy-paste rather than a signalling server:
 *
 *   1. ICE candidates are not trickled. There is no channel to trickle them
 *      down, so we wait for gathering to finish and bake every candidate into
 *      the code. That makes the code bigger and the wait a second or two
 *      longer, but it means one paste carries everything.
 *
 *   2. Gathering is cut short by a timer. Some networks produce a candidate
 *      that never completes, and waiting forever for `complete` would hang the
 *      UI; whatever has been gathered by then is usually enough.
 *
 * `RTCPeerConnection` is injected so this can be tested against a fake.
 * ========================================================================= */

/**
 * Public STUN servers, used to discover our address as the outside world sees
 * it. They carry no media and no data - only the hole-punching probe - and we
 * run no TURN relay, so a pair of networks that cannot be punched through will
 * fail rather than fall back.
 */
export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

/** How long to wait for ICE gathering before using what we have. */
export const ICE_TIMEOUT_MS = 5000;

/** The label both sides must agree on for the control channel. */
export const CHANNEL_LABEL = 'watchparty';

/**
 * Wait until ICE gathering finishes, or the timeout expires.
 *
 * Resolves either way: a partial candidate list usually still connects, and
 * hanging the UI on a network that never reports `complete` is worse.
 *
 * @returns {Promise<{complete: boolean}>}
 */
export function waitForIceGathering(pc, { timeoutMs = ICE_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve({ complete: true });
  }

  return new Promise((resolve) => {
    let settled = false;

    const finish = (complete) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      pc.removeEventListener?.('icegatheringstatechange', onChange);
      resolve({ complete });
    };

    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish(true);
    };

    const timer = setTimer(() => finish(false), timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

/**
 * Create a peer connection with our ICE configuration.
 *
 * @param {{iceServers?: object[], createConnection?: Function}} [options]
 */
export function createConnection(options = {}) {
  const factory =
    options.createConnection ?? ((config) => new RTCPeerConnection(config));

  return factory({
    iceServers: options.iceServers ?? DEFAULT_ICE_SERVERS,
  });
}

/**
 * Host side: open the data channel and produce the offer to paste out.
 *
 * The host creates the channel because exactly one side must; the guest
 * receives it through `ondatachannel`.
 *
 * @returns {Promise<{pc: object, channel: object, signal: {type: string, sdp: string}}>}
 */
export async function createOffer(options = {}) {
  const pc = createConnection(options);

  // Handed over before gathering starts. Anything watching candidates has to
  // be attached now: by the time this function returns, gathering is already
  // finished and every `icecandidate` event has been and gone.
  options.onConnection?.(pc);
  const channel = pc.createDataChannel(CHANNEL_LABEL, {
    // Playback commands must arrive, and in order: an out-of-order pause
    // after a play would leave the room in the wrong state.
    ordered: true,
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  const gathering = await waitForIceGathering(pc, options);

  // Read the description back rather than reusing `offer`: the local
  // description is the one with the gathered candidates in it.
  const local = pc.localDescription ?? offer;

  return {
    pc,
    channel,
    signal: { type: local.type, sdp: local.sdp },
    iceComplete: gathering.complete,
  };
}

/**
 * Guest side: take the host's offer and produce the answer to paste back.
 *
 * The data channel arrives from the host, so it is delivered through
 * `onChannel` rather than returned.
 *
 * @param {{type: string, sdp: string}} offer
 * @param {{onChannel?: (channel: object) => void}} [options]
 */
export async function acceptOffer(offer, options = {}) {
  const pc = createConnection(options);
  options.onConnection?.(pc);

  if (options.onChannel) {
    pc.addEventListener('datachannel', (event) => options.onChannel(event.channel));
  }

  await pc.setRemoteDescription(offer);

  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);

  const gathering = await waitForIceGathering(pc, options);
  const local = pc.localDescription ?? answer;

  return {
    pc,
    signal: { type: local.type, sdp: local.sdp },
    iceComplete: gathering.complete,
  };
}

/**
 * Host side: take the guest's answer and complete the connection.
 *
 * @param {{type: string, sdp: string}} answer
 */
export async function acceptAnswer(pc, answer) {
  await pc.setRemoteDescription(answer);
}

/**
 * Watch a connection and report it in terms a person can act on.
 *
 * WebRTC's own states are not obvious - `disconnected` is often temporary and
 * recovers, while `failed` is terminal and means hole punching did not work.
 *
 * @param {(status: {state: string, text: string, fatal: boolean}) => void} report
 */
export function watchConnection(pc, report) {
  const describe = (state) => {
    switch (state) {
      case 'new':
      case 'connecting':
        return { text: 'Connecting...', fatal: false };
      case 'connected':
        return { text: 'Connected', fatal: false };
      case 'disconnected':
        return { text: 'Connection interrupted - trying to recover', fatal: false };
      case 'failed':
        return {
          // This is the honest failure for a setup with no TURN relay.
          text:
            'Could not connect directly. Your two networks will not allow it; ' +
            'the host can forward a port to work around this.',
          fatal: true,
        };
      case 'closed':
        return { text: 'Disconnected', fatal: true };
      default:
        return { text: state, fatal: false };
    }
  };

  const onChange = () => {
    const state = pc.connectionState;
    report({ state, ...describe(state) });
  };

  pc.addEventListener('connectionstatechange', onChange);
  return () => pc.removeEventListener?.('connectionstatechange', onChange);
}
