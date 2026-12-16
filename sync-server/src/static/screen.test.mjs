//
// Tests for screen capture and renegotiation.
//
// The browser APIs are faked. That covers the decisions - what is asked for,
// what the encoder is told, what happens when a capture is silent or refused,
// and how renegotiation travels over the data channel - but not whether a real
// encoder keeps up, which needs a real machine.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CaptureError,
  DEFAULT_QUALITY,
  QUALITY,
  applyQuality,
  audioAdvice,
  canCapture,
  captureScreen,
  describeShortfall,
  hasAudio,
  readOutboundStats,
  requiredUplinkMbps,
  stopCapture,
} from './screen.js';

import {
  RTC_ENVELOPE,
  createNegotiator,
  isNegotiationMessage,
  onRemoteStream,
} from './negotiation.js';

/* --------------------------------------------------------------- fakes */

function fakeTrack(kind = 'video', settings = null) {
  return {
    kind,
    contentHint: '',
    stopped: false,
    stop() {
      this.stopped = true;
    },
    getSettings: () => settings ?? {},
  };
}

/** A stream whose video track reports a real captured size. */
function sizedStream(width, height) {
  const track = fakeTrack('video', { width, height });
  return {
    getTracks: () => [track],
    getVideoTracks: () => [track],
    getAudioTracks: () => [],
  };
}

function fakeStream({ video = 1, audio = 0 } = {}) {
  const tracks = [
    ...Array.from({ length: video }, () => fakeTrack('video')),
    ...Array.from({ length: audio }, () => fakeTrack('audio')),
  ];
  return {
    tracks,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
  };
}

/** Records the constraints it was asked for. */
function fakeMediaDevices({ stream, reject } = {}) {
  const calls = [];
  return {
    calls,
    async getDisplayMedia(constraints) {
      calls.push(constraints);
      if (reject) throw reject;
      return stream ?? fakeStream();
    },
  };
}

function fakeSender({ encodings } = {}) {
  let params = { encodings };
  return {
    getParameters: () => ({ ...params, encodings: params.encodings }),
    async setParameters(next) {
      params = next;
    },
    get applied() {
      return params;
    },
  };
}

/** Enough of RTCPeerConnection for renegotiation. */
function fakeNegotiatingPc({ signalingState = 'stable' } = {}) {
  const listeners = new Map();

  const pc = {
    signalingState,
    localDescription: null,
    remoteDescription: null,
    rolledBack: false,
    setLocalCalls: 0,

    async setLocalDescription(description) {
      pc.setLocalCalls += 1;
      if (description?.type === 'rollback') {
        pc.rolledBack = true;
        pc.signalingState = 'stable';
        return;
      }
      // Mirrors the real thing: with no argument the browser decides.
      pc.localDescription = description ?? { type: 'offer', sdp: 'v=0\r\nlocal\r\n' };
    },
    async setRemoteDescription(description) {
      pc.remoteDescription = description;
      pc.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const fns = listeners.get(type) ?? [];
      const i = fns.indexOf(fn);
      if (i >= 0) fns.splice(i, 1);
    },
    fire(type, event = {}) {
      return Promise.all((listeners.get(type) ?? []).map((fn) => fn(event)));
    },
  };

  return pc;
}

/* ------------------------------------------------------------- capture */

test('capture is refused where the browser will not allow it', async () => {
  // This is what an insecure origin looks like: no getDisplayMedia at all.
  assert.equal(canCapture(undefined), false);
  assert.equal(canCapture({}), false);
  assert.equal(canCapture({ getDisplayMedia: () => {} }), true);

  await assert.rejects(() => captureScreen({ mediaDevices: {} }), {
    name: 'CaptureError',
    message: /localhost/,
  });
});

test('capture asks for bounds, not exact sizes', async () => {
  // An exact size makes the browser refuse when a window does not match it.
  const devices = fakeMediaDevices();
  await captureScreen({ mediaDevices: devices, quality: 'high' });

  const [constraints] = devices.calls;
  assert.deepEqual(constraints.video.width, { max: QUALITY.high.width });
  assert.deepEqual(constraints.video.frameRate, { max: QUALITY.high.framerate });
  assert.equal(constraints.audio, true, 'audio must be requested to get tab audio');
});

test('capture hints that this is moving video', async () => {
  const stream = fakeStream({ video: 1 });
  await captureScreen({ mediaDevices: fakeMediaDevices({ stream }) });

  assert.equal(
    stream.getVideoTracks()[0].contentHint,
    'motion',
    'the encoder should favour framerate over per-frame detail',
  );
});

test('an unknown quality falls back rather than breaking', async () => {
  const devices = fakeMediaDevices();
  await captureScreen({ mediaDevices: devices, quality: 'ludicrous' });

  assert.deepEqual(devices.calls[0].video.width, { max: QUALITY[DEFAULT_QUALITY].width });
});

test('cancelling the picker is not reported as a failure', async () => {
  const refusal = Object.assign(new Error('denied'), { name: 'NotAllowedError' });

  await assert.rejects(
    () => captureScreen({ mediaDevices: fakeMediaDevices({ reject: refusal }) }),
    { name: 'CaptureError', message: /cancelled/i },
  );
});

test('a real capture failure is reported with its cause', async () => {
  const broken = Object.assign(new Error('no capture device'), { name: 'NotFoundError' });

  await assert.rejects(
    () => captureScreen({ mediaDevices: fakeMediaDevices({ reject: broken }) }),
    { name: 'CaptureError', message: /no capture device/ },
  );
});


/* ----------------------------------------------- resolutions above 1080p */

test('1440p and 4K are offered, because WebRTC can carry them', () => {
  // 1080p was never a technical ceiling, only where the presets stopped.
  assert.equal(QUALITY.sharp.label, '1440p60');
  assert.equal(QUALITY.sharp.height, 1440);
  assert.equal(QUALITY.sharp30.height, 1440);
  assert.equal(QUALITY.ultra.height, 2160);
});

test('bitrate rises with resolution and framerate', () => {
  assert.ok(QUALITY.ultra.maxBitrate > QUALITY.sharp.maxBitrate);
  assert.ok(QUALITY.sharp.maxBitrate > QUALITY.sharp30.maxBitrate);
  assert.ok(QUALITY.sharp30.maxBitrate > QUALITY.high.maxBitrate);
  assert.ok(QUALITY.high.maxBitrate > QUALITY.medium.maxBitrate);
  assert.ok(QUALITY.medium.maxBitrate > QUALITY.low.maxBitrate);
});

test('a higher preset is actually applied to the encoder', () => {
  // The point of adding them: the ceiling has to reach the sender.
  const sender = fakeSender({ encodings: [{}] });
  return applyQuality(sender, 'sharp').then(() => {
    assert.equal(sender.applied.encodings[0].maxBitrate, QUALITY.sharp.maxBitrate);
    assert.equal(sender.applied.encodings[0].maxFramerate, 60);
  });
});

test('1440p is requested as a bound, not an exact size', () => {
  const devices = fakeMediaDevices();
  return captureScreen({ mediaDevices: devices, quality: 'sharp' }).then(() => {
    assert.deepEqual(devices.calls[0].video.width, { max: 2560 });
    assert.deepEqual(devices.calls[0].video.height, { max: 1440 });
  });
});

test('the demanding presets are flagged as such', () => {
  assert.equal(QUALITY.ultra.demanding, true);
  assert.equal(QUALITY.sharp.demanding, true);
  assert.equal(QUALITY.medium.demanding, undefined);
});

test('each preset states what it needs upstream', () => {
  // Upload is what actually decides whether a setting is realistic, so the
  // figure has to be available to put in the picker.
  assert.ok(requiredUplinkMbps('sharp') > requiredUplinkMbps('high'));
  assert.ok(requiredUplinkMbps('ultra') > requiredUplinkMbps('sharp'));

  // With headroom, since running a link at exactly its capacity stalls.
  assert.ok(
    requiredUplinkMbps('medium') > QUALITY.medium.maxBitrate / 1_000_000,
    'the estimate should allow some headroom',
  );
});

test('an unknown preset falls back rather than returning nonsense', () => {
  assert.equal(requiredUplinkMbps('ludicrous'), requiredUplinkMbps(DEFAULT_QUALITY));
});

/* ----------------------------------------------------------- shortfall */

test('asking for more than the screen has is explained', () => {
  // Otherwise the picker looks broken: you choose 1440p, nothing changes, and
  // there is nothing to tell you the monitor is 1080p.
  const note = describeShortfall(sizedStream(1920, 1080), 'sharp');

  assert.match(note, /1920x1080/);
  assert.match(note, /1440p60/);
  assert.match(note, /will not change it/);
});

test('a capture that matched the request says nothing', () => {
  assert.equal(describeShortfall(sizedStream(2560, 1440), 'sharp'), null);
  assert.equal(describeShortfall(sizedStream(1920, 1080), 'medium'), null);
});

test('a capture larger than the request is not a shortfall', () => {
  assert.equal(describeShortfall(sizedStream(3840, 2160), 'medium'), null);
});

test('a narrow window is judged on height, not width', () => {
  // A shared window is rarely 16:9, and its width says little about the
  // detail being sent.
  assert.equal(describeShortfall(sizedStream(1100, 1440), 'sharp'), null);
});

test('a track that reports no size is not guessed at', () => {
  const stream = sizedStream(undefined, undefined);
  assert.equal(describeShortfall(stream, 'sharp'), null);

  const bare = { getVideoTracks: () => [{ kind: 'video' }], getTracks: () => [] };
  assert.equal(describeShortfall(bare, 'sharp'), null);
});

/* --------------------------------------------------------------- audio */

test('a silent capture is detected', () => {
  assert.equal(hasAudio(fakeStream({ audio: 0 })), false);
  assert.equal(hasAudio(fakeStream({ audio: 1 })), true);
});

test('silent audio on Linux explains the real limitation', () => {
  // Chrome cannot capture system audio on Linux at all, so this is not
  // something the person did wrong and the advice has to say so.
  const advice = audioAdvice(fakeStream({ audio: 0 }), 'Linux x86_64');

  assert.match(advice, /Linux/);
  assert.match(advice, /tab/, 'sharing a tab is the workaround that does work');
});

test('silent audio elsewhere suggests the checkbox', () => {
  const advice = audioAdvice(fakeStream({ audio: 0 }), 'Win32');

  assert.match(advice, /Share audio/);
  assert.doesNotMatch(advice, /Linux/);
});

test('no advice is given when audio is present', () => {
  assert.equal(audioAdvice(fakeStream({ audio: 1 }), 'Linux'), null);
});

/* ------------------------------------------------------------- encoder */

test('the encoder is lifted above the cautious default', async () => {
  const sender = fakeSender({ encodings: [{}] });

  const preset = await applyQuality(sender, 'high');

  assert.equal(sender.applied.encodings[0].maxBitrate, QUALITY.high.maxBitrate);
  assert.equal(sender.applied.encodings[0].maxFramerate, 60);
  assert.equal(preset.label, '1080p60');
  assert.ok(
    QUALITY.high.maxBitrate > 2_500_000,
    'the point is to beat the ~2.5 Mbps default',
  );
});

test('a sender with no encodings yet still gets configured', async () => {
  // Before negotiation a sender can report no encodings at all; assuming one
  // exists would throw.
  for (const encodings of [undefined, []]) {
    const sender = fakeSender({ encodings });
    await applyQuality(sender, 'medium');

    assert.equal(sender.applied.encodings[0].maxBitrate, QUALITY.medium.maxBitrate);
  }
});

test('framerate is preserved over resolution under pressure', async () => {
  const sender = fakeSender({ encodings: [{}] });
  await applyQuality(sender);

  assert.equal(sender.applied.degradationPreference, 'maintain-framerate');
});

test('every preset is coherent', () => {
  for (const [name, preset] of Object.entries(QUALITY)) {
    assert.ok(preset.maxBitrate > 0, `${name} needs a bitrate`);
    assert.ok(preset.framerate > 0, `${name} needs a framerate`);
    assert.ok(preset.label, `${name} needs a label for the UI`);
  }

  assert.ok(
    QUALITY.high.maxBitrate > QUALITY.medium.maxBitrate,
    'presets should be ordered',
  );
  assert.ok(QUALITY.medium.maxBitrate > QUALITY.low.maxBitrate);
});

/* ------------------------------------------------------------ stopping */

test('stopping a capture releases every track', () => {
  // Otherwise the browser keeps saying "sharing your screen", which people
  // reasonably find alarming.
  const stream = fakeStream({ video: 1, audio: 1 });

  stopCapture(stream);

  assert.ok(stream.getTracks().every((t) => t.stopped));
});

test('stopping nothing is harmless', () => {
  assert.doesNotThrow(() => stopCapture(null));
  assert.doesNotThrow(() => stopCapture(undefined));
});

/* ---------------------------------------------------------------- stats */

test('outbound stats describe what is actually being sent', async () => {
  const pc = {
    async getStats() {
      return {
        forEach(fn) {
          fn({ type: 'outbound-rtp', kind: 'audio', frameWidth: 0 });
          fn({
            type: 'outbound-rtp',
            kind: 'video',
            frameWidth: 1920,
            frameHeight: 1080,
            framesPerSecond: 58,
            qualityLimitationReason: 'bandwidth',
          });
        },
      };
    },
  };

  assert.deepEqual(await readOutboundStats(pc), {
    width: 1920,
    height: 1080,
    framesPerSecond: 58,
    qualityLimitation: 'bandwidth',
  });
});

test('missing stats are reported as absent, not as zeroes', async () => {
  assert.equal(await readOutboundStats({}), null);
  assert.equal(
    await readOutboundStats({ async getStats() { return { forEach() {} }; } }),
    null,
  );
});

/* ------------------------------------------------------- renegotiation */

test('negotiation messages are recognised and nothing else is', () => {
  assert.equal(isNegotiationMessage({ type: RTC_ENVELOPE, signal: { type: 'offer' } }), true);
  assert.equal(isNegotiationMessage({ type: 'sync', state: {} }), false);
  assert.equal(isNegotiationMessage({ type: RTC_ENVELOPE }), false);
  assert.equal(isNegotiationMessage(null), false);
});

test('adding a track offers over the data channel, not by pasting codes', async () => {
  // The whole point: starting a screen share must not make people swap codes
  // again.
  const pc = fakeNegotiatingPc();
  const sent = [];
  createNegotiator(pc, { send: (m) => sent.push(m) });

  await pc.fire('negotiationneeded');

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, RTC_ENVELOPE);
  assert.equal(sent[0].signal.type, 'offer');
});

test('an incoming offer is answered automatically', async () => {
  const pc = fakeNegotiatingPc();
  const sent = [];
  const { handle } = createNegotiator(pc, { send: (m) => sent.push(m), polite: true });

  const consumed = await handle({
    type: RTC_ENVELOPE,
    signal: { type: 'offer', sdp: 'v=0\r\nremote\r\n' },
  });

  assert.equal(consumed, true, 'the room must not see connection traffic');
  assert.equal(pc.remoteDescription.sdp, 'v=0\r\nremote\r\n');
  assert.equal(sent.at(-1).signal.type, 'offer', 'the fake answers with its local description');
});

test('an incoming answer completes the exchange without replying', async () => {
  const pc = fakeNegotiatingPc();
  const sent = [];
  const { handle } = createNegotiator(pc, { send: (m) => sent.push(m) });

  await handle({ type: RTC_ENVELOPE, signal: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' } });

  assert.equal(pc.remoteDescription.type, 'answer');
  assert.deepEqual(sent, [], 'an answer ends the exchange');
});

test('room messages pass straight through', async () => {
  const pc = fakeNegotiatingPc();
  const { handle } = createNegotiator(pc, { send: () => {} });

  assert.equal(await handle({ type: 'sync', state: {} }), false);
  assert.equal(await handle({ type: 'chat', text: 'hi' }), false);
});

test('the impolite side keeps its own offer when both collide', async () => {
  // Only the host shares today so this cannot happen, but it will the moment
  // guest-to-host sharing is added, and glare is miserable to debug later.
  const pc = fakeNegotiatingPc({ signalingState: 'have-local-offer' });
  const sent = [];
  const { handle } = createNegotiator(pc, { send: (m) => sent.push(m), polite: false });

  await handle({ type: RTC_ENVELOPE, signal: { type: 'offer', sdp: 'v=0\r\ntheirs\r\n' } });

  assert.equal(pc.remoteDescription, null, 'theirs should be ignored');
  assert.equal(pc.rolledBack, false);
});

test('the polite side backs down when both collide', async () => {
  const pc = fakeNegotiatingPc({ signalingState: 'have-local-offer' });
  const { handle } = createNegotiator(pc, { send: () => {}, polite: true });

  await handle({ type: RTC_ENVELOPE, signal: { type: 'offer', sdp: 'v=0\r\ntheirs\r\n' } });

  assert.equal(pc.rolledBack, true, 'it should drop its own offer');
  assert.equal(pc.remoteDescription.sdp, 'v=0\r\ntheirs\r\n');
});

test('a negotiation failure is reported, not thrown into the void', async () => {
  const pc = fakeNegotiatingPc();
  pc.setRemoteDescription = async () => {
    throw new Error('bad sdp');
  };

  const errors = [];
  const { handle } = createNegotiator(pc, {
    send: () => {},
    onError: (err) => errors.push(err),
  });

  const consumed = await handle({ type: RTC_ENVELOPE, signal: { type: 'answer', sdp: 'x' } });

  assert.equal(consumed, true);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /bad sdp/);
});

test('negotiation can be stopped', async () => {
  const pc = fakeNegotiatingPc();
  const sent = [];
  const { stop } = createNegotiator(pc, { send: (m) => sent.push(m) });

  stop();
  await pc.fire('negotiationneeded');

  assert.deepEqual(sent, []);
});

test('the guest receives the shared stream without asking', async () => {
  const pc = fakeNegotiatingPc();
  const received = [];
  onRemoteStream(pc, (stream) => received.push(stream));

  const stream = fakeStream();
  await pc.fire('track', { streams: [stream] });

  assert.deepEqual(received, [stream]);
});

test('a track with no stream is ignored', async () => {
  const pc = fakeNegotiatingPc();
  const received = [];
  onRemoteStream(pc, (stream) => received.push(stream));

  await pc.fire('track', { streams: [] });
  await pc.fire('track', {});

  assert.deepEqual(received, []);
});

/* ------------------------------------------------------- audio sources */

import { captureAudioSource, listAudioSources, preferredAudioSource } from './screen.js';

const devices = (list) => ({
  enumerateDevices: async () => list,
  getUserMedia: async (constraints) => ({ constraints, getAudioTracks: () => [{}] }),
});

test('audio inputs are listed', async () => {
  const sources = await listAudioSources(
    devices([
      { kind: 'audioinput', deviceId: 'a', label: 'Built-in Microphone' },
      { kind: 'videoinput', deviceId: 'v', label: 'Webcam' },
      { kind: 'audiooutput', deviceId: 'o', label: 'Speakers' },
    ]),
  );

  assert.equal(sources.length, 1);
  assert.equal(sources[0].label, 'Built-in Microphone');
});

test('a monitor device is recognised as system audio', async () => {
  // On Linux this is the only way to share what the speakers are playing;
  // getDisplayMedia cannot do it there at all.
  const sources = await listAudioSources(
    devices([
      { kind: 'audioinput', deviceId: 'm', label: 'Monitor of Built-in Audio Analogue Stereo' },
      { kind: 'audioinput', deviceId: 'w', label: 'Stereo Mix (Realtek)' },
      { kind: 'audioinput', deviceId: 'mic', label: 'Headset Microphone' },
    ]),
  );

  assert.equal(sources[0].isSystemAudio, true, 'a PipeWire monitor');
  assert.equal(sources[1].isSystemAudio, true, 'the Windows equivalent');
  assert.equal(sources[2].isSystemAudio, false, 'an ordinary microphone');
});

test('system audio is the one offered first', async () => {
  const sources = await listAudioSources(
    devices([
      { kind: 'audioinput', deviceId: 'mic', label: 'Microphone' },
      { kind: 'audioinput', deviceId: 'mon', label: 'Monitor of Speakers' },
    ]),
  );

  assert.equal(preferredAudioSource(sources).deviceId, 'mon');
  assert.equal(preferredAudioSource([]), null);
});

test('an unlabelled device is still offered', async () => {
  // Labels need microphone permission; hiding the device until then would
  // leave an empty list with no explanation.
  const sources = await listAudioSources(
    devices([{ kind: 'audioinput', deviceId: 'x', label: '' }]),
  );

  assert.equal(sources[0].label, 'Audio input 1');
});

test('no device support is an empty list, not an error', async () => {
  assert.deepEqual(await listAudioSources(undefined), []);
  assert.deepEqual(await listAudioSources({}), []);
  assert.deepEqual(
    await listAudioSources({ enumerateDevices: async () => { throw new Error('denied'); } }),
    [],
  );
});

test('capturing a source turns off voice processing', async () => {
  // Echo cancellation and noise suppression are for speech; they mangle
  // music and film soundtracks.
  const media = devices([]);
  const stream = await captureAudioSource('mon', media);

  assert.equal(stream.constraints.audio.deviceId.exact, 'mon');
  assert.equal(stream.constraints.audio.echoCancellation, false);
  assert.equal(stream.constraints.audio.noiseSuppression, false);
  assert.equal(stream.constraints.audio.autoGainControl, false);
});

test('a refused audio source does not stop the share', async () => {
  const media = {
    enumerateDevices: async () => [],
    getUserMedia: async () => {
      throw new Error('refused');
    },
  };

  assert.equal(await captureAudioSource('x', media), null);
  assert.equal(await captureAudioSource(null, media), null);
});
