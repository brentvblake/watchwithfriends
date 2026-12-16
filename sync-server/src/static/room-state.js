/* =========================================================================
 * Watch Party - the room state machine
 *
 * A port of the Rust `Room` in `sync-server/src/room.rs`. In the peer-to-peer
 * model the host's browser owns the timeline, so this logic has to run here
 * rather than in a server process.
 *
 * It deliberately emits the *same* messages as the Rust version - same `type`
 * tags, same fields - so the UI in `app.js` cannot tell whether a message
 * arrived over a WebSocket or a WebRTC data channel. That is what makes the
 * transport swappable.
 *
 * Pure logic: no DOM, no network, and the clock is injectable. Behaves
 * identically on Linux and Windows.
 *
 * The Rust tests in `room.rs` and `protocol.rs` are the specification; the
 * tests in `room-state.test.mjs` are ported from them case for case.
 * ========================================================================= */

/** Longest display name kept; longer ones are truncated. */
export const MAX_NAME_LEN = 24;

/** Longest chat message relayed; longer ones are truncated. */
export const MAX_CHAT_LEN = 500;

/** Longest room id accepted. */
export const MAX_ROOM_ID_LEN = 32;

/** Supported playback rates. */
export const RATE_MIN = 0.25;
export const RATE_MAX = 2.0;

/** Shown when someone joins without giving a name. */
export const DEFAULT_NAME = 'Guest';

/** The state of a room with nothing loaded. */
export function emptyState() {
  return {
    video_id: null,
    playing: false,
    position: 0,
    rate: 1.0,
    updated_at: 0,
  };
}

/** Room ids go in URLs and are used as keys, so keep them boring. */
export function validRoomId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= MAX_ROOM_ID_LEN &&
    /^[A-Za-z0-9_-]+$/.test(id)
  );
}

/** Trim and cap a display name, falling back to `Guest`. */
export function sanitizeName(name) {
  const trimmed = String(name ?? '').trim();
  const capped = [...trimmed].slice(0, MAX_NAME_LEN).join('');
  return capped.length > 0 ? capped : DEFAULT_NAME;
}

/** Trim and cap a chat message. Returns `null` if nothing is left. */
export function sanitizeChat(text) {
  const trimmed = String(text ?? '').trim();
  const capped = [...trimmed].slice(0, MAX_CHAT_LEN).join('');
  return capped.length > 0 ? capped : null;
}

const clampPosition = (position) => Math.max(0, Number(position) || 0);
const clampRate = (rate) => Math.min(RATE_MAX, Math.max(RATE_MIN, Number(rate) || 0));

/**
 * One room: the shared timeline, who is in it, and who hosts it.
 *
 * Every state change produces a message via the `emit` callback, which stands
 * in for the Rust version's broadcast channel.
 */
export class Room {
  /**
   * @param {string} id
   * @param {{emit?: (msg: object) => void, now?: () => number}} [options]
   *   `now` is injectable so tests can control `updated_at` instead of
   *   sleeping, and so the host's clock can be swapped if it ever needs to be.
   */
  constructor(id, options = {}) {
    this.id = id;
    this._emit = options.emit ?? (() => {});
    this._now = options.now ?? (() => Date.now());

    this._state = emptyState();
    this._members = new Map();
    this._host = null;
    this._nextSeq = 0;
  }

  /** Current clock reading, in ms. The host's clock is the authority. */
  now() {
    return this._now();
  }

  /** A copy of the shared timeline, safe for the caller to keep. */
  snapshot() {
    return { ...this._state };
  }

  /** Peer id of the host, or null if the room is empty. */
  host() {
    return this._host;
  }

  /**
   * Members, sorted case-insensitively by name.
   *
   * Compares lowercased strings directly rather than with `localeCompare`, to
   * match the Rust ordering exactly.
   */
  memberList() {
    return [...this._members.values()]
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => {
        const left = a.name.toLowerCase();
        const right = b.name.toLowerCase();
        if (left < right) return -1;
        if (left > right) return 1;
        return 0;
      });
  }

  /** True once nobody is left. */
  isEmpty() {
    return this._members.size === 0;
  }

  /**
   * Add a peer, or rename one that is already here.
   *
   * The first arrival becomes host. A rename keeps the original arrival
   * order, so renaming yourself cannot cost you the host role.
   */
  addMember(id, name) {
    const existing = this._members.get(id);
    const seq = existing ? existing.seq : this._nextSeq++;

    this._members.set(id, { id, name: sanitizeName(name), seq });

    // Creating a room makes you its host.
    if (this._host === null) this._host = id;

    this._announceMembers();
  }

  /**
   * Remove a peer.
   *
   * If the host leaves, the role passes to whoever has been here longest, so
   * the room outlives its founder. Removing someone who was never here is
   * silent, so a no-op cannot spam the room.
   */
  removeMember(id) {
    if (!this._members.delete(id)) return;

    if (this._host === id) {
      let earliest = null;
      for (const member of this._members.values()) {
        if (earliest === null || member.seq < earliest.seq) earliest = member;
      }
      this._host = earliest ? earliest.id : null;
    }

    this._announceMembers();
  }

  /**
   * Apply a playback command and tell the room.
   *
   * `origin` is the peer that caused it, so a client can ignore the echo of
   * its own command.
   */
  apply(origin, command) {
    const now = this.now();
    const state = this._state;

    switch (command.kind) {
      case 'load':
        state.video_id = command.video_id;
        state.playing = false;
        state.position = 0;
        break;

      case 'play':
        state.playing = true;
        state.position = clampPosition(command.position);
        break;

      case 'pause':
        state.playing = false;
        state.position = clampPosition(command.position);
        break;

      case 'seek':
        // Deliberately leaves `playing` alone: a seek must not start or stop
        // playback.
        state.position = clampPosition(command.position);
        break;

      case 'rate':
        // Deliberately leaves `position` alone: changing speed is not a seek.
        state.rate = clampRate(command.rate);
        break;

      default:
        // Unknown commands are ignored rather than trusted.
        return;
    }

    state.updated_at = now;

    this._emit({
      type: 'sync',
      state: this.snapshot(),
      server_time: this.now(),
      origin,
    });
  }

  /**
   * Relay a chat message. Empty messages are dropped.
   *
   * `from` is a peer id, which is a UUID and means nothing to a reader, so it
   * is resolved to that peer's display name before it goes out.
   */
  chat(from, text) {
    const clean = sanitizeChat(text);
    if (clean === null) return;

    this._emit({
      type: 'chat',
      from: this._members.get(from)?.name ?? 'Guest',
      text: clean,
      server_time: this.now(),
    });
  }

  /** The greeting a peer gets on joining: everything it needs to catch up. */
  welcomeFor(peerId) {
    return {
      type: 'welcome',
      room: this.id,
      peer_id: peerId,
      server_time: this.now(),
      state: this.snapshot(),
      members: this.memberList(),
      host: this.host(),
    };
  }

  /** Reply to a clock probe. */
  pongFor(clientTime) {
    return {
      type: 'pong',
      client_time: clientTime,
      server_time: this.now(),
    };
  }

  /** Tell the room who is in it and who hosts it. */
  _announceMembers() {
    this._emit({
      type: 'members',
      members: this.memberList(),
      host: this.host(),
    });
  }
}

/**
 * Handle one message from a peer, mirroring the Rust socket handler.
 *
 * Broadcasts go out through the room's `emit`; anything meant for this peer
 * alone comes back in `direct`, which the caller sends down that one
 * connection. Keeping them apart matters: a `pong` that reached the whole room
 * would corrupt everybody else's clock estimate.
 *
 * @returns {{direct: object[], left: boolean}}
 */
export function handleClientMessage(room, peerId, message, { joined = false } = {}) {
  const direct = [];

  if (!message || typeof message !== 'object') return { direct, left: false };

  switch (message.type) {
    case 'join': {
      room.addMember(peerId, message.name);
      // Greet a peer once, on its first join; later joins are renames.
      if (!joined) direct.push(room.welcomeFor(peerId));
      return { direct, left: false };
    }

    case 'command': {
      // The command's fields sit alongside the tag, not nested under a key.
      room.apply(peerId, message);
      return { direct, left: false };
    }

    case 'chat': {
      room.chat(peerId, message.text);
      return { direct, left: false };
    }

    case 'ping': {
      direct.push(room.pongFor(message.client_time));
      return { direct, left: false };
    }

    case 'leave':
      return { direct, left: true };

    default:
      // Malformed or unknown messages are ignored, never guessed at.
      return { direct, left: false };
  }
}
