//
// Tests for the ported room state machine.
//
// Ported case for case from the Rust tests in `sync-server/src/room.rs` and
// `protocol.rs`, which are the specification. Where a test here has no Rust
// counterpart it is marked; where a Rust test does not apply (locking,
// Arc identity) it is noted at the bottom.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_NAME,
  MAX_CHAT_LEN,
  MAX_NAME_LEN,
  RATE_MAX,
  RATE_MIN,
  Room,
  emptyState,
  handleClientMessage,
  sanitizeChat,
  sanitizeName,
  validRoomId,
} from './room-state.js';

/**
 * A room that records everything it emits, with a clock the test drives.
 * Stands in for the Rust tests' `broadcast::Receiver`.
 */
function newRoom(id = 'test') {
  const emitted = [];
  let clock = 1_700_000_000_000;

  const room = new Room(id, {
    emit: (msg) => emitted.push(msg),
    now: () => clock,
  });

  return {
    room,
    emitted,
    /** Messages of one type, in order. */
    ofType: (type) => emitted.filter((m) => m.type === type),
    /** The most recent message of a type. */
    last: (type) => emitted.filter((m) => m.type === type).at(-1),
    /** Move the clock on, as the Rust tests did with a sleep. */
    advance: (ms) => {
      clock += ms;
    },
    get clock() {
      return clock;
    },
  };
}

// --- starting state ------------------------------------------------------

test('a new room starts empty and paused', () => {
  const { room } = newRoom();
  const state = room.snapshot();

  assert.equal(state.video_id, null);
  assert.equal(state.playing, false);
  assert.equal(state.position, 0);
  assert.equal(state.rate, 1.0);
  assert.deepEqual(room.memberList(), []);
  assert.equal(room.host(), null);
});

test('emptyState matches the Rust RoomState default', () => {
  assert.deepEqual(emptyState(), {
    video_id: null,
    playing: false,
    position: 0,
    rate: 1.0,
    updated_at: 0,
  });
});

test('a snapshot cannot be used to mutate the room', () => {
  // No Rust counterpart: Rust returns an owned clone, JavaScript would hand
  // out a live reference if `snapshot` were written carelessly.
  const { room } = newRoom();
  const snap = room.snapshot();
  snap.position = 999;

  assert.equal(room.snapshot().position, 0);
});

// --- playback commands ---------------------------------------------------

test('play sets playing and position', () => {
  const { room, last } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 42.5 });

  const state = room.snapshot();
  assert.equal(state.playing, true);
  assert.equal(state.position, 42.5);
  assert.ok(state.updated_at > 0, 'play must stamp the clock');

  assert.equal(last('sync').origin, 'peer-a', 'the sync names who caused it');
});

test('pause keeps position but stops playback', () => {
  const { room } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 10 });
  room.apply('peer-a', { kind: 'pause', position: 17.25 });

  const state = room.snapshot();
  assert.equal(state.playing, false);
  assert.equal(state.position, 17.25);
});

test('seek preserves play state', () => {
  const { room } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 5 });
  room.apply('peer-a', { kind: 'seek', position: 90 });
  assert.equal(room.snapshot().playing, true, 'a seek must not pause');
  assert.equal(room.snapshot().position, 90);

  room.apply('peer-a', { kind: 'pause', position: 90 });
  room.apply('peer-a', { kind: 'seek', position: 12 });
  assert.equal(room.snapshot().playing, false, 'a seek must not start playback');
  assert.equal(room.snapshot().position, 12);
});

test('load rewinds and pauses', () => {
  const { room } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 500 });
  room.apply('peer-a', { kind: 'load', video_id: 'dQw4w9WgXcQ' });

  const state = room.snapshot();
  assert.equal(state.video_id, 'dQw4w9WgXcQ');
  assert.equal(state.position, 0, 'a new video starts at zero');
  assert.equal(state.playing, false, 'a new video starts paused');
});

test('negative positions are clamped to zero', () => {
  const { room } = newRoom();

  for (const command of [
    { kind: 'play', position: -5 },
    { kind: 'pause', position: -1 },
    { kind: 'seek', position: -99 },
  ]) {
    room.apply('peer-a', command);
    assert.equal(
      room.snapshot().position,
      0,
      'a negative position must never reach the clients',
    );
  }
});

test('rate is clamped to the supported range', () => {
  const { room } = newRoom();

  room.apply('peer-a', { kind: 'rate', rate: 99 });
  assert.equal(room.snapshot().rate, RATE_MAX, 'rate must cap at 2.0');

  room.apply('peer-a', { kind: 'rate', rate: 0 });
  assert.equal(room.snapshot().rate, RATE_MIN, 'rate must floor at 0.25');

  room.apply('peer-a', { kind: 'rate', rate: 1.5 });
  assert.equal(room.snapshot().rate, 1.5, 'a valid rate passes through');
});

test('a rate change does not move the playhead', () => {
  const { room } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 33 });
  room.apply('peer-b', { kind: 'rate', rate: 2.0 });

  const state = room.snapshot();
  assert.equal(state.position, 33, 'changing speed must not seek');
  assert.equal(state.playing, true, 'changing speed must not pause');
});

test('updated_at advances so clients can project the timeline', () => {
  const { room, advance } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 0 });
  const first = room.snapshot().updated_at;

  advance(5);
  room.apply('peer-a', { kind: 'seek', position: 1 });

  assert.ok(
    room.snapshot().updated_at > first,
    'each command must re-stamp updated_at, or the drift maths breaks',
  );
});

test('an unknown command is ignored rather than guessed at', () => {
  // No Rust counterpart: serde rejects these before they reach `apply`, so the
  // port has to reject them itself.
  const { room, ofType } = newRoom();

  room.apply('peer-a', { kind: 'self-destruct' });
  room.apply('peer-a', {});

  assert.deepEqual(room.snapshot(), emptyState(), 'state must be untouched');
  assert.equal(ofType('sync').length, 0, 'and nothing should be broadcast');
});

test('a non-numeric position does not poison the state with NaN', () => {
  // No Rust counterpart: serde would refuse the message outright. JavaScript
  // will happily arithmetic its way to NaN, which then breaks every client.
  const { room } = newRoom();

  room.apply('peer-a', { kind: 'play', position: 'banana' });

  assert.equal(room.snapshot().position, 0);
});

// --- members -------------------------------------------------------------

test('members are tracked and announced', () => {
  const { room, ofType } = newRoom();

  room.addMember('id-1', 'Brent');
  assert.equal(ofType('members').at(-1).members.length, 1);

  room.addMember('id-2', 'Friend');
  assert.equal(room.memberList().length, 2);

  room.removeMember('id-1');
  const left = room.memberList();
  assert.equal(left.length, 1);
  assert.equal(left[0].name, 'Friend');
});

test('removing an unknown member is silent', () => {
  const { room, ofType } = newRoom();

  room.addMember('id-1', 'Brent');
  const before = ofType('members').length;

  room.removeMember('never-joined');

  assert.equal(ofType('members').length, before, 'a no-op must not spam the room');
});

test('rejoining under a new name replaces the old entry', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Brent');
  room.addMember('id-1', 'Brent (phone)');

  const members = room.memberList();
  assert.equal(members.length, 1, 'same peer id must not appear twice');
  assert.equal(members[0].name, 'Brent (phone)');
});

test('the member list is sorted case-insensitively', () => {
  const { room } = newRoom();

  room.addMember('1', 'zoe');
  room.addMember('2', 'Brent');
  room.addMember('3', 'alice');

  assert.deepEqual(
    room.memberList().map((m) => m.name),
    ['alice', 'Brent', 'zoe'],
  );
});

test('arrival order is not exposed to clients', () => {
  // Matches the Rust `#[serde(skip)]` on `Member::seq`.
  const { room } = newRoom();
  room.addMember('id-1', 'Brent');

  assert.deepEqual(Object.keys(room.memberList()[0]).sort(), ['id', 'name']);
});

// --- host role -----------------------------------------------------------

test('creating a room makes you the host', () => {
  const { room } = newRoom();
  assert.equal(room.host(), null, 'an empty room has no host');

  room.addMember('id-1', 'Brent');
  assert.equal(room.host(), 'id-1');
});

test('joining an existing room does not take the host role', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Brent');
  room.addMember('id-2', 'Friend');

  assert.equal(room.host(), 'id-1', 'the founder stays host while present');
});

test('the host role passes on when the host leaves', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Host');
  room.addMember('id-2', 'Second');
  room.addMember('id-3', 'Third');

  room.removeMember('id-1');

  assert.equal(
    room.host(),
    'id-2',
    'the role goes to whoever has been here longest, not at random',
  );
});

test('a guest leaving does not disturb the host', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Host');
  room.addMember('id-2', 'Guest');
  room.removeMember('id-2');

  assert.equal(room.host(), 'id-1');
});

test('the last peer leaving clears the host', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Host');
  room.removeMember('id-1');

  assert.equal(room.host(), null);
  assert.ok(room.isEmpty());
});

test('renaming yourself does not cost you the host role', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Host');
  room.addMember('id-2', 'Guest');
  room.addMember('id-1', 'Host (phone)');

  assert.equal(room.host(), 'id-1', 'a rename must not look like leaving and returning');
});

test('a rename keeps arrival order intact', () => {
  const { room } = newRoom();

  room.addMember('id-1', 'Host');
  room.addMember('id-2', 'Second');
  room.addMember('id-3', 'Third');

  room.addMember('id-2', 'Second renamed');

  // A third member is needed for this to prove anything: with only one peer
  // left, it inherits the room whatever its arrival order says.
  room.removeMember('id-1');
  assert.equal(
    room.host(),
    'id-2',
    'a rename must not send you to the back of the queue',
  );
});

test('the host is announced with the member list', () => {
  const { room, last } = newRoom();

  room.addMember('id-1', 'Host');

  assert.equal(last('members').host, 'id-1');
});

test('a handover is announced', () => {
  const { room, last } = newRoom();

  room.addMember('id-1', 'Host');
  room.addMember('id-2', 'Guest');
  room.removeMember('id-1');

  assert.equal(last('members').host, 'id-2');
  assert.equal(last('members').members.length, 1);
});

// --- chat ----------------------------------------------------------------

test('chat reaches the room named after its sender', () => {
  // Regression: this used to send the peer id, so the chat showed a raw UUID
  // instead of whoever said it.
  const { room, last } = newRoom();
  room.addMember('peer-uuid-1', 'Brent');

  room.chat('peer-uuid-1', 'starting in 5');

  assert.equal(last('chat').from, 'Brent', 'a UUID is no use to a reader');
  assert.equal(last('chat').text, 'starting in 5');
  assert.ok(last('chat').server_time > 0);
});

test('chat from an unknown peer is still readable', () => {
  const { room, last } = newRoom();

  room.chat('never-joined', 'hello');

  assert.equal(last('chat').from, 'Guest');
});

test('a renamed peer chats under the new name', () => {
  const { room, last } = newRoom();
  room.addMember('peer-1', 'Brent');
  room.addMember('peer-1', 'Brent (phone)');

  room.chat('peer-1', 'still me');

  assert.equal(last('chat').from, 'Brent (phone)');
});

test('chat is trimmed', () => {
  const { room, last } = newRoom();
  room.addMember('p', 'Brent');

  room.chat('p', '  ready?  ');

  assert.equal(last('chat').text, 'ready?');
});

test('empty chat is dropped', () => {
  const { room, ofType } = newRoom();
  room.addMember('p', 'Brent');

  room.chat('p', '   ');
  room.chat('p', '');

  assert.equal(ofType('chat').length, 0);
});

test('overlong chat is truncated', () => {
  const { room, last } = newRoom();
  room.addMember('p', 'Brent');

  room.chat('p', 'x'.repeat(900));

  assert.equal([...last('chat').text].length, MAX_CHAT_LEN);
});

// --- sanitising ----------------------------------------------------------

test('a blank name becomes Guest', () => {
  assert.equal(sanitizeName('   '), DEFAULT_NAME);
  assert.equal(sanitizeName(''), DEFAULT_NAME);
  assert.equal(sanitizeName(null), DEFAULT_NAME);
  assert.equal(sanitizeName(undefined), DEFAULT_NAME);
});

test('an overlong name is truncated', () => {
  assert.equal([...sanitizeName('x'.repeat(100))].length, MAX_NAME_LEN);
});

test('names are counted in characters, not bytes', () => {
  // No Rust counterpart worth porting: Rust used `chars().take(24)`, so this
  // pins the same behaviour for astral-plane characters, where a naive
  // `slice` would cut a surrogate pair in half and produce broken text.
  const emoji = '👋'.repeat(40);
  const capped = sanitizeName(emoji);

  assert.equal([...capped].length, MAX_NAME_LEN);
  assert.ok(!capped.includes('�'), 'must not split a surrogate pair');
});

test('chat is counted in characters too', () => {
  const capped = sanitizeChat('🎬'.repeat(600));

  assert.equal([...capped].length, MAX_CHAT_LEN);
  assert.ok(!capped.includes('�'));
});

test('room ids must be boring', () => {
  for (const good of ['a', 'friday-night', 'movie_night_2', 'x'.repeat(32)]) {
    assert.equal(validRoomId(good), true, `${good} should be accepted`);
  }

  for (const bad of ['', 'has spaces', 'slash/es', 'dot.dot', 'x'.repeat(33), null, 42]) {
    assert.equal(validRoomId(bad), false, `${bad} should be rejected`);
  }
});

// --- message dispatch ----------------------------------------------------

test('a join is answered with a welcome describing the room', () => {
  const { room } = newRoom('friday-night');

  const { direct } = handleClientMessage(room, 'peer-1', { type: 'join', name: 'Brent' });

  assert.equal(direct.length, 1);
  const welcome = direct[0];
  assert.equal(welcome.type, 'welcome');
  assert.equal(welcome.room, 'friday-night');
  assert.equal(welcome.peer_id, 'peer-1');
  assert.equal(welcome.host, 'peer-1', 'the first peer in hosts the room');
  assert.equal(welcome.state.video_id, null);
  assert.ok(welcome.server_time > 0);
});

test('a second join from the same peer is a rename, not a new greeting', () => {
  const { room } = newRoom();

  handleClientMessage(room, 'peer-1', { type: 'join', name: 'Brent' });
  const { direct } = handleClientMessage(
    room,
    'peer-1',
    { type: 'join', name: 'Brent (phone)' },
    { joined: true },
  );

  assert.deepEqual(direct, [], 'a peer is greeted once');
  assert.equal(room.memberList()[0].name, 'Brent (phone)');
});

test('a guest is told who the host is', () => {
  const { room } = newRoom();

  handleClientMessage(room, 'host-1', { type: 'join', name: 'Host' });
  const { direct } = handleClientMessage(room, 'guest-1', { type: 'join', name: 'Guest' });

  assert.equal(direct[0].host, 'host-1');
  assert.notEqual(direct[0].host, direct[0].peer_id);
});

test('a command is applied and broadcast', () => {
  const { room, last } = newRoom();

  handleClientMessage(room, 'peer-1', { type: 'command', kind: 'play', position: 42 });

  assert.equal(room.snapshot().playing, true);
  assert.equal(last('sync').state.position, 42);
  assert.equal(last('sync').origin, 'peer-1');
});

test('commands arrive flat, matching what app.js sends', () => {
  // Regression guard, ported from the Rust `commands_are_flat_not_nested`.
  // The client once nested the command under a `command` key and every
  // playback action was silently dropped.
  const { room, ofType } = newRoom();

  handleClientMessage(room, 'peer-1', {
    type: 'command',
    command: { kind: 'play', position: 5 },
  });

  assert.equal(ofType('sync').length, 0, 'a nested command must not be understood');
  assert.equal(room.snapshot().playing, false);

  handleClientMessage(room, 'peer-1', { type: 'command', kind: 'play', position: 5 });
  assert.equal(room.snapshot().playing, true, 'the flat shape is the one that works');
});

test('a ping is answered privately, not broadcast', () => {
  const { room, ofType } = newRoom();

  const { direct } = handleClientMessage(room, 'peer-1', {
    type: 'ping',
    client_time: 1234,
  });

  assert.equal(direct.length, 1);
  assert.equal(direct[0].type, 'pong');
  assert.equal(direct[0].client_time, 1234, 'the stamp must come back untouched');
  assert.ok(direct[0].server_time > 0);

  assert.equal(
    ofType('pong').length,
    0,
    'a pong reaching the room would corrupt everyone else’s clock estimate',
  );
});

test('a leave is reported to the caller', () => {
  const { room } = newRoom();

  const { left } = handleClientMessage(room, 'peer-1', { type: 'leave' });

  assert.equal(left, true);
});

test('malformed messages are ignored', () => {
  const { room, emitted } = newRoom();

  for (const junk of [
    { type: 'not-a-real-message' },
    { kind: 'play' },
    {},
    null,
    undefined,
    'a string',
    42,
  ]) {
    const result = handleClientMessage(room, 'peer-1', junk);
    assert.equal(result.left, false);
  }

  assert.deepEqual(emitted, [], 'nothing malformed should reach the room');
  assert.deepEqual(room.snapshot(), emptyState());
});

// --- the whole thing together --------------------------------------------

test('a late joiner is handed the state in progress', () => {
  const { room } = newRoom();

  handleClientMessage(room, 'host-1', { type: 'join', name: 'Host' });
  handleClientMessage(room, 'host-1', {
    type: 'command',
    kind: 'load',
    video_id: 'abc123',
  });
  handleClientMessage(room, 'host-1', {
    type: 'command',
    kind: 'play',
    position: 300,
  });

  const { direct } = handleClientMessage(room, 'late-1', { type: 'join', name: 'Late' });

  const welcome = direct[0];
  assert.equal(welcome.state.video_id, 'abc123');
  assert.equal(welcome.state.playing, true);
  assert.equal(welcome.state.position, 300);
  assert.ok(
    welcome.state.updated_at > 0,
    'without updated_at the late peer cannot work out where to seek',
  );
});

test('the room survives its host leaving and keeps playing', () => {
  const { room, last } = newRoom();

  handleClientMessage(room, 'host-1', { type: 'join', name: 'Host' });
  handleClientMessage(room, 'guest-1', { type: 'join', name: 'Guest' });
  handleClientMessage(room, 'host-1', {
    type: 'command',
    kind: 'play',
    position: 90,
  });

  room.removeMember('host-1');
  assert.equal(last('members').host, 'guest-1');

  // The new host can still drive playback.
  handleClientMessage(room, 'guest-1', {
    type: 'command',
    kind: 'pause',
    position: 95,
  });
  assert.equal(room.snapshot().position, 95);
  assert.equal(room.snapshot().playing, false);
});

// -------------------------------------------------------------------------
// Rust tests with no counterpart here, and why:
//
//   manager_reuses_a_room_for_the_same_id   - RoomManager is a server concern;
//   manager_keeps_rooms_separate              in the peer-to-peer model the
//   manager_lists_rooms_sorted                host's page owns exactly one room.
//   the_manager_discards_idle_rooms
//   a_room_with_an_open_socket_is_not_idle  - no sockets to count.
//   now_millis_looks_like_a_unix_timestamp  - the clock is injected here.
//   every_subscriber_sees_each_command      - one `emit` callback, not a
//                                             broadcast channel with N readers.
// -------------------------------------------------------------------------
