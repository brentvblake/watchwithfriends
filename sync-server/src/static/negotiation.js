/* =========================================================================
 * Watch Party - renegotiation
 *
 * Adding a screen-share track to a live connection needs a fresh offer and
 * answer. Doing that through the paste-a-code handshake would mean swapping
 * codes all over again every time someone starts sharing, which nobody would
 * put up with.
 *
 * The answer is that we already have a direct link: once the data channel is
 * open, it *is* a signalling channel. Renegotiation offers and answers travel
 * down it, and the people involved see nothing at all.
 *
 * Only the host adds tracks, so both sides cannot offer at once and the usual
 * glare problem does not arise. The guard below is kept anyway, cheaply,
 * because the day someone adds guest-to-host sharing it stops being true, and
 * glare is miserable to debug after the fact.
 * ========================================================================= */

/** Envelope for messages that are about the connection, not the room. */
export const RTC_ENVELOPE = 'rtc';

/** True for messages this layer should swallow rather than pass on. */
export function isNegotiationMessage(message) {
  return message?.type === RTC_ENVELOPE && typeof message.signal === 'object';
}

/**
 * Keep a live connection renegotiating over its own data channel.
 *
 * @param {object} pc the RTCPeerConnection
 * @param {{
 *   send: (message: object) => void,
 *   polite?: boolean,
 *   onError?: (err: Error) => void,
 * }} options
 *   `polite` decides who backs down if both sides offer at once. The guest is
 *   polite; the host is not.
 * @returns {{handle: (message: object) => Promise<boolean>, stop: () => void}}
 */
export function createNegotiator(pc, options) {
  const { send, polite = false, onError = () => {} } = options;

  // True from the moment we start making an offer until it is applied, which
  // is the window in which an incoming offer would collide with ours.
  let makingOffer = false;

  const onNegotiationNeeded = async () => {
    try {
      makingOffer = true;
      // No argument: the browser works out what changed since last time.
      await pc.setLocalDescription();
      send({ type: RTC_ENVELOPE, signal: pc.localDescription });
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      makingOffer = false;
    }
  };

  pc.addEventListener('negotiationneeded', onNegotiationNeeded);

  /**
   * Feed an incoming message in. Returns true if it was consumed, so the
   * caller knows not to hand it to the room.
   */
  const handle = async (message) => {
    if (!isNegotiationMessage(message)) return false;

    const { signal } = message;

    try {
      const offerCollision =
        signal.type === 'offer' && (makingOffer || pc.signalingState !== 'stable');

      if (offerCollision && !polite) {
        // We are the impolite side: ignore theirs and let ours stand.
        return true;
      }

      if (offerCollision) {
        // Polite: drop our own offer and take theirs.
        await pc.setLocalDescription({ type: 'rollback' });
      }

      await pc.setRemoteDescription(signal);

      if (signal.type === 'offer') {
        await pc.setLocalDescription();
        send({ type: RTC_ENVELOPE, signal: pc.localDescription });
      }
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }

    return true;
  };

  const stop = () => {
    pc.removeEventListener?.('negotiationneeded', onNegotiationNeeded);
  };

  return { handle, stop };
}

/**
 * Watch for an incoming media track and hand it over once.
 *
 * The guest side of screen sharing: a track appears without the guest doing
 * anything, because the host started sharing.
 *
 * @param {object} pc
 * @param {(stream: object) => void} onStream
 */
export function onRemoteStream(pc, onStream) {
  const handler = (event) => {
    const stream = event.streams?.[0];
    if (stream) onStream(stream);
  };

  pc.addEventListener('track', handler);
  return () => pc.removeEventListener?.('track', handler);
}
