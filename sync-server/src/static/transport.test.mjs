//
// Tests for the transports, the connection codes and the peer handshake.
//
// Real WebRTC cannot run here, so `RTCPeerConnection` and data channels are
// faked. That covers the wiring - who gets which message, what the codes look
// like, how failures are reported - but NOT ICE or NAT traversal, which only
// two real machines on different networks can test.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ANSWER,
  BadCodeError,
  CODE_PREFIX,
  OFFER,
  decodeSignal,
  encodeSignal,
  expectKind,
} from './handshake.js';

import {
  LOCAL_PEER,
  LocalTransport,
  PeerTransport,
  RoomServer,
  WebSocketTransport,
  attachGuestChannel,
} from './transport.js';

import {
  CHANNEL_LABEL,
  acceptAnswer,
  acceptOffer,
  createOffer,
  waitForIceGathering,
  watchConnection,
} from './peer.js';

/* --------------------------------------------------------------- fakes */

/** A data channel that records what was sent and can be fed messages. */
function fakeChannel({ readyState = 'open' } = {}) {
  const listeners = new Map();
  const sent = [];

  return {
    readyState,
    sent,
    closed: false,
    send(data) {
      if (this.readyState !== 'open') throw new Error('channel is not open');
      sent.push(JSON.parse(data));
    },
    close() {
      this.closed = true;
      this.readyState = 'closed';
      (listeners.get('close') ?? []).forEach((fn) => fn({}));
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
    /** Pretend the far end sent something. */
    receive(message) {
      (listeners.get('message') ?? []).forEach((fn) =>
        fn({ data: JSON.stringify(message) }),
      );
    },
    /** Pretend the far end sent rubbish. */
    receiveRaw(data) {
      (listeners.get('message') ?? []).forEach((fn) => fn({ data }));
    },
    fail() {
      (listeners.get('error') ?? []).forEach((fn) => fn({}));
    },
  };
}

/**
 * A WebSocket-shaped fake.
 *
 * Deliberately separate from `fakeChannel`: a WebSocket reports `readyState`
 * as a number and a data channel as a string, and conflating them hides real
 * bugs in the guards that check it.
 */
function fakeSocket({ readyState = 1 } = {}) {
  const channel = fakeChannel();
  channel.readyState = readyState;
  // The data-channel fake refuses to send unless readyState is 'open'.
  channel.send = (data) => channel.sent.push(JSON.parse(data));
  return channel;
}

/** Enough of RTCPeerConnection to drive the handshake. */
function fakePeerConnection({ gathering = 'complete' } = {}) {
  const listeners = new Map();

  const pc = {
    iceGatheringState: gathering,
    connectionState: 'new',
    localDescription: null,
    remoteDescription: null,
    channels: [],

    createDataChannel(label, options) {
      const channel = fakeChannel();
      channel.label = label;
      channel.options = options;
      pc.channels.push(channel);
      return channel;
    },
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\nfake-offer\r\n' };
    },
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\nfake-answer\r\n' };
    },
    async setLocalDescription(description) {
      // Mirrors the real thing: the local description gains candidates.
      pc.localDescription = {
        type: description.type,
        sdp: `${description.sdp}a=candidate:1 1 udp 1 1.2.3.4 1234 typ host\r\n`,
      };
    },
    async setRemoteDescription(description) {
      pc.remoteDescription = description;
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
    /** Drive a state change, as the browser would. */
    setConnectionState(state) {
      pc.connectionState = state;
      (listeners.get('connectionstatechange') ?? []).forEach((fn) => fn({}));
    },
    finishGathering() {
      pc.iceGatheringState = 'complete';
      (listeners.get('icegatheringstatechange') ?? []).forEach((fn) => fn({}));
    },
    deliverChannel(channel) {
      (listeners.get('datachannel') ?? []).forEach((fn) => fn({ channel }));
    },
  };

  return pc;
}

/** Let queued microtasks run, since LocalTransport defers delivery. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/* ------------------------------------------------------ connection codes */

test('a signal survives a round trip', async () => {
  const sdp = 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\na=ice-ufrag:abcd\r\n';
  const code = await encodeSignal({ type: OFFER, sdp });

  assert.ok(code.startsWith(CODE_PREFIX));
  assert.deepEqual(await decodeSignal(code), { type: OFFER, sdp });
});

test('an answer round trips too', async () => {
  const code = await encodeSignal({ type: ANSWER, sdp: 'v=0\r\nanswer\r\n' });
  const back = await decodeSignal(code);

  assert.equal(back.type, ANSWER);
});

test('a code is much shorter than the SDP it carries', async () => {
  // The whole point: an SDP is too long to paste comfortably.
  const sdp = `v=0\r\n${'a=candidate:1 1 udp 2113937151 192.168.1.42 54321 typ host\r\n'.repeat(12)}`;
  const code = await encodeSignal({ type: OFFER, sdp });

  assert.ok(
    code.length < sdp.length / 2,
    `expected real compression, got ${code.length} from ${sdp.length}`,
  );
});

test('whitespace from a chat window is tolerated', async () => {
  // Chat clients wrap long strings and people select trailing spaces.
  const code = await encodeSignal({ type: OFFER, sdp: 'v=0\r\nfake\r\n' });
  const mangled = `  ${code.slice(0, 20)}\n  ${code.slice(20)}  \n`;

  assert.deepEqual(await decodeSignal(mangled), await decodeSignal(code));
});

test('a code that is not ours is refused by name', async () => {
  await assert.rejects(() => decodeSignal('https://example.com/not-a-code'), {
    name: 'BadCodeError',
    message: /wwf1:/,
  });
});

test('an empty paste asks for the code', async () => {
  for (const empty of ['', '   ', null, undefined]) {
    await assert.rejects(() => decodeSignal(empty), { name: 'BadCodeError' });
  }
});

test('a truncated code says it is incomplete', async () => {
  // By far the most common failure: chat clipped the end, or a double-click
  // selected only part of it.
  const code = await encodeSignal({ type: OFFER, sdp: 'v=0\r\n'.repeat(40) });
  const truncated = code.slice(0, Math.floor(code.length / 2));

  await assert.rejects(() => decodeSignal(truncated), {
    name: 'BadCodeError',
    message: /damaged or incomplete|damaged/,
  });
});

test('a prefix with nothing after it is refused', async () => {
  await assert.rejects(() => decodeSignal(CODE_PREFIX), {
    name: 'BadCodeError',
    message: /empty/,
  });
});

test('encoding refuses a signal that is not an offer or answer', async () => {
  await assert.rejects(() => encodeSignal({ type: 'pranswer', sdp: 'x' }), BadCodeError);
  await assert.rejects(() => encodeSignal({ type: OFFER, sdp: '' }), BadCodeError);
  await assert.rejects(() => encodeSignal(null), BadCodeError);
});

test('pasting your own code back is explained, not just rejected', async () => {
  // Easy mistake: the host pastes the code it just sent out.
  const offer = { type: OFFER, sdp: 'v=0\r\n' };

  assert.throws(() => expectKind(offer, ANSWER), {
    name: 'BadCodeError',
    message: /the code you sent out/,
  });
});

test('pasting an answer into the wrong window is explained', () => {
  assert.throws(() => expectKind({ type: ANSWER, sdp: 'x' }, OFFER), {
    name: 'BadCodeError',
    message: /reply code/,
  });
});

test('the right kind passes through unchanged', () => {
  const signal = { type: ANSWER, sdp: 'x' };
  assert.equal(expectKind(signal, ANSWER), signal);
});

/* ------------------------------------------------------------ room server */

test('the host joining its own room makes it host', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);

  const seen = [];
  local.onMessage((msg) => seen.push(msg));
  local.send({ type: 'join', name: 'Brent' });
  await flush();

  const welcome = seen.find((m) => m.type === 'welcome');
  assert.equal(welcome.peer_id, LOCAL_PEER);
  assert.equal(welcome.host, LOCAL_PEER);
  assert.equal(welcome.room, 'movie-night');
});

test('a guest on a data channel joins the host’s room', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });

  const welcome = channel.sent.find((m) => m.type === 'welcome');
  assert.equal(welcome.peer_id, 'guest-1');
  assert.equal(welcome.host, LOCAL_PEER, 'the host keeps the role');
  assert.deepEqual(
    server.room.memberList().map((m) => m.name),
    ['Guest', 'Host'],
  );
});

test('a guest’s command reaches the host’s player', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  const seen = [];
  local.onMessage((msg) => seen.push(msg));
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });
  await flush();
  seen.length = 0;

  channel.receive({ type: 'command', kind: 'play', position: 42 });
  await flush();

  const sync = seen.find((m) => m.type === 'sync');
  assert.equal(sync.state.position, 42, 'the host must follow a guest’s command');
  assert.equal(sync.origin, 'guest-1');
});

test('a sync reaches every guest', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const one = fakeChannel();
  const two = fakeChannel();
  attachGuestChannel(server, 'guest-1', one);
  attachGuestChannel(server, 'guest-2', two);
  one.receive({ type: 'join', name: 'One' });
  two.receive({ type: 'join', name: 'Two' });
  one.sent.length = 0;
  two.sent.length = 0;

  local.send({ type: 'command', kind: 'play', position: 10 });
  await flush();

  assert.equal(one.sent.filter((m) => m.type === 'sync').length, 1);
  assert.equal(two.sent.filter((m) => m.type === 'sync').length, 1);
});

test('a pong goes only to the peer that asked', async () => {
  // The bug this guards against is subtle: a pong reaching the whole room
  // would give everybody else a clock estimate measured from someone else's
  // round trip, quietly ruining the sync for all of them.
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  const seen = [];
  local.onMessage((msg) => seen.push(msg));
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const one = fakeChannel();
  const two = fakeChannel();
  attachGuestChannel(server, 'guest-1', one);
  attachGuestChannel(server, 'guest-2', two);
  one.receive({ type: 'join', name: 'One' });
  two.receive({ type: 'join', name: 'Two' });
  one.sent.length = 0;
  two.sent.length = 0;
  seen.length = 0;

  one.receive({ type: 'ping', client_time: 1234 });
  await flush();

  assert.equal(one.sent.filter((m) => m.type === 'pong').length, 1);
  assert.equal(two.sent.filter((m) => m.type === 'pong').length, 0);
  assert.equal(seen.filter((m) => m.type === 'pong').length, 0);
});

test('the host’s own ping is answered only to the host', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  const seen = [];
  local.onMessage((msg) => seen.push(msg));
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });
  channel.sent.length = 0;

  local.send({ type: 'ping', client_time: 99 });
  await flush();

  assert.equal(seen.filter((m) => m.type === 'pong').length, 1);
  assert.equal(channel.sent.filter((m) => m.type === 'pong').length, 0);
});

test('a guest that disconnects leaves the member list', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });
  assert.equal(server.room.memberList().length, 2);

  channel.close();

  assert.equal(server.room.memberList().length, 1);
  assert.deepEqual(
    server.room.memberList().map((m) => m.name),
    ['Host'],
  );
});

test('a channel error also detaches the guest', async () => {
  const server = new RoomServer('movie-night');
  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });
  assert.equal(server.room.memberList().length, 1);

  channel.fail();

  assert.equal(server.room.memberList().length, 0);
});

test('a guest leaving politely is removed', () => {
  const server = new RoomServer('movie-night');
  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });

  channel.receive({ type: 'leave' });

  assert.equal(server.room.memberList().length, 0);
});

test('rubbish on the channel is ignored, not trusted', () => {
  const server = new RoomServer('movie-night');
  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });
  channel.sent.length = 0;

  channel.receiveRaw('{ not json');
  channel.receiveRaw('null');
  channel.receive({ type: 'nonsense' });

  assert.equal(server.room.memberList().length, 1, 'the guest should still be here');
  assert.deepEqual(channel.sent, [], 'and nothing should have been answered');
});

test('the room survives the host closing its own tab', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  local.send({ type: 'join', name: 'Host' });
  await flush();

  const channel = fakeChannel();
  attachGuestChannel(server, 'guest-1', channel);
  channel.receive({ type: 'join', name: 'Guest' });
  channel.sent.length = 0;

  local.close();

  const members = channel.sent.find((m) => m.type === 'members');
  assert.equal(members.host, 'guest-1', 'the role should pass to the guest');
});

test('sending after close is refused rather than throwing', async () => {
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);
  local.close();

  assert.equal(local.send({ type: 'join', name: 'Late' }), false);
  await flush();
  assert.equal(server.room.memberList().length, 0);
});

test('local delivery is asynchronous, like the network transports', async () => {
  // If the host's messages arrived re-entrantly inside `send`, bugs caused by
  // that ordering would appear only on the host's machine and never on a
  // guest's, which is the worst possible way to find them.
  const server = new RoomServer('movie-night');
  const local = new LocalTransport(server);

  const seen = [];
  local.onMessage((msg) => seen.push(msg));
  local.send({ type: 'join', name: 'Host' });

  assert.deepEqual(seen, [], 'nothing should arrive before the stack unwinds');
  await flush();
  assert.ok(seen.length > 0, 'and it should arrive once it does');
});

/* -------------------------------------------------------- peer transport */

test('a peer transport sends and receives JSON', () => {
  const channel = fakeChannel();
  const transport = new PeerTransport(channel);

  const seen = [];
  transport.onMessage((msg) => seen.push(msg));

  transport.send({ type: 'join', name: 'Guest' });
  assert.deepEqual(channel.sent, [{ type: 'join', name: 'Guest' }]);

  channel.receive({ type: 'welcome', peer_id: 'guest-1' });
  assert.equal(seen[0].peer_id, 'guest-1');
});

test('a peer transport will not send down a closed channel', () => {
  const channel = fakeChannel({ readyState: 'connecting' });
  const transport = new PeerTransport(channel);

  assert.equal(transport.send({ type: 'ping', client_time: 1 }), false);
  assert.deepEqual(channel.sent, []);
});

test('a peer transport ignores rubbish from the far end', () => {
  const channel = fakeChannel();
  const transport = new PeerTransport(channel);

  const seen = [];
  transport.onMessage((msg) => seen.push(msg));
  channel.receiveRaw('<html>captive portal</html>');

  assert.deepEqual(seen, []);
});

/* ------------------------------------------------------------- handshake */

test('the host produces an offer carrying its candidates', async () => {
  const pc = fakePeerConnection();
  const { channel, signal, iceComplete } = await createOffer({
    createConnection: () => pc,
  });

  assert.equal(channel.label, CHANNEL_LABEL);
  assert.equal(channel.options.ordered, true, 'commands must not arrive out of order');
  assert.equal(signal.type, 'offer');
  assert.match(signal.sdp, /a=candidate/, 'the code must carry the candidates');
  assert.equal(iceComplete, true);
});

test('the guest answers and receives the channel', async () => {
  const pc = fakePeerConnection();
  let received = null;

  const { signal } = await acceptOffer(
    { type: 'offer', sdp: 'v=0\r\nfrom-host\r\n' },
    { createConnection: () => pc, onChannel: (c) => (received = c) },
  );

  assert.equal(signal.type, 'answer');
  assert.match(signal.sdp, /a=candidate/);
  assert.equal(pc.remoteDescription.sdp, 'v=0\r\nfrom-host\r\n');

  // The host creates the channel, so it arrives at the guest.
  const channel = fakeChannel();
  pc.deliverChannel(channel);
  assert.equal(received, channel);
});

test('the host completes the connection with the answer', async () => {
  const pc = fakePeerConnection();
  await acceptAnswer(pc, { type: 'answer', sdp: 'v=0\r\nfrom-guest\r\n' });

  assert.equal(pc.remoteDescription.sdp, 'v=0\r\nfrom-guest\r\n');
});

test('ICE gathering resolves when it completes', async () => {
  const pc = fakePeerConnection({ gathering: 'gathering' });
  const waiting = waitForIceGathering(pc, { timeoutMs: 1000 });

  pc.finishGathering();

  assert.deepEqual(await waiting, { complete: true });
});

test('ICE gathering gives up rather than hanging the UI', async () => {
  // Some networks produce a candidate that never completes. Waiting forever
  // would leave the person staring at a spinner with no code to copy.
  const pc = fakePeerConnection({ gathering: 'gathering' });

  const result = await waitForIceGathering(pc, { timeoutMs: 5 });

  assert.deepEqual(result, { complete: false }, 'it must resolve, not hang');
});

test('ICE gathering already complete resolves at once', async () => {
  const pc = fakePeerConnection({ gathering: 'complete' });
  assert.deepEqual(await waitForIceGathering(pc), { complete: true });
});

test('a code can be made from a real handshake and read back', async () => {
  // The whole flow end to end, bar the actual network.
  const hostPc = fakePeerConnection();
  const guestPc = fakePeerConnection();

  const host = await createOffer({ createConnection: () => hostPc });
  const offerCode = await encodeSignal(host.signal);

  const offer = expectKind(await decodeSignal(offerCode), OFFER);
  const guest = await acceptOffer(offer, { createConnection: () => guestPc });
  const answerCode = await encodeSignal(guest.signal);

  const answer = expectKind(await decodeSignal(answerCode), ANSWER);
  await acceptAnswer(host.pc, answer);

  assert.equal(hostPc.remoteDescription.type, 'answer');
  assert.equal(guestPc.remoteDescription.type, 'offer');
});

/* ---------------------------------------------------- connection status */

test('a failed connection explains the real cause', async () => {
  // With no TURN relay this is the honest failure, and the person needs to
  // know it is their networks and not the app.
  const pc = fakePeerConnection();
  const reports = [];
  watchConnection(pc, (status) => reports.push(status));

  pc.setConnectionState('failed');

  const last = reports.at(-1);
  assert.equal(last.fatal, true);
  assert.match(last.text, /forward a port/);
});

test('a dropped connection is not reported as fatal', async () => {
  // `disconnected` often recovers on its own; telling the person to give up
  // would be wrong.
  const pc = fakePeerConnection();
  const reports = [];
  watchConnection(pc, (status) => reports.push(status));

  pc.setConnectionState('disconnected');

  assert.equal(reports.at(-1).fatal, false);
});

test('connection progress is reported as it happens', () => {
  const pc = fakePeerConnection();
  const reports = [];
  watchConnection(pc, (status) => reports.push(status));

  pc.setConnectionState('connecting');
  pc.setConnectionState('connected');

  assert.deepEqual(
    reports.map((r) => r.state),
    ['connecting', 'connected'],
  );
  assert.equal(reports.at(-1).fatal, false);
});

test('watching can be stopped', () => {
  const pc = fakePeerConnection();
  const reports = [];
  const stop = watchConnection(pc, (status) => reports.push(status));

  stop();
  pc.setConnectionState('connected');

  assert.deepEqual(reports, []);
});

/* ------------------------------------------------------ websocket transport */

test('the websocket transport still carries the protocol', () => {
  const socket = fakeSocket({ readyState: 1 });
  const transport = new WebSocketTransport('ws://example/ws/test', {
    open: () => socket,
  });

  const seen = [];
  transport.onMessage((msg) => seen.push(msg));

  transport.send({ type: 'join', name: 'Brent' });
  assert.deepEqual(socket.sent, [{ type: 'join', name: 'Brent' }]);

  socket.receive({ type: 'welcome', peer_id: 'p1' });
  assert.equal(seen[0].peer_id, 'p1');
});

test('the websocket transport will not send before it is open', () => {
  const socket = fakeSocket({ readyState: 0 });
  const transport = new WebSocketTransport('ws://example/ws/test', {
    open: () => socket,
  });

  assert.equal(transport.send({ type: 'ping', client_time: 1 }), false);
});

/* --------------------------------------------------------- interception */

test('connection traffic never reaches the host’s room', async () => {
  // Renegotiation travels over the same channel as room messages. If it leaked
  // through, the room would quietly ignore it and screen sharing would never
  // negotiate.
  const server = new RoomServer('movie-night');
  const channel = fakeChannel();
  const intercepted = [];

  attachGuestChannel(server, 'guest-1', channel, {
    intercept: (msg) => {
      if (msg.type !== 'rtc') return false;
      intercepted.push(msg);
      return true;
    },
  });

  channel.receive({ type: 'join', name: 'Guest' });
  channel.receive({ type: 'rtc', signal: { type: 'offer', sdp: 'x' } });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(intercepted.length, 1);
  assert.equal(server.room.memberList().length, 1, 'the join should still apply');
});

test('connection traffic never reaches the guest’s UI', async () => {
  const channel = fakeChannel();
  const seen = [];
  const intercepted = [];

  const transport = new PeerTransport(channel, {
    intercept: (msg) => {
      if (msg.type !== 'rtc') return false;
      intercepted.push(msg);
      return true;
    },
  });
  transport.onMessage((msg) => seen.push(msg));

  channel.receive({ type: 'rtc', signal: { type: 'answer', sdp: 'x' } });
  channel.receive({ type: 'sync', state: { position: 1 } });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(intercepted.length, 1);
  assert.deepEqual(
    seen.map((m) => m.type),
    ['sync'],
  );
});
