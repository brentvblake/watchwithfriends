/**
 * The signalling relay as a Cloudflare Worker.
 *
 * Same protocol as the Rust relay in ../src/lib.rs, which is what the tests
 * drive. This exists so it can be hosted somewhere free and always-on.
 *
 * It needs a Durable Object because the two peers' sockets must land in the
 * same place to talk to each other; a plain Worker would put them in
 * different isolates. One object per room name, created on demand and
 * discarded when empty.
 *
 * As with the Rust version: it carries only the handshake, stores nothing,
 * and reads nothing but the `to` field.
 */

const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_PEERS_PER_ROOM = 8;
const MAX_ROOM_ID_LEN = 64;

const validRoomId = (id) =>
  typeof id === 'string' &&
  id.length > 0 &&
  id.length <= MAX_ROOM_ID_LEN &&
  /^[A-Za-z0-9_-]+$/.test(id);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/healthz') {
      return new Response('ok');
    }

    if (url.pathname === '/') {
      return new Response(
        'Watch Party signalling relay. It forwards connection handshakes and ' +
          'nothing else - no video passes through here, and nothing is stored.',
      );
    }

    const match = url.pathname.match(/^\/r\/([^/]+)$/);
    if (!match) return new Response('not found', { status: 404 });

    const room = decodeURIComponent(match[1]);
    if (!validRoomId(room)) {
      return new Response('room name must be 1-64 chars of [a-z0-9_-]', { status: 400 });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected a websocket', { status: 426 });
    }

    // One object per room name, so both peers reach the same one.
    const id = env.ROOMS.idFromName(room);
    return env.ROOMS.get(id).fetch(request);
  },
};

export class Room {
  constructor(state) {
    this.state = state;
    /** @type {Map<string, WebSocket>} */
    this.peers = new Map();
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (this.peers.size >= MAX_PEERS_PER_ROOM) {
      server.accept();
      server.send(JSON.stringify({ type: 'error', message: 'that room is full' }));
      server.close(1013, 'room full');
      return new Response(null, { status: 101, webSocket: client });
    }

    server.accept();
    const peerId = crypto.randomUUID();
    const existing = [...this.peers.keys()];
    this.peers.set(peerId, server);

    // Tell the newcomer who is already here, so it knows to make the offer.
    server.send(JSON.stringify({ type: 'hello', peer_id: peerId, peers: existing }));
    this.broadcast(peerId, { type: 'peer-joined', peer_id: peerId });

    server.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : '';
      if (text.length > MAX_MESSAGE_BYTES) return;

      let value;
      try {
        value = JSON.parse(text);
      } catch {
        return;
      }
      if (!value || typeof value !== 'object') return;

      // Stamped by us, never taken from the message, so a peer cannot claim
      // to be somebody else.
      value.from = peerId;
      const payload = JSON.stringify(value);

      const to = typeof value.to === 'string' ? value.to : null;
      if (to) {
        this.peers.get(to)?.send(payload);
      } else {
        this.broadcastRaw(peerId, payload);
      }
    });

    const gone = () => {
      this.peers.delete(peerId);
      this.broadcast(peerId, { type: 'peer-left', peer_id: peerId });
    };

    server.addEventListener('close', gone);
    server.addEventListener('error', gone);

    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(from, message) {
    this.broadcastRaw(from, JSON.stringify(message));
  }

  broadcastRaw(from, payload) {
    for (const [id, socket] of this.peers) {
      if (id === from) continue;
      try {
        socket.send(payload);
      } catch {
        // The socket went away; its close handler will tidy up.
      }
    }
  }
}
