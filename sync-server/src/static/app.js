/* =========================================================================
 * Watch Party - browser client
 *
 * The server owns the single source of truth:
 *
 *     { video_id, playing, position, rate, updated_at }
 *
 * `updated_at` is stamped on the *server* clock. Each client estimates the
 * offset between its own clock and the server's (ping/pong, half the round
 * trip subtracted) so it can project the shared timeline forward:
 *
 *     expected = position + (server_now - updated_at) / 1000 * rate
 *
 * A watchdog runs a few times a second and nudges the local player back onto
 * that projection whenever it drifts.
 * ========================================================================= */

import {
  expectedPosition as projectPosition,
  measureClock,
  needsCorrection,
  serverNow as projectServerNow,
  smoothOffset,
} from '/sync-math.js';

import { ANSWER, OFFER, decodeSignal, encodeSignal, expectKind } from '/handshake.js';
import {
  acceptAnswer,
  acceptOffer,
  createConnection,
  createOffer,
  waitForIceGathering,
  watchConnection,
} from '/peer.js';
import { checkForUpdate } from '/update.js';
import { loadSettings, saveSettings, settings } from '/settings.js';
import {
  describeCandidate,
  diagnoseCandidates,
  entriesSnapshot,
  formatEntry,
  formatLog,
  log,
  onEntry,
} from '/log.js';
import {
  SHORTCUT_HELP,
  resolveShortcut,
  shouldPreventDefault,
} from '/shortcuts.js';
import { joinViaRelay, validRoomId as validRelayRoom } from '/rendezvous.js';
import {
  GUEST,
  HOST,
  describePairing,
  forgetPairing,
  loadPairing,
  roomFor,
  savePairing,
} from '/pairing.js';
import {
  RTC_ENVELOPE,
  createNegotiator,
  isNegotiationMessage,
  onRemoteStream,
} from '/negotiation.js';
import { describeLatency, keepLatencyLow, readLatency } from '/latency.js';
import {
  CaptureError,
  DEFAULT_QUALITY,
  QUALITY,
  applyQuality,
  audioAdvice,
  canCapture,
  captureAudioSource,
  captureScreen,
  describeShortfall,
  listAudioSources,
  preferredAudioSource,
  readOutboundStats,
  requiredUplinkMbps,
  stopCapture,
} from '/screen.js';
import {
  LocalTransport,
  PeerTransport,
  RoomServer,
  WebSocketTransport,
  attachGuestChannel,
} from '/transport.js';

/* --------------------------------------------------------------- config */

const TICK_MS = 400; // watchdog interval
const PING_MS = 5000;
const RECONNECT_MS = 2000;
const NAME_KEY = 'watchparty:name';

const $ = (id) => document.getElementById(id);

/* ----------------------------------------------------------------- room */

function sanitizeRoomId(raw) {
  const cleaned = String(raw == null ? '' : raw)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
  return cleaned || 'main';
}

const fromPath = location.pathname.startsWith('/room/')
  ? decodeURIComponent(location.pathname.slice(6))
  : null;
const fromQuery = new URLSearchParams(location.search).get('room');
const remembered = loadPairing();

// A room named in the URL wins; otherwise reuse the one from last time, so
// the room, its chat and its members feel like the same place rather than a
// fresh one on every launch.
const roomId = sanitizeRoomId(fromPath || fromQuery || roomFor(remembered, 'main'));

const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const WS_URL = wsProto + '//' + location.host + '/ws/' + encodeURIComponent(roomId);

$('room-id').textContent = roomId;
document.title = 'Watch Party - ' + roomId;

/* ---------------------------------------------------------------- state */

/**
 * Whatever we are talking to: a server over a WebSocket, the room in this very
 * page when we are hosting, or the host over a WebRTC data channel. The rest of
 * the UI does not care which.
 */
let transport = null;
let peerId = null;
let hostId = null;
let lastMembers = [];
let pingTimer = null;

let state = {
  video_id: null,
  playing: false,
  position: 0,
  rate: 1,
  updated_at: 0,
};

let currentVideoId = null;
let currentTitle = 'Nothing loaded yet';
let clockOffset = null;
let clockRtt = null;
let endedReported = false;
let flashTimer = null;

/* --------------------------------------------------------------- clock */

const serverNow = () => projectServerNow(Date.now(), clockOffset);

function sendPing() {
  send({ type: 'ping', client_time: Date.now() });
}

function onPong(clientTime, serverTime) {
  const sample = measureClock(clientTime, serverTime, Date.now());
  if (!sample) return;

  clockRtt = sample.rtt;
  clockOffset = smoothOffset(clockOffset, sample.offset);
}

function expectedPosition() {
  return projectPosition(state, serverNow());
}

/* -------------------------------------------------------------- player */

let player = null;
let playerReady = false;

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) {
    createPlayer();
    return;
  }
  const script = document.createElement('script');
  script.src = 'https://www.youtube.com/iframe_api';
  script.async = true;
  script.onerror = () => setConn('could not load the YouTube player API', true);
  document.head.appendChild(script);
}

window.onYouTubeIframeAPIReady = () => createPlayer();

function createPlayer() {
  player = new YT.Player('player', {
    width: '100%',
    height: '100%',
    playerVars: {
      autoplay: 0,
      controls: 0,
      disablekb: 1,
      rel: 0,
      modestbranding: 1,
      playsinline: 1,
      iv_load_policy: 3,
    },
    events: {
      onReady: () => {
        playerReady = true;
        applyToPlayer();
        render();
      },
      onStateChange: onPlayerStateChange,
      onError: onPlayerError,
    },
  });
}

function onPlayerStateChange(e) {
  updatePlayButton();

  // YouTube's ENDED state is local-only; tell the room so everyone stops.
  if (e.data === 0 && !endedReported && state.video_id) {
    endedReported = true;
    const dur = player.getDuration() || 0;
    sendCommand({ kind: 'pause', position: dur });
  }
}

function onPlayerError(e) {
  const hints = {
    2: 'That video id looks invalid.',
    5: 'The HTML5 player hit an error.',
    100: 'Video not found or private.',
    101: 'The owner disabled embedding for this video.',
    150: 'The owner disabled embedding for this video.',
  };
  flash(hints[e.data] || ('Player error ' + e.data));
}

function fetchTitle(videoId) {
  currentTitle = 'Loading...';
  $('np-title').textContent = currentTitle;

  fetch(
    'https://www.youtube.com/oembed?url=' +
      encodeURIComponent('https://www.youtube.com/watch?v=' + videoId) +
      '&format=json'
  )
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('oembed failed'))))
    .then((data) => {
      currentTitle = data.title || videoId;
      $('np-title').textContent = currentTitle;
    })
    .catch(() => {
      currentTitle = videoId;
      $('np-title').textContent = currentTitle;
    });
}

/* ------------------------------------------------------------ commands */

function send(obj) {
  if (!transport) return false;
  return transport.send(obj);
}

function sendCommand(cmd) {
  // ClientMessage::Command is a newtype variant, so serde expects the command's
  // own fields ("kind", "position", ...) alongside the "type" tag, not nested
  // under a "command" key. Nesting them makes the server drop every command.
  send({ type: 'command', ...cmd });
}

function cmdToggle() {
  if (!playerReady || !state.video_id) return;
  if (player.getPlayerState() === 1) cmdPause();
  else cmdPlay();
}

function cmdPlay() {
  if (!playerReady || !state.video_id) return;
  const pos = player.getCurrentTime();
  player.playVideo();
  sendCommand({ kind: 'play', position: pos });
}

function cmdPause() {
  if (!playerReady || !state.video_id) return;
  const pos = player.getCurrentTime();
  player.pauseVideo();
  sendCommand({ kind: 'pause', position: pos });
}

function cmdSeekTo(pos) {
  if (!playerReady || !state.video_id) return;
  const dur = player.getDuration() || 0;
  const target = dur > 0 ? Math.max(0, Math.min(pos, dur)) : Math.max(0, pos);
  player.seekTo(target, true);
  sendCommand({ kind: 'seek', position: target });
}

function cmdLoad(input) {
  const videoId = parseVideoId(input);
  if (!videoId) {
    flash('That does not look like a YouTube link or video id.');
    return;
  }
  if (!playerReady) {
    flash('The player is still starting up - try again in a moment.');
    return;
  }
  currentVideoId = videoId;
  endedReported = false;
  player.cueVideoById({ videoId: videoId, startSeconds: 0 });
  fetchTitle(videoId);
  sendCommand({ kind: 'load', video_id: videoId });
}

function cmdRate(rate) {
  if (player) player.setPlaybackRate(rate);
  sendCommand({ kind: 'rate', rate: rate });
}

function parseVideoId(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;

  let u;
  try {
    u = new URL(s, location.href);
  } catch (err) {
    return null;
  }

  const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');

  if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }

  if (/(^|\.)youtube(-nocookie)?\.com$/.test(host)) {
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/^\/(embed|shorts|v|live)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[2];
  }

  return null;
}

/* -------------------------------------------------------- apply state */

function applyToPlayer() {
  if (!playerReady) return;

  const videoId = state.video_id;
  const target = expectedPosition();

  if (videoId !== currentVideoId) {
    currentVideoId = videoId;
    endedReported = false;

    if (!videoId) {
      player.stopVideo();
      currentTitle = 'Nothing loaded yet';
      $('np-title').textContent = currentTitle;
    } else {
      player.cueVideoById({ videoId: videoId, startSeconds: target });
      fetchTitle(videoId);
    }
    return;
  }

  if (!videoId) return;

  const isPlaying = player.getPlayerState() === 1;
  if (state.playing && !isPlaying) player.playVideo();
  else if (!state.playing && isPlaying) player.pauseVideo();

  if (needsCorrection(player.getCurrentTime(), target)) {
    player.seekTo(target, true);
  }

  player.setPlaybackRate(state.rate);
}

function watchdog() {
  if (!playerReady || !state.video_id) {
    render();
    return;
  }

  const target = expectedPosition();
  const actual = player.getCurrentTime();
  const isPlaying = player.getPlayerState() === 1;

  if (isPlaying !== state.playing) {
    if (state.playing) player.playVideo();
    else player.pauseVideo();
  }

  if (needsCorrection(actual, target)) {
    player.seekTo(target, true);
  }

  render();
}

/* ----------------------------------------------------------------- ui */

function fmtTime(seconds) {
  if (!isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return h > 0
    ? h + ':' + mm + ':' + String(s).padStart(2, '0')
    : mm + ':' + String(s).padStart(2, '0');
}

function render() {
  const hasVideo = Boolean(state.video_id);

  $('btn-play').disabled = !hasVideo;
  $('btn-back').disabled = !hasVideo;
  $('btn-fwd').disabled = !hasVideo;
  $('btn-resync').disabled = !hasVideo;
  $('rate').disabled = !hasVideo;

  if (playerReady && hasVideo) {
    const dur = player.getDuration() || 0;
    const cur = player.getCurrentTime();

    $('time-now').textContent = fmtTime(cur);
    $('time-total').textContent = fmtTime(dur);
    $('progress-played').style.width =
      dur > 0 ? Math.min(100, (cur / dur) * 100) + '%' : '0%';

    const buffered =
      typeof player.getVideoLoadedFraction === 'function'
        ? player.getVideoLoadedFraction()
        : 0;
    $('progress-buffered').style.width =
      Math.max(0, Math.min(100, buffered * 100)) + '%';
  } else {
    $('time-now').textContent = '0:00';
    $('time-total').textContent = '0:00';
    $('progress-played').style.width = '0%';
    $('progress-buffered').style.width = '0%';
  }

  updatePlayButton();
}

function updatePlayButton() {
  const playing = playerReady && player.getPlayerState() === 1;
  $('btn-play').textContent = playing ? '\u275A\u275A Pause' : '\u25B6 Play';
}

function renderMembers(members) {
  lastMembers = members;
  const ul = $('members');
  ul.innerHTML = '';

  for (const m of members) {
    const li = document.createElement('li');
    li.textContent = m.name;
    if (m.id === peerId) li.classList.add('me');
    if (m.id === hostId) {
      li.classList.add('host');
      li.title = 'Created the room';
    }
    ul.appendChild(li);
  }

  $('count').textContent = String(members.length);
}

/// Whether this browser is hosting the room.
function isHost() {
  return peerId !== null && peerId === hostId;
}

function appendChat(from, text) {
  const log = $('chat-log');

  const row = document.createElement('div');
  row.className = 'chat-row';

  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = from + ':';

  const what = document.createElement('span');
  what.className = 'what';
  what.textContent = text;

  row.appendChild(who);
  row.appendChild(what);
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;

  while (log.childElementCount > 300) log.removeChild(log.firstChild);
}

function flash(message) {
  const node = $('np-title');
  node.textContent = message;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    node.textContent = currentTitle;
  }, 4000);
}

function setConn(text, bad) {
  const node = $('conn');
  node.textContent = text;
  node.classList.toggle('bad', Boolean(bad));
}

/* ------------------------------------------------------------- server */

function handle(msg) {
  switch (msg.type) {
    case 'welcome': {
      peerId = msg.peer_id;
      hostId = msg.host ?? null;
      state = msg.state;
      currentVideoId = null; // force a fresh cue of whatever is playing
      clockOffset = null;
      renderMembers(msg.members);
      applyToPlayer();
      render();
      break;
    }

    case 'sync': {
      state = msg.state;
      if (msg.origin !== peerId) applyToPlayer();
      render();
      break;
    }

    case 'members':
      // The host can change mid-session: if they leave, the role passes to
      // whoever has been in the room longest.
      hostId = msg.host ?? null;
      renderMembers(msg.members);
      break;

    case 'chat':
      appendChat(msg.from, msg.text);
      break;

    case 'pong':
      onPong(msg.client_time, msg.server_time);
      break;

    case 'error':
      flash(msg.message);
      break;

    default:
      break;
  }
}

/**
 * Start talking through a transport: announce ourselves and keep the clock in
 * step. Identical whichever transport it is, which is the point of the
 * abstraction.
 */
function useTransport(next, label) {
  if (transport) transport.close();

  transport = next;
  next.onMessage(handle);

  setConn(label);
  send({ type: 'join', name: displayName() });
  sendPing();
  clearInterval(pingTimer);
  pingTimer = setInterval(sendPing, PING_MS);
}

function stopPinging() {
  clearInterval(pingTimer);
  pingTimer = null;
}

/** The original path: a server process owns the room. */
function connect() {
  setConn('connecting...');

  let socket;
  try {
    socket = new WebSocketTransport(WS_URL);
  } catch (err) {
    setConn('websocket unavailable', true);
    return;
  }

  socket.onOpen(() => useTransport(socket, 'connected'));

  socket.onClose(() => {
    stopPinging();
    if (transport === socket) {
      transport = null;
      setConn('offline - retrying...', true);
      setTimeout(connect, RECONNECT_MS);
    }
  });
}



/* -------------------------------------------------- remembered sessions */

/**
 * Remember this session once a connection actually succeeds.
 *
 * Only on success, deliberately: a failed attempt should not leave behind a
 * reconnect button that has never worked.
 */
/**
 * Remember this session once a connection actually succeeds.
 *
 * The friend's name is taken from the room rather than typed in: by the time
 * this runs they have joined and said who they are, so asking would be asking
 * for something already known.
 *
 * Only on success, deliberately: a failed attempt should not leave behind a
 * reconnect button that has never worked.
 */
function rememberThisSession(role) {
  const friend = otherPersonName() ?? remembered?.friend ?? 'last time';

  savePairing({
    friend,
    room: roomId,
    role,
    quality: $('share-quality')?.value ?? null,
  });

  saveSettings({ friend });

  renderPairing();
}

/** Whoever else is in the room, for labelling the reconnect button. */
function otherPersonName() {
  const others = lastMembers.filter((m) => m.id !== peerId);
  if (others.length === 0) return null;
  if (others.length === 1) return others[0].name;
  return `${others.length} friends`;
}

/** Show who you last watched with, and offer to do it again. */
function renderPairing() {
  const pairing = loadPairing();
  const row = $('pairing-row');
  const button = $('pairing-go');
  const forget = $('pairing-forget');

  if (!row || !button) return;

  if (!pairing) {
    row.hidden = true;
    return;
  }

  row.hidden = false;
  button.textContent = describePairing(pairing);

  if (forget && !forget.dataset.wired) {
    forget.dataset.wired = '1';
    forget.addEventListener('click', () => {
      forgetPairing();
      renderPairing();
      setP2pStatus('Forgotten. Next time starts fresh.');
    });
  }

  if (!button.dataset.wired) {
    button.dataset.wired = '1';
    button.addEventListener('click', () => {
      // Straight into the half of the exchange you had last time, with the
      // code generated and copied for you.
      if (loadPairing()?.role === GUEST) startJoining();
      else startHosting();
    });
  }
}

/** Restore the quality you chose last time. */
function restoreQuality() {
  const saved = loadPairing()?.quality;
  const picker = $('share-quality');
  if (saved && picker && [...picker.options].some((o) => o.value === saved)) {
    picker.value = saved;
  }
}





/* ------------------------------------------------------------ heartbeat */

/**
 * Tell the program this page is still open.
 *
 * On Windows a release build has no console, so there is no window to close
 * and closing the browser used to leave the program running - a new copy
 * every launch. This is how it knows to stop.
 *
 * Sent over plain HTTP rather than the transport, because once a
 * peer-to-peer room is joined the page no longer has a socket to this
 * server at all.
 */
const HEARTBEAT_MS = 10_000;

function keepAlive() {
  const beat = () => {
    fetch('/alive', { method: 'POST', keepalive: true }).catch(() => {
      // The program has gone. Nothing to do: the page is already useless.
    });
  };

  beat();
  setInterval(beat, HEARTBEAT_MS);

  // `pagehide` fires where `unload` is unreliable, and `sendBeacon` is the
  // only thing a browser promises to deliver from a closing page.
  window.addEventListener('pagehide', () => {
    navigator.sendBeacon?.('/goodbye');
  });
}

/* ----------------------------------------------------------------- log */

/**
 * Catch what the browser would otherwise only say in devtools.
 *
 * Someone whose connection failed is not going to open devtools, and the
 * facts that explain it - which addresses were gathered, what the connection
 * state did - are all in there.
 */
function captureDiagnostics() {
  window.addEventListener('error', (event) => {
    log.error('page', event.message ?? String(event.error ?? 'unknown error'));
  });

  window.addEventListener('unhandledrejection', (event) => {
    log.error('page', `unhandled: ${event.reason?.message ?? event.reason}`);
  });

  const realError = console.error.bind(console);
  console.error = (...args) => {
    log.error('console', args.map(String).join(' '));
    realError(...args);
  };
}

/**
 * Log everything about a peer connection that bears on whether it works.
 *
 * The candidate types are the important part: with no `srflx` on one side,
 * two people on different networks can never connect, and nothing in the UI
 * would otherwise say so.
 */
function watchForDiagnostics(pc, label) {
  const types = [];

  pc.addEventListener('icecandidate', (event) => {
    const described = describeCandidate(event.candidate);
    if (!described) return;

    if (event.candidate?.candidate) {
      types.push(described.split(' ')[0]);
      log.info(label, `found a ${described} address`);
      return;
    }

    log.info(label, `finished looking for addresses: ${types.join(', ') || 'none'}`);

    const advice = diagnoseCandidates(types);
    if (advice) {
      log.warn(label, advice);
      setRelayStatus(advice);
    }
  });

  pc.addEventListener('iceconnectionstatechange', () =>
    log.info(label, `ice ${pc.iceConnectionState}`),
  );
  pc.addEventListener('connectionstatechange', () => {
    const state = pc.connectionState;
    const line = `connection ${state}`;

    if (state === 'failed') {
      log.error(label, `${line} - the two networks would not allow a direct connection`);
    } else {
      log.info(label, line);
    }
  });
  pc.addEventListener('signalingstatechange', () =>
    log.info(label, `signalling ${pc.signalingState}`),
  );
}

/** Show the log, with a button to copy it. */
function wireLogPanel() {
  const panel = $('log-panel');
  const body = $('log-body');
  const show = $('show-log');
  const copy = $('copy-log');

  if (!panel || !body || !show) return;

  const render = () => {
    body.textContent = entriesSnapshot().map(formatEntry).join('\n') || 'Nothing logged yet.';
    body.scrollTop = body.scrollHeight;
  };

  show.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) render();
  });

  onEntry(() => {
    if (!panel.hidden) render();
  });

  copy?.addEventListener('click', async () => {
    const text = formatLog({
      version: buildInfo?.version,
      relay: relayAddress() || buildInfo?.relay,
      room: $('relay-room')?.value,
      userAgent: navigator.userAgent,
    });

    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copied';
      setTimeout(() => {
        copy.textContent = 'Copy log';
      }, 1500);
    } catch {
      // Clipboard refused; show it so it can be selected by hand.
      body.textContent = text;
    }
  });
}

/* ----------------------------------------------------------- shortcuts */

/**
 * The keys people already reach for.
 *
 * Play, pause and seeking are shared, so pressing space pauses it for your
 * friend too - which the help overlay says, because it is worth knowing
 * before you press it. Mute and fullscreen are local.
 */
function wireShortcuts() {
  document.addEventListener('keydown', (event) => {
    const resolved = resolveShortcut(event);
    if (!resolved) return;

    if (shouldPreventDefault(resolved)) event.preventDefault();

    switch (resolved.action) {
      case 'toggle':
        cmdToggle();
        return;

      case 'seek': {
        if (!playerReady || !state.video_id) return;
        cmdSeekTo(player.getCurrentTime() + resolved.seconds);
        return;
      }

      case 'mute': {
        if (!playerReady) return;
        // Local only: volume is each person's own business.
        if (player.isMuted()) player.unMute();
        else player.mute();
        flash(player.isMuted() ? 'Muted (only for you)' : 'Unmuted');
        return;
      }

      case 'fullscreen': {
        const stage = $('shared-wrap')?.hidden === false ? $('shared-video') : $('player');
        if (!stage) return;

        if (document.fullscreenElement) document.exitFullscreen();
        else stage.requestFullscreen?.().catch(() => flash('Fullscreen was refused.'));
        return;
      }

      case 'chat':
        $('chat-input')?.focus();
        return;

      case 'help':
        toggleShortcutHelp();
        return;

      default:
    }
  });
}

/** Show or hide the list of shortcuts. */
function toggleShortcutHelp() {
  const panel = $('shortcut-help');
  if (!panel) return;

  if (!panel.dataset.filled) {
    panel.dataset.filled = '1';
    const list = document.createElement('dl');

    for (const { keys, does } of SHORTCUT_HELP) {
      const dt = document.createElement('dt');
      dt.textContent = keys;
      const dd = document.createElement('dd');
      dd.textContent = does;
      list.append(dt, dd);
    }

    panel.append(list);
  }

  panel.hidden = !panel.hidden;
}

/* ------------------------------------------------------------ rendezvous */

/**
 * Joining by room name, through a relay.
 *
 * This is the path that needs no codes. Both people open the same room name
 * and the relay introduces them; from then on everything goes directly
 * between the browsers. The relay never sees video, and stores nothing, so
 * a "saved room" is just a name you both remember.
 *
 * Whoever is in the room first owns the playback timeline, which is why the
 * relay lists peers oldest first.
 */
const RELAY_KEY = 'watchparty:relay';
const RELAY_ROOM_KEY = 'watchparty:relay-room';

let relaySession = null;

/**
 * Where to find the relay.
 *
 * In order: what this person typed, what they typed last time, and the one
 * built into the app. The last is the normal case - whoever deployed the
 * relay built it in, so nobody else ever sees an address at all.
 */
function relayAddress() {
  const typed = ($('relay-url')?.value ?? '').trim();
  if (typed) return typed;

  return localStorage.getItem(RELAY_KEY) || buildInfo?.relay || '';
}

function setRelayStatus(text) {
  const node = $('relay-status');
  if (node) node.textContent = text ?? '';
  if (text) log.info('relay', text);
}

/**
 * Build a peer connection for someone the relay introduced us to.
 *
 * `polite` comes from who offered: the answering side gives way if both ever
 * renegotiate at once.
 */
async function makeRelayPeer(peerId, polite, isAuthority) {
  const label = polite ? 'peer (answering)' : 'peer (offering)';

  const { pc, channel, signal } = polite
    ? (() => {
        const fresh = createConnection();
        watchForDiagnostics(fresh, label);
        return { pc: fresh, channel: null, signal: null };
      })()
    : await createOffer({ onConnection: (fresh) => watchForDiagnostics(fresh, label) });

  // Answering side: the channel arrives from the far end.
  const wire = (dataChannel) => {
    const negotiator = createNegotiator(pc, {
      send: (msg) => {
        try {
          dataChannel.send(JSON.stringify(msg));
        } catch {
          /* the channel went away */
        }
      },
      polite,
      onError: (err) => setRelayStatus(`Could not renegotiate: ${err.message}`),
    });

    const intercept = (msg) => {
      if (!isNegotiationMessage(msg)) return false;
      negotiator.handle(msg);
      return true;
    };

    dataChannel.addEventListener('open', () => {
      addSharePeer(pc);

      if (isAuthority) {
        // We hold the room, so this peer becomes one of our guests.
        attachGuestChannel(roomServer, peerId, dataChannel, { intercept });
      } else {
        // They hold the room, so this is our connection to it.
        useTransport(new PeerTransport(dataChannel, { intercept }), 'connected');
      }

      rememberThisSession(isAuthority ? HOST : GUEST);
      setRelayStatus('Connected.');
    });

    dataChannel.addEventListener('close', () => {
      removeSharePeer(pc);
      // Forget them, so if they come back under a new id the relay can
      // introduce us again rather than seeing a connection that is already
      // there.
      relaySession?.dropPeer(peerId);
      setRelayStatus('Your friend dropped out. Waiting for them to come back...');
    });
  };

  if (channel) wire(channel);
  else pc.addEventListener('datachannel', (event) => wire(event.channel));

  keepLatencyLow(pc, { onTuned: (what) => log.info('latency', `asked for a small buffer - ${what}`) });
  onRemoteStream(pc, (stream) => showSharedScreen(stream));
  watchConnection(pc, ({ text, fatal }) => {
    setRelayStatus(text);
    if (fatal) setConn('connection failed', true);
  });

  return {
    pc,
    makeOffer: async () => signal,
    acceptOffer: async (offer) => {
      await pc.setRemoteDescription(offer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);
      return pc.localDescription ?? answer;
    },
    acceptAnswer: async (answer) => acceptAnswer(pc, answer),
  };
}

/** Open a room by name and wait for, or connect to, whoever else is in it. */
async function openRelayRoom() {
  const relay = relayAddress();
  const room = ($('relay-room')?.value ?? '').trim();

  if (!relay) {
    setRelayStatus('Put your relay address in first - see the README for deploying one.');
    return;
  }
  if (!validRelayRoom(room)) {
    setRelayStatus('Room names can use letters, numbers, dashes and underscores.');
    return;
  }

  // Only worth storing an address that is not the built-in one.
  if (relay !== buildInfo?.relay) localStorage.setItem(RELAY_KEY, relay);
  localStorage.setItem(RELAY_ROOM_KEY, room);

  saveSettings({ room, relay: relay === buildInfo?.relay ? undefined : relay });

  relaySession?.close();

  // We take the timeline only if nobody is here yet; the relay tells us.
  let authority = null;

  try {
    relaySession = joinViaRelay({
      relay,
      room,
      onStatus: setRelayStatus,
      onError: (err) => setRelayStatus(err.message),
      createPeer: async (peerId, polite) => {
        // The first in the room owns it. `polite` is true when they offered
        // to us, which means they arrived later, which means we were first.
        if (authority === null) authority = polite;
        return makeRelayPeer(peerId, polite, authority);
      },
    });

    if (!roomServer) {
      roomServer = new RoomServer(room);
      useTransport(new LocalTransport(roomServer), 'in room');
    }
  } catch (err) {
    setRelayStatus(err.message);
  }
}

async function wireRelayUi() {
  const url = $('relay-url');
  const room = $('relay-room');
  const go = $('relay-go');
  const advanced = $('relay-advanced');

  const build = await loadBuildInfo();
  const saved = localStorage.getItem(RELAY_KEY);

  if (url) url.value = saved ?? '';
  if (room) room.value = localStorage.getItem(RELAY_ROOM_KEY) ?? roomId;
  if (go) go.addEventListener('click', () => openRelayRoom());

  // With a relay built in there is nothing to configure, so the address is
  // tucked away rather than presented as something to fill in.
  if (advanced) {
    if (build?.relay) {
      advanced.hidden = false;
      const note = $('relay-builtin');
      if (note) note.textContent = `Using ${build.relay}`;
    } else {
      advanced.hidden = true;
      if (url) url.closest('.relay-override')?.removeAttribute('hidden');
      setRelayStatus(
        'No relay is built into this copy. Deploy one (see the README) or use a code below.',
      );
    }
  }
}

/* ------------------------------------------------- connection code ui */

function setP2pStatus(text) {
  const node = $('p2p-status');
  if (node) node.textContent = text ?? '';
}

function setP2pBusy(busy) {
  for (const id of ['host-btn', 'join-btn']) {
    const node = $(id);
    if (node) node.disabled = Boolean(busy);
  }
}

/** Show a code to copy out, with a one-line instruction above it. */
async function showCode(code, instruction) {
  const panel = $('p2p-panel');
  if (panel) panel.hidden = false;

  const box = $('p2p-code-box');
  if (box) box.hidden = false;

  const field = $('p2p-code');
  if (field) field.value = code;

  const label = $('p2p-code-label');
  if (label) label.textContent = instruction;

  // Put it on the clipboard straight away. The code is useless until it has
  // been sent to somebody, so copying is always the next step.
  try {
    await navigator.clipboard.writeText(code);
    setP2pStatus('Code copied - paste it to your friend.');
  } catch {
    // Clipboard access can be refused; the box is there to copy by hand.
    if (field) field.select();
  }
}

/**
 * Ask for a code to be pasted in, and run `onCode` with it.
 *
 * Errors are shown next to the box rather than thrown: the person pasting is
 * the one who can fix it, and `BadCodeError` messages are written for them.
 */
function showPaste(instruction, onCode) {
  const panel = $('p2p-panel');
  if (panel) panel.hidden = false;

  const box = $('p2p-paste-box');
  if (box) box.hidden = false;

  const label = $('p2p-paste-label');
  if (label) label.textContent = instruction;

  const form = $('p2p-paste-form');
  const field = $('p2p-paste');
  if (!form || !field) return;

  form.onsubmit = async (event) => {
    event.preventDefault();

    const code = field.value;
    if (!code.trim()) return;

    setP2pBusy(true);
    setP2pStatus('Reading the code...');
    try {
      await onCode(code);
      field.value = '';
      box.hidden = true;
    } catch (err) {
      setP2pStatus(err.message);
    } finally {
      setP2pBusy(false);
    }
  };
}

function wireP2pUi() {
  const host = $('host-btn');
  const join = $('join-btn');
  const copy = $('p2p-copy');

  if (host) host.addEventListener('click', () => startHosting());
  if (join) join.addEventListener('click', () => startJoining());

  if (copy) {
    copy.addEventListener('click', async () => {
      const field = $('p2p-code');
      if (!field) return;

      field.select();
      try {
        await navigator.clipboard.writeText(field.value);
        copy.textContent = 'Copied';
        setTimeout(() => {
          copy.textContent = 'Copy';
        }, 1500);
      } catch {
        // Clipboard access can be refused; the text is selected either way.
        setP2pStatus('Copy it with Ctrl+C (Cmd+C on a Mac).');
      }
    });
  }
}



/* -------------------------------------------------------------- updates */

/**
 * Tell the person when a newer build exists.
 *
 * Deliberately quiet: if GitHub cannot be reached, or the version cannot be
 * worked out, nothing is shown at all. An update notice that appears when
 * there is no update is worse than no notice.
 */
/** What this build is, cached for the session. */
let buildInfo = null;

async function loadBuildInfo() {
  if (buildInfo) return buildInfo;
  try {
    buildInfo = await fetch('/version').then((r) => r.json());
  } catch {
    buildInfo = null;
  }
  return buildInfo;
}

async function announceUpdates({ force = false } = {}) {
  const build = await loadBuildInfo();
  if (!build?.version || !build?.repo) return null;

  const result = await checkForUpdate({
    repo: build.repo,
    current: build.version,
    force,
  });

  // Hide a bar left over from a check made before the update was applied.
  // Without this, pressing "Check for updates" could say you are up to date
  // while the bar above still claimed otherwise.
  if (!result.update) {
    const bar = $('update-bar');
    if (bar) bar.hidden = true;
    return result;
  }

  const bar = $('update-bar');
  const text = $('update-text');
  const link = $('update-link');
  if (!bar || !text || !link) return;

  text.textContent = `Version ${result.version} is available. You have ${build.version}.`;

  if (result.assetUrl) {
    link.href = result.assetUrl;
    link.textContent = 'Download it';
    // Straight to the file, so nobody has to find the right one on a
    // release page.
    link.setAttribute('download', '');
  } else {
    // No build for this platform, so send them to the page rather than to a
    // binary that will not run.
    link.href = result.releaseUrl;
    link.textContent = 'See the release';
    link.removeAttribute('download');
  }

  bar.hidden = false;

  // Offer the one-click path only where it will actually work. A button that
  // fails is worse than a download link that does not.
  await offerSelfUpdate(result.version);
  return result;
}

/**
 * Check on demand.
 *
 * Worth having as well as the automatic check, because that one is cached for
 * six hours and says nothing at all when you are up to date - so there is
 * otherwise no way to ask the question and get an answer.
 */
async function wireUpdateCheck() {
  const button = $('check-updates');
  const status = $('check-updates-status');
  if (!button) return;

  const build = await loadBuildInfo();
  if (status && build?.version) status.textContent = `Version ${build.version}`;

  button.addEventListener('click', async () => {
    button.disabled = true;
    const was = button.textContent;
    button.textContent = 'Checking...';
    if (status) status.textContent = '';

    const result = await announceUpdates({ force: true });

    button.disabled = false;
    button.textContent = was;

    if (!status) return;
    if (!result) {
      status.textContent = 'Could not check just now.';
    } else if (result.update) {
      status.textContent = `Version ${result.version} is available - see the bar at the top.`;
    } else if (result.reason) {
      status.textContent = result.reason;
    } else {
      status.textContent = `You are up to date (${build?.version ?? 'unknown'}).`;
    }
  });
}

/**
 * Show the "Update now" button, if this build can replace itself.
 *
 * It cannot when running from a build tree, where the next `cargo build` would
 * undo it, or from a folder it has no write access to.
 */
async function offerSelfUpdate(version) {
  let readiness;
  try {
    readiness = await fetch('/update/readiness').then((r) => r.json());
  } catch {
    return;
  }

  const button = $('update-now');
  if (!button) return;

  if (readiness?.status !== 'ready') {
    // Say why, quietly, rather than leaving a missing button unexplained.
    if (readiness?.reason) {
      const note = $('update-note');
      if (note) note.textContent = readiness.reason;
    }
    return;
  }

  button.hidden = false;
  button.addEventListener('click', () => applySelfUpdate(button, version), { once: true });
}

/** Download, verify and install the new version. */
async function applySelfUpdate(button, version) {
  const note = $('update-note');
  const setNote = (text) => {
    if (note) note.textContent = text;
  };

  button.disabled = true;
  button.textContent = 'Updating...';
  setNote(`Downloading ${version} and checking it against its published checksum.`);

  let result;
  try {
    const response = await fetch('/update/apply', { method: 'POST' });
    result = await response.json();
  } catch (err) {
    button.disabled = false;
    button.textContent = 'Update now';
    setNote(`The update could not be applied: ${err.message}`);
    return;
  }

  if (!result?.ok) {
    button.disabled = false;
    button.textContent = 'Update now';
    setNote(result?.error ?? 'The update could not be applied.');
    return;
  }

  // The new binary is in place, but this process is still the old one.
  button.textContent = 'Restart to finish';
  button.disabled = true;
  setNote(
    `Version ${result.version} is installed. Close this window and open the app ` +
      `again to use it. Your previous version was kept at ${result.previous} in ` +
      `case anything goes wrong.`,
  );

  const link = $('update-link');
  if (link) link.hidden = true;
}

/* --------------------------------------------------------- screen share */

/**
 * Every peer connection a screen share should go out over.
 *
 * A list rather than one connection, because the host holds one connection
 * per guest and a share has to reach all of them. A guest has exactly one
 * entry - the host - and sharing works the same way in both directions.
 */
const sharePeers = [];
let shareStream = null;
let shareSenders = [];
let shareStatsTimer = null;

/** Register a connection that a screen share should be sent over. */
function addSharePeer(pc) {
  if (!sharePeers.includes(pc)) sharePeers.push(pc);
  setShareAvailable(sharePeers.length > 0);

  // Somebody who joins mid-share should see it, not a blank panel.
  if (shareStream) sendStreamTo(pc, shareStream);
}

function removeSharePeer(pc) {
  const i = sharePeers.indexOf(pc);
  if (i >= 0) sharePeers.splice(i, 1);
  setShareAvailable(sharePeers.length > 0);
}

/** Attach the captured tracks to one connection, and return its video sender. */
function sendStreamTo(pc, stream) {
  const [video] = stream.getVideoTracks();
  const sender = video ? pc.addTrack(video, stream) : null;

  // Audio only comes through on some platform and capture-mode combinations.
  for (const audio of stream.getAudioTracks()) {
    pc.addTrack(audio, stream);
  }

  if (sender) shareSenders.push(sender);
  return sender;
}

function setShareAvailable(available) {
  const button = $('share-btn');
  if (button) button.disabled = !available;

  const hint = $('share-hint');
  if (hint && available) {
    hint.textContent =
      'Share any window - Stremio, a player, anything. Anyone connected can share.';
  }
}

function setShareStatus(text) {
  const node = $('share-status');
  if (node) node.textContent = text ?? '';
}


/** Offer the audio inputs that could go with a share. */
async function wireAudioSources() {
  const picker = $('audio-source');
  if (!picker) return;

  const sources = await listAudioSources();
  const preferred = preferredAudioSource(sources);

  picker.innerHTML = '';

  const none = document.createElement('option');
  none.value = '';
  none.textContent = sources.length === 0 ? 'No audio inputs found' : 'Whatever the picker gives';
  picker.appendChild(none);

  for (const source of sources) {
    const option = document.createElement('option');
    option.value = source.deviceId;
    option.textContent = source.isSystemAudio ? `${source.label} (system sound)` : source.label;
    picker.appendChild(option);
  }

  const saved = settings().audioSource;
  if (saved && sources.some((s) => s.deviceId === saved)) picker.value = saved;

  picker.addEventListener('change', () => saveSettings({ audioSource: picker.value }));

  const hint = $('audio-hint');
  if (hint) {
    hint.textContent = preferred
      ? `Pick "${preferred.label}" to send what your speakers are playing.`
      : 'Sharing a browser tab is the reliable way to send sound.';
  }
}

/** Share a window with everyone connected. Either side can do this. */
async function startSharing() {
  if (sharePeers.length === 0) {
    setShareStatus('Connect to someone first.');
    return;
  }

  if (!canCapture()) {
    setShareStatus(
      'This browser will not allow screen capture here. Open the app from the ' +
        'localhost address it printed, not from an IP address.',
    );
    return;
  }

  const quality = $('share-quality')?.value ?? DEFAULT_QUALITY;

  try {
    shareStream = await captureScreen({ quality });
    shareSenders = [];

    // A chosen input is added alongside whatever the picker gave us. On
    // Linux this is the only way to send what the speakers are playing.
    const chosenAudio = $('audio-source')?.value;
    if (chosenAudio) {
      const extra = await captureAudioSource(chosenAudio);
      if (extra) {
        for (const track of extra.getAudioTracks()) shareStream.addTrack(track);
        log.info('share', 'added the chosen audio source');
      } else {
        log.warn('share', 'the chosen audio source was refused');
      }
    }

    // Adding a track fires negotiationneeded, which the negotiator answers
    // over the data channel - no codes to swap.
    for (const pc of sharePeers) {
      sendStreamTo(pc, shareStream);
    }

    const preset = (await Promise.all(
      shareSenders.map((sender) => applyQuality(sender, quality)),
    ))[0] ?? QUALITY[quality] ?? QUALITY[DEFAULT_QUALITY];

    // Both of these are the difference between "this looks wrong" and knowing
    // why, so they are shown together rather than one overwriting the other.
    const notes = [
      describeShortfall(shareStream, quality),
      audioAdvice(shareStream),
    ].filter(Boolean);

    setShareStatus([`Sharing at up to ${preset.label}.`, ...notes].join(' '));
    log.info('share', `sharing at up to ${preset.label} with ${sharePeers.length} peer(s)`);

    // Stop tidily when the person uses the browser's own "stop sharing".
    // `track` is read from the stream here rather than inherited from the
    // single-peer version of this function, which is what it used to be -
    // removing that declaration left this line referring to nothing, and
    // every share threw a ReferenceError right after the tracks were added.
    for (const videoTrack of shareStream.getVideoTracks()) {
      videoTrack.addEventListener('ended', () => stopSharing());
    }

    $('share-btn').textContent = 'Stop sharing';
    startShareStats();
  } catch (err) {
    const message =
      err instanceof CaptureError ? err.message : `Screen sharing failed: ${err.message}`;

    // Tidy up first: `stopSharing` sets its own status, and doing it the
    // other way round overwrote the reason with "Not sharing." - which is
    // exactly how this failure managed to hide for so long.
    log.error('share', `${message}${err?.stack ? ` | ${err.stack.split('\n')[1] ?? ''}` : ''}`);
    stopSharing();
    setShareStatus(message);
  }
}

function stopSharing() {
  clearInterval(shareStatsTimer);
  shareStatsTimer = null;

  for (const pc of sharePeers) {
    for (const sender of shareSenders) {
      try {
        pc.removeTrack(sender);
      } catch {
        // The sender belongs to another connection, or the connection has
        // gone. Either way there is nothing to undo.
      }
    }
  }
  shareSenders = [];

  stopCapture(shareStream);
  shareStream = null;

  const button = $('share-btn');
  if (button) button.textContent = 'Share a window';
  setShareStatus('Not sharing.');
}

/**
 * Report what is actually going out.
 *
 * Without this, "it looks bad" has no explanation, and the usual cause - the
 * host's upload - cannot be seen from the guest's end at all.
 */
function startShareStats() {
  clearInterval(shareStatsTimer);

  shareStatsTimer = setInterval(async () => {
    const [pc] = sharePeers;
    if (!pc || !shareStream) return;

    const stats = await readOutboundStats(pc);
    if (!stats) return;

    const size = stats.width && stats.height ? `${stats.width}x${stats.height}` : '';
    const fps = stats.framesPerSecond ? `${Math.round(stats.framesPerSecond)}fps` : '';
    const limited =
      stats.qualityLimitation && stats.qualityLimitation !== 'none'
        ? ` - limited by ${stats.qualityLimitation}`
        : '';

    const delay = describeLatency(await readLatency(pc));

    const node = $('share-stats');
    if (node) {
      node.textContent = [[size, fps].filter(Boolean).join(' ') + limited, delay]
        .filter(Boolean)
        .join('  |  ');
    }
  }, 2000);
}

/** Guest: show the window the host is sharing. */
function showSharedScreen(stream) {
  const video = $('shared-video');
  if (!video) return;

  video.srcObject = stream;
  video.hidden = false;
  // The stream arrives without a gesture, so it has to start muted; the guest
  // unmutes with the control on the element.
  video.muted = true;
  video.play().catch(() => {
    setShareStatus('Click the shared video to start it.');
  });

  const wrap = $('shared-wrap');
  if (wrap) wrap.hidden = false;
  setShareStatus('Your friend is sharing their screen. Unmute it to hear sound.');
}

function wireShareUi() {
  const button = $('share-btn');
  if (button) {
    button.addEventListener('click', () => {
      if (shareStream) stopSharing();
      else startSharing();
    });
  }

  const quality = $('share-quality');
  if (quality) {
    for (const [key, preset] of Object.entries(QUALITY)) {
      const option = document.createElement('option');
      option.value = key;
      // The uplink figure is the one that decides whether a setting is
      // realistic, so it belongs in the choice rather than in a footnote.
      option.textContent = `${preset.label} - needs ~${requiredUplinkMbps(key)} Mbps up`;
      option.selected = key === DEFAULT_QUALITY;
      quality.appendChild(option);
    }

    // Changing quality mid-share takes effect without renegotiating.
    quality.addEventListener('change', async () => {
      if (shareSenders.length === 0) return;

      savePairing({ quality: quality.value });
      saveSettings({ quality: quality.value });

      const preset = (await Promise.all(
        shareSenders.map((sender) => applyQuality(sender, quality.value)),
      ))[0] ?? QUALITY[quality.value];
      const shortfall = shareStream ? describeShortfall(shareStream, quality.value) : null;

      setShareStatus(
        [`Sharing at up to ${preset.label}.`, shortfall].filter(Boolean).join(' '),
      );
    });
  }
}

/* ------------------------------------------------------ peer to peer */

/**
 * Hosting: this page owns the room, and guests reach it over a data channel.
 *
 * There is no signalling server, so the handshake is two codes passed by hand.
 */
let roomServer = null;
let hostConnections = 0;

async function startHosting() {
  setP2pBusy(true);
  setP2pStatus('Preparing your room...');

  try {
    // Only on the first invitation: a second one adds a guest to the room
    // that already exists rather than starting a new one.
    if (!roomServer) {
      roomServer = new RoomServer(roomId);
      useTransport(new LocalTransport(roomServer), 'hosting');
    }

    const { pc, channel, signal, iceComplete } = await createOffer({
      onConnection: (fresh) => watchForDiagnostics(fresh, 'peer (code, offering)'),
    });

    // A guest is only in the room once its channel is live.
    const guestId = `guest-${(hostConnections += 1)}`;
    keepLatencyLow(pc, { onTuned: (what) => log.info('latency', what) });
    addSharePeer(pc);

    // Anyone connected may share, so the host has to be able to receive too.
    onRemoteStream(pc, (stream) => showSharedScreen(stream));

    // Once the channel is open it doubles as a signalling channel, so starting
    // a screen share later needs no further code swapping.
    const negotiator = createNegotiator(pc, {
      send: (msg) => channel.send(JSON.stringify(msg)),
      polite: false,
      onError: (err) => setP2pStatus(`Could not renegotiate: ${err.message}`),
    });

    channel.addEventListener('close', () => removeSharePeer(pc));

    channel.addEventListener('open', () => {
      rememberThisSession(HOST);
      attachGuestChannel(roomServer, guestId, channel, {
        intercept: (msg) => {
          if (!isNegotiationMessage(msg)) return false;
          negotiator.handle(msg);
          return true;
        },
      });
      setP2pStatus(
        `${roomServer.room.memberList().length - 1} connected. ` +
          'Invite another friend with "Host a room" again.',
      );
      setConn(`hosting - ${sharePeers.length} connected`);
    });

    watchConnection(pc, ({ text, fatal }) => {
      setP2pStatus(text);
      if (fatal) setConn('connection failed', true);
    });

    await showCode(
      await encodeSignal(signal),
      'Send this code to your friend, then paste their reply below.',
    );

    if (!iceComplete) {
      setP2pStatus(
        'Your network was slow to report its address, so this code may be ' +
          'incomplete. If it will not connect, try again.',
      );
    }

    // Wait for the answer the friend pastes back.
    awaitAnswer(pc);
  } catch (err) {
    setP2pStatus(`Could not start hosting: ${err.message}`);
  } finally {
    setP2pBusy(false);
  }
}

function awaitAnswer(pc) {
  showPaste('Paste your friend\u2019s reply code', async (code) => {
    const answer = expectKind(await decodeSignal(code), ANSWER);
    await acceptAnswer(pc, answer);
    setP2pStatus('Reply accepted - connecting...');
  });
}

/**
 * Joining: the host owns the room, and we reach it over a data channel.
 */
async function startJoining() {
  showPaste('Paste the code your friend sent you', async (code) => {
    const offer = expectKind(await decodeSignal(code), OFFER);
    setP2pStatus('Working out how to reach them...');

    const { pc, signal, iceComplete } = await acceptOffer(offer, {
      onConnection: (fresh) => watchForDiagnostics(fresh, 'peer (code, answering)'),
      onChannel: (channel) => {
        const negotiator = createNegotiator(pc, {
          send: (msg) => channel.send(JSON.stringify(msg)),
          // The guest gives way if both sides ever offer at once.
          polite: true,
          onError: (err) => setP2pStatus(`Could not renegotiate: ${err.message}`),
        });

        channel.addEventListener('open', () => {
          rememberThisSession(GUEST);
          addSharePeer(pc);
          useTransport(
            new PeerTransport(channel, {
              intercept: (msg) => {
                if (!isNegotiationMessage(msg)) return false;
                negotiator.handle(msg);
                return true;
              },
            }),
            'connected to host',
          );
          setP2pStatus('Connected.');
        });
        channel.addEventListener('close', () => {
          stopPinging();
          removeSharePeer(pc);
          setConn('host disconnected', true);
        });
      },
    });

    keepLatencyLow(pc, { onTuned: (what) => log.info('latency', what) });

    // The host may start sharing at any point; the track simply arrives.
    onRemoteStream(pc, (stream) => showSharedScreen(stream));

    watchConnection(pc, ({ text, fatal }) => {
      setP2pStatus(text);
      if (fatal) setConn('connection failed', true);
    });

    await showCode(
      await encodeSignal(signal),
      'Send this reply code back to your friend. The video starts once they paste it.',
    );

    if (!iceComplete) {
      setP2pStatus('Your network was slow to respond; if it will not connect, try again.');
    }
  });
}

/* --------------------------------------------------------------- boot */

function displayName() {
  const value = $('my-name').value.trim();
  return value || 'Guest';
}

$('my-name').addEventListener('change', () => {
  const name = $('my-name').value.trim();

  localStorage.setItem(NAME_KEY, name);
  saveSettings({ name });
  send({ type: 'join', name: displayName() });
});

/**
 * Fill the page in from the settings file.
 *
 * `localStorage` is still read as a fallback, so nothing is lost for anyone
 * upgrading from a version that only knew about it, or whose settings file
 * cannot be read.
 */
async function applySavedSettings() {
  const saved = await loadSettings();

  const name = $('my-name');
  if (name) name.value = saved.name ?? localStorage.getItem(NAME_KEY) ?? '';

  const room = $('relay-room');
  if (room && saved.room) room.value = saved.room;

  const relay = $('relay-url');
  if (relay && saved.relay) relay.value = saved.relay;

  const quality = $('share-quality');
  if (quality && saved.quality && [...quality.options].some((o) => o.value === saved.quality)) {
    quality.value = saved.quality;
  }
}

$('load-form').addEventListener('submit', (e) => {
  e.preventDefault();
  cmdLoad($('url-input').value);
  $('url-input').value = '';
});

$('btn-play').addEventListener('click', cmdToggle);
$('btn-back').addEventListener('click', () => cmdSeekTo(player.getCurrentTime() - 10));
$('btn-fwd').addEventListener('click', () => cmdSeekTo(player.getCurrentTime() + 10));

$('btn-resync').addEventListener('click', () => {
  if (!playerReady || !state.video_id) return;
  const target = expectedPosition();
  player.seekTo(target, true);
  sendCommand({ kind: 'seek', position: target });
});

$('progress').addEventListener('click', (e) => {
  if (!playerReady || !state.video_id) return;
  const dur = player.getDuration() || 0;
  if (!dur) return;
  const rect = $('progress').getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  cmdSeekTo(frac * dur);
});

$('rate').addEventListener('change', (e) => cmdRate(parseFloat(e.target.value)));

$('volume').addEventListener('input', (e) => {
  if (player) player.setVolume(Number(e.target.value));
});

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  send({ type: 'chat', text: text });
  input.value = '';
});

/**
 * Copy a link to this room for someone on the same network.
 *
 * It used to copy `location.href`, which is a `localhost` address and
 * therefore no use to anybody but you. Now it copies this machine's address
 * on the local network, and the button says plainly that this is all it is
 * good for - a friend somewhere else needs the connection code, not a link.
 */
async function wireLocalLink() {
  const button = $('copy-link');
  if (!button) return;

  const build = await loadBuildInfo();
  const ip = build?.lan_ip;

  if (!ip) {
    // No network address worth offering, so do not offer one.
    button.hidden = true;
    return;
  }

  const url = `http://${ip}:${location.port}/room/${encodeURIComponent(roomId)}`;
  button.title = `${url} - only works for someone on your network`;

  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      flash('Link copied - works for people on your network');
    } catch {
      flash(url);
    }
  });
}

setInterval(() => {
  $('clock').textContent =
    clockRtt == null ? '' : 'clock ~' + Math.round(clockRtt / 2) + 'ms off';
}, 1000);

captureDiagnostics();
keepAlive();
log.info('app', 'started');
loadYouTubeApi();
wireP2pUi();
wireShareUi();
wireAudioSources();
setShareAvailable(false);
announceUpdates();
wireUpdateCheck();
wireLocalLink();
wireRelayUi();
applySavedSettings();
wireShortcuts();
wireLogPanel();
renderPairing();
restoreQuality();
connect();
setInterval(watchdog, TICK_MS);
render();
