/* =========================================================================
 * Watch Party - finding each other through a relay
 *
 * This is what turns a room into something you can bookmark. Both people
 * connect to a relay by room name, it introduces them, and from then on
 * everything - playback, chat, screen share - goes directly between the two
 * browsers. No codes to paste, no router to configure.
 *
 * What the relay does and does not do:
 *
 *   - It forwards the WebRTC handshake, a few kilobytes per session.
 *   - Video and audio never touch it. Those are peer to peer.
 *   - It stores nothing. A room exists while someone is connected to it, so
 *     a "saved room" is just a name you both remember.
 *
 * Who offers: whoever arrives later. The relay's `hello` says who was
 * already present, so the newcomer offers to each of them and nobody offers
 * twice. That removes the glare problem rather than resolving it.
 * ========================================================================= */

/** How long to wait before the first reconnection attempt. */
export const RECONNECT_MIN_MS = 1000;

/** The longest it will ever wait between attempts. */
export const RECONNECT_MAX_MS = 30_000;

/**
 * How long to wait before attempt number `attempt` (counting from 1).
 *
 * Doubles each time up to a ceiling, with a little randomness so two people
 * whose connection dropped at the same moment do not retry in lockstep
 * forever.
 */
export function reconnectDelay(attempt, random = Math.random) {
  const doubled = RECONNECT_MIN_MS * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(doubled, RECONNECT_MAX_MS);

  // Up to a quarter of the delay, so attempts spread out rather than collide.
  return Math.round(capped * (1 + random() * 0.25));
}

/** Rooms are typed by people and go in URLs, so keep them boring. */
export const MAX_ROOM_ID_LEN = 64;

export function validRoomId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= MAX_ROOM_ID_LEN &&
    /^[A-Za-z0-9_-]+$/.test(id)
  );
}

/** Turn a relay's base address into the websocket URL for a room. */
export function relayUrl(base, room) {
  const trimmed = String(base ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('No relay address set.');
  if (!validRoomId(room)) throw new Error('That room name has characters it cannot have.');

  const url = new URL(trimmed);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('The relay address should start with https:// or wss://.');
  }

  url.pathname = `${url.pathname.replace(/\/+$/, '')}/r/${encodeURIComponent(room)}`;
  return url.toString();
}

/**
 * Join a room through the relay and connect to whoever else is there.
 *
 * @param {{
 *   relay: string,
 *   room: string,
 *   createPeer: (peerId: string, polite: boolean) => Promise<{
 *     pc: object,
 *     makeOffer?: () => Promise<object>,
 *     acceptOffer?: (signal: object) => Promise<object>,
 *     acceptAnswer?: (signal: object) => Promise<void>,
 *   }>,
 *   open?: (url: string) => object,
 *   onStatus?: (text: string) => void,
 *   onError?: (err: Error) => void,
 * }} options
 * @returns {{close: () => void, peers: Map<string, object>}}
 */
export function joinViaRelay(options) {
  const {
    relay,
    room,
    createPeer,
    open = (url) => new WebSocket(url),
    onStatus = () => {},
    onError = () => {},
    schedule = setTimeout,
    random = Math.random,
  } = options;

  const url = relayUrl(relay, room);
  const peers = new Map();

  let socket = null;
  let selfId = null;
  let closed = false;
  let attempt = 0;

  const send = (message) => {
    try {
      socket?.send(JSON.stringify(message));
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  /**
   * Try the relay again, backing off.
   *
   * Reconnecting matters more than it looks: the relay is only needed to set
   * a connection up, but without it a friend who drops can never be
   * reintroduced, and you would both sit staring at a dead room.
   */
  const scheduleReconnect = () => {
    if (closed) return;

    attempt += 1;
    const delay = reconnectDelay(attempt, random);
    onStatus(`Lost the relay. Trying again in ${Math.round(delay / 1000)}s...`);
    schedule(connect, delay);
  };

  function connect() {
    if (closed) return;

    try {
      socket = open(url);
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
      scheduleReconnect();
      return;
    }

    socket.addEventListener('open', () => {
      attempt = 0;
      onStatus(`Waiting in "${room}"...`);
    });

    socket.addEventListener('error', () => {
      onError(new Error('Could not reach the relay. Check the address, or use a code instead.'));
    });

    socket.addEventListener('close', () => {
      if (closed) return;
      // Anyone already connected stays connected: media is peer to peer and
      // does not go through here.
      scheduleReconnect();
    });

    socket.addEventListener('message', onMessage);
  }

  async function onMessage(event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    try {
      switch (message.type) {
        case 'hello': {
          selfId = message.peer_id;
          const waiting = Array.isArray(message.peers) ? message.peers : [];

          if (waiting.length === 0) {
            onStatus(`Room "${room}" is open. Your friend can join it any time.`);
            return;
          }

          // We arrived later, so we make the offers. After a reconnection
          // some of these may be peers we are already talking to - their id
          // only changes if they reconnected too - so skip those rather than
          // opening a second connection to the same person.
          const fresh = waiting.filter((id) => !peers.has(id));
          if (fresh.length === 0) {
            onStatus('Back in the room.');
            return;
          }

          onStatus(`Connecting to ${fresh.length === 1 ? 'your friend' : 'everyone'}...`);
          for (const peerId of fresh) {
            const peer = await createPeer(peerId, false);
            peers.set(peerId, peer);
            send({ type: 'offer', to: peerId, signal: await peer.makeOffer() });
          }
          return;
        }

        case 'peer-joined':
          // They arrived after us, so they will offer. Nothing to do.
          onStatus('Someone is joining...');
          return;

        case 'peer-left': {
          peers.delete(message.peer_id);
          onStatus('Your friend left the room.');
          return;
        }

        case 'offer': {
          const peer = await createPeer(message.from, true);
          peers.set(message.from, peer);
          send({
            type: 'answer',
            to: message.from,
            signal: await peer.acceptOffer(message.signal),
          });
          return;
        }

        case 'answer': {
          await peers.get(message.from)?.acceptAnswer(message.signal);
          return;
        }

        case 'error':
          onError(new Error(message.message ?? 'The relay refused the room.'));
          return;

        default:
          return;
      }
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  connect();

  return {
    peers,

    /**
     * Forget a peer whose connection has died.
     *
     * Without this, a peer that reconnects under a new id would be offered a
     * second connection while the dead one lingers in the map.
     */
    dropPeer(peerId) {
      peers.delete(peerId);
    },
    get selfId() {
      return selfId;
    },
    close() {
      closed = true;
      try {
        socket?.close();
      } catch {
        /* already gone */
      }
    },
  };
}
