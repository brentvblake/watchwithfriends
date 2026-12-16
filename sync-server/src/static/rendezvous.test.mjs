//
// Tests for joining through the relay.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_ROOM_ID_LEN, joinViaRelay, relayUrl, validRoomId } from './rendezvous.js';

/** A socket that records what was sent and can be fed messages. */
function fakeSocket() {
  const listeners = new Map();
  const sent = [];

  return {
    sent,
    closed: false,
    send(text) {
      sent.push(JSON.parse(text));
    },
    close() {
      this.closed = true;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async deliver(message) {
      for (const fn of listeners.get('message') ?? []) {
        await fn({ data: JSON.stringify(message) });
      }
    },
    fire(type) {
      for (const fn of listeners.get(type) ?? []) fn({});
    },
  };
}

/** A peer that records how it was driven. */
function fakePeerFactory() {
  const made = [];
  const factory = async (peerId, polite) => {
    const peer = {
      peerId,
      polite,
      accepted: null,
      answered: null,
      makeOffer: async () => ({ type: 'offer', sdp: `offer-for-${peerId}` }),
      acceptOffer: async (signal) => {
        peer.accepted = signal;
        return { type: 'answer', sdp: `answer-for-${peerId}` };
      },
      acceptAnswer: async (signal) => {
        peer.answered = signal;
      },
    };
    made.push(peer);
    return peer;
  };
  factory.made = made;
  return factory;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

/* ------------------------------------------------------------ room names */

test('a sensible room name is accepted', () => {
  for (const good of ['a', 'friday-night', 'movie_night_2', 'x'.repeat(MAX_ROOM_ID_LEN)]) {
    assert.equal(validRoomId(good), true, `${good} should be fine`);
  }
});

test('an awkward room name is refused', () => {
  for (const bad of ['', 'has spaces', 'slash/es', 'x'.repeat(MAX_ROOM_ID_LEN + 1), null, 7]) {
    assert.equal(validRoomId(bad), false, `${bad} should be refused`);
  }
});

/* ------------------------------------------------------------------ urls */

test('an https relay becomes a wss url', () => {
  assert.equal(
    relayUrl('https://relay.example.workers.dev', 'friday-night'),
    'wss://relay.example.workers.dev/r/friday-night',
  );
});

test('a local http relay becomes a ws url', () => {
  assert.equal(relayUrl('http://127.0.0.1:9000', 'test'), 'ws://127.0.0.1:9000/r/test');
});

test('trailing slashes and spaces are tolerated', () => {
  // People paste these out of a browser bar.
  assert.equal(
    relayUrl('  https://relay.example.workers.dev///  ', 'test'),
    'wss://relay.example.workers.dev/r/test',
  );
});

test('a relay address that is not set, or not a websocket, is refused', () => {
  assert.throws(() => relayUrl('', 'test'), /No relay address/);
  assert.throws(() => relayUrl('   ', 'test'), /No relay address/);
  assert.throws(() => relayUrl('ftp://example.com', 'test'), /https:\/\/ or wss:\/\//);
});

test('a bad room name is caught before connecting', () => {
  assert.throws(() => relayUrl('https://relay.example', 'has spaces'), /characters/);
});

/* --------------------------------------------------------------- joining */

test('the first in waits rather than offering', () => {
  // Offering to an empty room would be offering to nobody.
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();
  const statuses = [];

  joinViaRelay({
    relay: 'https://r.example',
    room: 'movie-night',
    createPeer,
    open: () => socket,
    onStatus: (t) => statuses.push(t),
  });

  return socket.deliver({ type: 'hello', peer_id: 'me', peers: [] }).then(() => {
    assert.deepEqual(socket.sent, []);
    assert.equal(createPeer.made.length, 0);
    assert.match(statuses.at(-1), /open/);
  });
});

test('whoever arrives later makes the offer', async () => {
  // This is what removes the glare problem rather than resolving it.
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();

  joinViaRelay({ relay: 'https://r.example', room: 'm', createPeer, open: () => socket });

  await socket.deliver({ type: 'hello', peer_id: 'me', peers: ['them'] });
  await settle();

  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].type, 'offer');
  assert.equal(socket.sent[0].to, 'them');
  assert.equal(socket.sent[0].signal.sdp, 'offer-for-them');
});

test('arriving to a crowd offers to each of them', async () => {
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();

  joinViaRelay({ relay: 'https://r.example', room: 'm', createPeer, open: () => socket });
  await socket.deliver({ type: 'hello', peer_id: 'me', peers: ['a', 'b', 'c'] });
  await settle();

  assert.deepEqual(
    socket.sent.map((m) => m.to),
    ['a', 'b', 'c'],
  );
});

test('somebody arriving after us is left to make their own offer', async () => {
  // If both sides offered, the handshakes would collide.
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();

  joinViaRelay({ relay: 'https://r.example', room: 'm', createPeer, open: () => socket });
  await socket.deliver({ type: 'hello', peer_id: 'me', peers: [] });
  await socket.deliver({ type: 'peer-joined', peer_id: 'them' });
  await settle();

  assert.deepEqual(socket.sent, [], 'the one already here must not offer');
});

test('an incoming offer is answered to its sender', async () => {
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();

  joinViaRelay({ relay: 'https://r.example', room: 'm', createPeer, open: () => socket });
  await socket.deliver({ type: 'hello', peer_id: 'me', peers: [] });
  await socket.deliver({
    type: 'offer',
    from: 'them',
    signal: { type: 'offer', sdp: 'theirs' },
  });
  await settle();

  assert.equal(socket.sent[0].type, 'answer');
  assert.equal(socket.sent[0].to, 'them');
  assert.equal(createPeer.made[0].accepted.sdp, 'theirs');
  assert.equal(createPeer.made[0].polite, true, 'the answerer is the polite side');
});

test('an answer completes the connection we started', async () => {
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();

  joinViaRelay({ relay: 'https://r.example', room: 'm', createPeer, open: () => socket });
  await socket.deliver({ type: 'hello', peer_id: 'me', peers: ['them'] });
  await settle();
  await socket.deliver({
    type: 'answer',
    from: 'them',
    signal: { type: 'answer', sdp: 'theirs' },
  });
  await settle();

  assert.equal(createPeer.made[0].answered.sdp, 'theirs');
});

test('an answer from a stranger is ignored rather than crashing', async () => {
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();
  const errors = [];

  joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer,
    open: () => socket,
    onError: (e) => errors.push(e),
  });

  await socket.deliver({ type: 'hello', peer_id: 'me', peers: [] });
  await socket.deliver({ type: 'answer', from: 'nobody', signal: { sdp: 'x' } });
  await settle();

  assert.deepEqual(errors, []);
});

test('a peer leaving is forgotten', async () => {
  const socket = fakeSocket();
  const createPeer = fakePeerFactory();

  const session = joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer,
    open: () => socket,
  });

  await socket.deliver({ type: 'hello', peer_id: 'me', peers: ['them'] });
  await settle();
  assert.equal(session.peers.size, 1);

  await socket.deliver({ type: 'peer-left', peer_id: 'them' });
  assert.equal(session.peers.size, 0);
});

test('a full room is reported, not swallowed', async () => {
  const socket = fakeSocket();
  const errors = [];

  joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => socket,
    onError: (e) => errors.push(e),
  });

  await socket.deliver({ type: 'error', message: 'that room is full' });

  assert.match(errors[0].message, /full/);
});

test('an unreachable relay says what to do instead', async () => {
  const socket = fakeSocket();
  const errors = [];

  joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => socket,
    onError: (e) => errors.push(e),
  });

  socket.fire('error');

  assert.match(errors[0].message, /code instead/);
});

test('rubbish from the relay is ignored', async () => {
  const socket = fakeSocket();
  const errors = [];

  joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => socket,
    onError: (e) => errors.push(e),
  });

  for (const fn of [() => socket.send, () => {}]) fn();
  await socket.deliver({ type: 'nonsense' });

  assert.deepEqual(errors, []);
});

test('closing stops the session quietly', async () => {
  const socket = fakeSocket();
  const statuses = [];

  const session = joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => socket,
    onStatus: (t) => statuses.push(t),
  });

  session.close();
  socket.fire('close');

  assert.equal(socket.closed, true);
  assert.ok(!statuses.some((t) => /Lost the relay/.test(t)), 'a deliberate close is not a loss');
});

/* ---------------------------------------------------------- reconnecting */

import { RECONNECT_MAX_MS, RECONNECT_MIN_MS, reconnectDelay } from './rendezvous.js';

test('the wait doubles and then levels off', () => {
  const fixed = () => 0; // no jitter, to see the shape

  assert.equal(reconnectDelay(1, fixed), RECONNECT_MIN_MS);
  assert.equal(reconnectDelay(2, fixed), RECONNECT_MIN_MS * 2);
  assert.equal(reconnectDelay(3, fixed), RECONNECT_MIN_MS * 4);
  assert.equal(reconnectDelay(50, fixed), RECONNECT_MAX_MS, 'it must not grow forever');
});

test('the wait is jittered so two people do not retry in lockstep', () => {
  // Both ends of a dropped call reconnect at the same instant otherwise.
  const low = reconnectDelay(3, () => 0);
  const high = reconnectDelay(3, () => 1);

  assert.ok(high > low, 'jitter should spread attempts out');
  assert.ok(high <= low * 1.25 + 1, 'but not by much');
});

test('a dropped relay is retried', async () => {
  const sockets = [];
  const waits = [];
  const statuses = [];

  joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => {
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    onStatus: (t) => statuses.push(t),
    schedule: (fn, delay) => {
      waits.push(delay);
      fn(); // run it immediately so the test does not sleep
    },
  });

  assert.equal(sockets.length, 1);

  sockets[0].fire('close');

  assert.equal(sockets.length, 2, 'it should have opened a new socket');
  assert.ok(waits[0] >= RECONNECT_MIN_MS);
  assert.ok(statuses.some((t) => /Trying again/.test(t)));
});

test('a deliberate close is not retried', async () => {
  const sockets = [];

  const session = joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => {
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    schedule: (fn) => fn(),
  });

  session.close();
  sockets[0].fire('close');

  assert.equal(sockets.length, 1, 'closing means closing');
});

test('reconnecting does not open a second connection to the same friend', async () => {
  // Their peer id only changes if they reconnected too. Offering again would
  // leave two connections to one person.
  const sockets = [];
  const createPeer = fakePeerFactory();

  joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer,
    open: () => {
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    schedule: (fn) => fn(),
  });

  await sockets[0].deliver({ type: 'hello', peer_id: 'me', peers: ['them'] });
  await settle();
  assert.equal(createPeer.made.length, 1);

  sockets[0].fire('close');
  await sockets[1].deliver({ type: 'hello', peer_id: 'me-again', peers: ['them'] });
  await settle();

  assert.equal(createPeer.made.length, 1, 'the existing connection should be kept');
});

test('a friend who reconnects under a new id is offered a connection', async () => {
  const sockets = [];
  const createPeer = fakePeerFactory();

  const session = joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer,
    open: () => {
      const s = fakeSocket();
      sockets.push(s);
      return s;
    },
    schedule: (fn) => fn(),
  });

  await sockets[0].deliver({ type: 'hello', peer_id: 'me', peers: ['them-old'] });
  await settle();

  // Their connection died, so it is dropped, and they come back as someone new.
  session.dropPeer('them-old');
  sockets[0].fire('close');
  await sockets[1].deliver({ type: 'hello', peer_id: 'me', peers: ['them-new'] });
  await settle();

  assert.equal(createPeer.made.length, 2);
  assert.equal(createPeer.made[1].peerId, 'them-new');
});

test('a peer can be dropped when its connection dies', () => {
  const socket = fakeSocket();
  const session = joinViaRelay({
    relay: 'https://r.example',
    room: 'm',
    createPeer: fakePeerFactory(),
    open: () => socket,
    schedule: (fn) => fn(),
  });

  session.peers.set('them', {});
  session.dropPeer('them');

  assert.equal(session.peers.size, 0);
});
