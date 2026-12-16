/* =========================================================================
 * Watch Party - screen sharing
 *
 * The host captures a window and streams the pixels. Whatever the host can
 * play, the guest can watch - Stremio, a local file, anything - and there is
 * no timeline to keep in step, because the pixels *are* the sync.
 *
 * Quality is set deliberately rather than left to the defaults. WebRTC aims at
 * a conservative ~2.5 Mbps out of the box, which looks soft on moving video;
 * Discord's free tier caps at 720p30 by policy, not physics. Neither limit
 * applies here, so the only real ceiling is the host's upload.
 *
 * Audio is the awkward part, and it differs by platform:
 *
 *   Sharing a browser TAB captures that tab's audio on Windows and Linux
 *   alike. Sharing a whole screen or another application captures system audio
 *   on Windows, and *silence* on Linux - Chrome does not support it there.
 *
 * So the cross-platform answer, and the one the UI steers towards, is to play
 * the video in a tab and share that tab.
 *
 * `navigator.mediaDevices` is injected so this can be tested without a
 * browser.
 * ========================================================================= */

/** Quality presets. Bitrates are bits per second. */
export const QUALITY = {
  high: { label: '1080p60', width: 1920, height: 1080, framerate: 60, maxBitrate: 12_000_000 },
  medium: { label: '1080p30', width: 1920, height: 1080, framerate: 30, maxBitrate: 6_000_000 },
  low: { label: '720p30', width: 1280, height: 720, framerate: 30, maxBitrate: 2_500_000 },
};

export const DEFAULT_QUALITY = 'medium';

/** Raised when capture cannot start, with a message meant for the person. */
export class CaptureError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CaptureError';
  }
}

/**
 * Whether this browser can capture a screen at all.
 *
 * `navigator.mediaDevices` does not exist on an insecure origin, which is why
 * the app opens itself on `localhost` rather than a LAN address.
 */
export function canCapture(mediaDevices = globalThis.navigator?.mediaDevices) {
  return typeof mediaDevices?.getDisplayMedia === 'function';
}

/**
 * Ask for a window, screen or tab to share.
 *
 * @param {{quality?: string, mediaDevices?: object}} [options]
 * @returns {Promise<MediaStream>}
 */
export async function captureScreen(options = {}) {
  const mediaDevices = options.mediaDevices ?? globalThis.navigator?.mediaDevices;

  if (!canCapture(mediaDevices)) {
    throw new CaptureError(
      'This browser will not allow screen capture here. Open the app from ' +
        'the address it printed (localhost), not from an IP address.',
    );
  }

  const preset = QUALITY[options.quality ?? DEFAULT_QUALITY] ?? QUALITY[DEFAULT_QUALITY];

  let stream;
  try {
    stream = await mediaDevices.getDisplayMedia({
      video: {
        // Upper bounds, not demands: asking for an exact size makes the
        // browser refuse outright when a window does not match.
        width: { max: preset.width },
        height: { max: preset.height },
        frameRate: { max: preset.framerate },
      },
      // Only actually delivered when sharing a tab on Linux; see the note at
      // the top of this file.
      audio: true,
    });
  } catch (err) {
    // `NotAllowedError` is the person cancelling the picker, which is not an
    // error worth shouting about.
    if (err?.name === 'NotAllowedError') {
      throw new CaptureError('Screen sharing cancelled.');
    }
    throw new CaptureError(`Could not start screen sharing: ${err?.message ?? err}`);
  }

  for (const track of stream.getVideoTracks()) {
    // Tells the encoder to favour framerate over per-frame detail, which is
    // what video playback wants. 'detail' would be right for a slide deck.
    track.contentHint = 'motion';
  }

  return stream;
}

/** True when the captured stream carries audio the guest will actually hear. */
export function hasAudio(stream) {
  return stream.getAudioTracks().length > 0;
}

/**
 * Advice to show when a capture came back silent.
 *
 * Worth being specific: on Linux this is a browser limitation rather than
 * anything the person did wrong, and the fix is to share a tab instead.
 */
export function audioAdvice(stream, platform = globalThis.navigator?.platform ?? '') {
  if (hasAudio(stream)) return null;

  return /linux/i.test(platform)
    ? 'No sound is being shared. On Linux, Chrome can only capture audio from ' +
        'a browser tab - play the video in a tab and share that tab instead of ' +
        'a window.'
    : 'No sound is being shared. Tick "Share audio" in the picker, or share a ' +
        'browser tab instead of a window.';
}

/**
 * Raise the encoder's limits above WebRTC's cautious defaults.
 *
 * Called after the track is attached. The parameters a sender reports before
 * negotiation can be empty, so a missing encoding is created rather than
 * assumed.
 *
 * @param {object} sender an RTCRtpSender
 * @param {string} quality a key of QUALITY
 */
export async function applyQuality(sender, quality = DEFAULT_QUALITY) {
  const preset = QUALITY[quality] ?? QUALITY[DEFAULT_QUALITY];

  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  params.encodings[0].maxBitrate = preset.maxBitrate;
  params.encodings[0].maxFramerate = preset.framerate;

  // Drop resolution rather than framerate when the network tightens: a
  // slightly softer picture reads better than a stuttering one.
  params.degradationPreference = 'maintain-framerate';

  await sender.setParameters(params);
  return preset;
}

/**
 * Stop every track in a stream.
 *
 * Without this the browser keeps showing "sharing your screen" after the room
 * has moved on, which people reasonably find alarming.
 */
export function stopCapture(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/**
 * Report how the stream is actually doing, from the connection's own stats.
 *
 * Useful because "it looks bad" otherwise has no explanation, and the usual
 * cause - the host's upload - is invisible from the guest's end.
 */
export async function readOutboundStats(pc) {
  if (typeof pc.getStats !== 'function') return null;

  const report = await pc.getStats();
  let video = null;

  report.forEach((entry) => {
    if (entry.type === 'outbound-rtp' && entry.kind === 'video') video = entry;
  });

  if (!video) return null;

  return {
    width: video.frameWidth ?? null,
    height: video.frameHeight ?? null,
    framesPerSecond: video.framesPerSecond ?? null,
    // A rising count means the encoder is being asked for more than the
    // machine or the uplink can manage.
    qualityLimitation: video.qualityLimitationReason ?? 'none',
  };
}
