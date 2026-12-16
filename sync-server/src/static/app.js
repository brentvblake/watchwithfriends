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

'use strict';

/* --------------------------------------------------------------- config */

const TICK_MS = 400; // watchdog interval
const DRIFT_S = 1.5; // |drift| above this triggers a correction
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
const roomId = sanitizeRoomId(fromPath || fromQuery || 'main');

const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const WS_URL = wsProto + '//' + location.host + '/ws/' + encodeURIComponent(roomId);

$('room-id').textContent = roomId;
document.title = 'Watch Party - ' + roomId;

/* ---------------------------------------------------------------- state */

let ws = null;
let peerId = null;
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
let clockOffset = 0;
let clockRtt = null;
let endedReported = false;
let flashTimer = null;

/* --------------------------------------------------------------- clock */

const serverNow = () => Date.now() + clockOffset;

function sendPing() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ping', client_time: Date.now() }));
  }
}

function onPong(clientTime, serverTime) {
  const now = Date.now();
  const rtt = now - clientTime;
  if (!(rtt >= 0) || rtt > 30000) return;

  const offset = serverTime + rtt / 2 - now;
  clockRtt = rtt;
  clockOffset = clockOffset === 0 ? offset : clockOffset * 0.8 + offset * 0.2;
}

function expectedPosition() {
  if (!state.video_id) return 0;
  if (!state.playing) return state.position;
  const elapsed = ((serverNow() - state.updated_at) / 1000) * state.rate;
  return Math.max(0, state.position + elapsed);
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
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

function sendCommand(cmd) {
  send({ type: 'command', command: cmd });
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

  if (Math.abs(player.getCurrentTime() - target) > DRIFT_S) {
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

  if (Math.abs(actual - target) > DRIFT_S) {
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
  const ul = $('members');
  ul.innerHTML = '';

  for (const m of members) {
    const li = document.createElement('li');
    li.textContent = m.name;
    if (m.id === peerId) li.classList.add('me');
    ul.appendChild(li);
  }

  $('count').textContent = String(members.length);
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
      state = msg.state;
      currentVideoId = null; // force a fresh cue of whatever is playing
      clockOffset = 0;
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

function connect() {
  setConn('connecting...');

  let sock;
  try {
    sock = new WebSocket(WS_URL);
  } catch (err) {
    setConn('websocket unavailable', true);
    return;
  }

  ws = sock;

  sock.onopen = () => {
    setConn('connected');
    send({ type: 'join', name: displayName() });
    sendPing();
    clearInterval(pingTimer);
    pingTimer = setInterval(sendPing, PING_MS);
  };

  sock.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (err) {
      return;
    }
    handle(msg);
  };

  sock.onclose = () => {
    clearInterval(pingTimer);
    pingTimer = null;
    if (ws === sock) {
      ws = null;
      setConn('offline - retrying...', true);
      setTimeout(connect, RECONNECT_MS);
    }
  };

  sock.onerror = () => {
    /* onclose always follows, nothing to do here */
  };
}

/* --------------------------------------------------------------- boot */

function displayName() {
  const value = $('my-name').value.trim();
  return value || 'Guest';
}

$('my-name').value = localStorage.getItem(NAME_KEY) || '';
$('my-name').addEventListener('change', () => {
  localStorage.setItem(NAME_KEY, $('my-name').value.trim());
  if (ws && ws.readyState === WebSocket.OPEN) {
    send({ type: 'join', name: displayName() });
  }
});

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

$('copy-link').addEventListener('click', () => {
  const url = location.href;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard
      .writeText(url)
      .then(() => flash('Invite link copied'))
      .catch(() => flash(url));
  } else {
    flash(url);
  }
});

setInterval(() => {
  $('clock').textContent =
    clockRtt == null ? '' : 'clock ~' + Math.round(clockRtt / 2) + 'ms off';
}, 1000);

loadYouTubeApi();
connect();
setInterval(watchdog, TICK_MS);
render();
