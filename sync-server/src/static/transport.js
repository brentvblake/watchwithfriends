/* =========================================================================
 * Watch Party - transports
 *
 * `app.js` talks to "the authority" through a small interface and does not
 * care what is behind it:
 *
 *     send(clientMessage)   - a join, command, chat or ping going out
 *     onMessage(handler)    - welcome, sync, members, chat or pong coming back
 *     close()
 *
 * Three implementations:
 *
 *   WebSocketTransport - the original: a server process owns the room.
 *   LocalTransport     - the host's own UI, talking to the room in this very
 *                        page with no network in between.
 *   PeerTransport      - a guest, talking to the host over a WebRTC data
 *                        channel.
 *
 * The host runs a `RoomServer`, which owns the `Room` and routes messages:
 * broadcasts to everyone, direct replies to one peer only. That distinction
 * matters - a `pong` delivered to the whole room would corrupt everybody
 * else's clock estimate.
 *
 * No DOM and no WebRTC types in here, so it can all be tested with fakes.
 * ========================================================================= */

import { Room, handleClientMessage } from './room-state.js';

/** Peer id used for the host's own browser. */
export const LOCAL_PEER = 'local';

/**
 * The host's side: owns the room and routes messages to and from guests.
 */
export class RoomServer {
  /**
   * @param {string} roomId
   * @param {{now?: () => number}} [options]
   */
  constructor(roomId, options = {}) {
    /** @type {Map<string, (msg: object) => void>} */
    this._sinks = new Map();
    /** Peers that have been greeted, so a rename is not greeted again. */
    this._greeted = new Set();

    this.room = new Room(roomId, {
      now: options.now,
      emit: (msg) => this._broadcast(msg),
    });
  }

  /** Peer ids currently connected, the host included. */
  peers() {
    return [...this._sinks.keys()];
  }

  /**
   * Register somewhere to deliver this peer's messages.
   *
   * @param {string} peerId
   * @param {(msg: object) => void} sink
   */
  attach(peerId, sink) {
    this._sinks.set(peerId, sink);
  }

  /** Forget a peer and take them out of the room. */
  detach(peerId) {
    this._sinks.delete(peerId);
    this._greeted.delete(peerId);
    this.room.removeMember(peerId);
  }

  /**
   * Handle a message that arrived from a peer.
   *
   * Anything the room broadcasts reaches everyone through `emit`; whatever
   * comes back in `direct` is for this peer alone.
   */
  deliver(peerId, message) {
    const { direct, left } = handleClientMessage(this.room, peerId, message, {
      joined: this._greeted.has(peerId),
    });

    if (message?.type === 'join') this._greeted.add(peerId);

    const sink = this._sinks.get(peerId);
    if (sink) {
      for (const reply of direct) sink(reply);
    }

    if (left) this.detach(peerId);
  }

  _broadcast(message) {
    for (const sink of this._sinks.values()) {
      sink(message);
    }
  }
}

/**
 * The host's own UI, wired straight into the room in this page.
 *
 * Messages are handed over asynchronously so that this behaves like the
 * network transports: a handler never runs re-entrantly inside the `send`
 * that caused it, which would otherwise only show up as a bug on the host's
 * machine and never on the guest's.
 */
export class LocalTransport {
  /**
   * @param {RoomServer} server
   * @param {{peerId?: string, schedule?: (fn: () => void) => void}} [options]
   */
  constructor(server, options = {}) {
    this.peerId = options.peerId ?? LOCAL_PEER;
    this._server = server;
    this._handlers = [];
    this._closed = false;
    this._schedule = options.schedule ?? ((fn) => queueMicrotask(fn));

    server.attach(this.peerId, (msg) => {
      if (this._closed) return;
      this._schedule(() => this._emit(msg));
    });
  }

  send(message) {
    if (this._closed) return false;
    this._schedule(() => {
      if (!this._closed) this._server.deliver(this.peerId, message);
    });
    return true;
  }

  onMessage(handler) {
    this._handlers.push(handler);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._server.detach(this.peerId);
  }

  _emit(message) {
    for (const handler of this._handlers) handler(message);
  }
}

/**
 * A guest, talking to the host over a WebRTC data channel.
 *
 * The channel is injected rather than created here, so this can be tested
 * against a fake and so the connection setup stays in one place.
 */
export class PeerTransport {
  /**
   * @param {{send: (data: string) => void, close?: () => void,
   *          addEventListener: Function, readyState?: string}} channel
   */
  constructor(channel, options = {}) {
    this._channel = channel;
    this._handlers = [];
    this._closed = false;
    // As in `attachGuestChannel`: connection traffic is swallowed here rather
    // than handed to the room.
    this._intercept = options.intercept ?? (() => false);

    channel.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        // A peer that sends rubbish is ignored, not trusted and not fatal.
        return;
      }
      if (this._intercept(message)) return;
      this._emit(message);
    });
  }

  send(message) {
    if (this._closed) return false;
    if (this._channel.readyState && this._channel.readyState !== 'open') return false;

    try {
      this._channel.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  onMessage(handler) {
    this._handlers.push(handler);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._channel.close?.();
  }

  _emit(message) {
    for (const handler of this._handlers) handler(message);
  }
}

/**
 * Attach a guest's data channel to the host's room.
 *
 * Everything the room broadcasts is forwarded down the channel, and everything
 * the guest sends is handed to the room. Returns a function that detaches the
 * guest, which must be called when the channel closes or the guest lingers in
 * the member list forever.
 *
 * @param {RoomServer} server
 * @param {string} peerId
 * @param {{send: Function, addEventListener: Function, readyState?: string}} channel
 */
export function attachGuestChannel(server, peerId, channel, options = {}) {
  // Lets the caller swallow messages that are about the connection rather than
  // the room - renegotiation, for one - before the room ever sees them.
  //
  // Deliberately synchronous: delivery to the room must not be deferred, so
  // this answers "is this mine?" and starts any async work of its own.
  const intercept = options.intercept ?? (() => false);
  let detached = false;

  const detach = () => {
    if (detached) return;
    detached = true;
    server.detach(peerId);
  };

  server.attach(peerId, (msg) => {
    if (detached) return;
    if (channel.readyState && channel.readyState !== 'open') return;
    try {
      channel.send(JSON.stringify(msg));
    } catch {
      // The channel went away mid-send; the close handler will tidy up.
    }
  });

  channel.addEventListener('message', (event) => {
    if (detached) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (intercept(message)) return;
    server.deliver(peerId, message);
  });

  channel.addEventListener('close', detach);
  channel.addEventListener('error', detach);

  return detach;
}

/**
 * The original transport: a server process owns the room.
 *
 * Kept so the WebSocket path still works while the peer-to-peer one is being
 * trusted, and because it is what the conformance test checks against.
 */
export class WebSocketTransport {
  /**
   * @param {string} url
   * @param {{open?: (url: string) => object}} [options] injectable for tests
   */
  constructor(url, options = {}) {
    const open = options.open ?? ((u) => new WebSocket(u));

    this._handlers = [];
    this._openHandlers = [];
    this._closeHandlers = [];
    this._closed = false;
    this._socket = open(url);

    this._socket.addEventListener('open', () => {
      for (const handler of this._openHandlers) handler();
    });

    this._socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      this._emit(message);
    });

    this._socket.addEventListener('close', () => {
      for (const handler of this._closeHandlers) handler();
    });
  }

  send(message) {
    if (this._closed) return false;
    if (this._socket.readyState !== 1) return false;

    this._socket.send(JSON.stringify(message));
    return true;
  }

  onMessage(handler) {
    this._handlers.push(handler);
  }

  onOpen(handler) {
    this._openHandlers.push(handler);
  }

  onClose(handler) {
    this._closeHandlers.push(handler);
  }

  close() {
    this._closed = true;
    this._socket.close();
  }

  _emit(message) {
    for (const handler of this._handlers) handler(message);
  }
}
