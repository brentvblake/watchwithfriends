//! The watch-party server as a library, so tests can drive the real router
//! instead of a copy of it.

pub mod protocol;
pub mod liveness;
pub mod room;
pub mod settings;
pub mod update;

use std::sync::Arc;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{Html, IntoResponse, Json, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::broadcast;
use tracing::{info, warn};
use uuid::Uuid;

use crate::protocol::{ClientMessage, ServerMessage};
use crate::room::{now_millis, RoomManager};

/// The web client is compiled into the binary so the server is a single
/// self-contained executable on both Windows and Linux.
pub const INDEX_HTML: &str = include_str!("static/index.html");
pub const APP_JS: &str = include_str!("static/app.js");
pub const HANDSHAKE_JS: &str = include_str!("static/handshake.js");
pub const PEER_JS: &str = include_str!("static/peer.js");
pub const TRANSPORT_JS: &str = include_str!("static/transport.js");
pub const ROOM_STATE_JS: &str = include_str!("static/room-state.js");
pub const NEGOTIATION_JS: &str = include_str!("static/negotiation.js");
pub const SCREEN_JS: &str = include_str!("static/screen.js");
pub const PAIRING_JS: &str = include_str!("static/pairing.js");
pub const RENDEZVOUS_JS: &str = include_str!("static/rendezvous.js");
pub const SETTINGS_JS: &str = include_str!("static/settings.js");
pub const SHORTCUTS_JS: &str = include_str!("static/shortcuts.js");
pub const LOG_JS: &str = include_str!("static/log.js");
pub const LATENCY_JS: &str = include_str!("static/latency.js");
pub const UPDATE_JS: &str = include_str!("static/update.js");
pub const SYNC_MATH_JS: &str = include_str!("static/sync-math.js");
pub const STYLE_CSS: &str = include_str!("static/style.css");

/// The app's mark: a line drawing on a transparent background.
///
/// Two inks rather than one, because a transparent mark has to suit whatever
/// it lands on - white for dark tab bars and the app's own header, black for
/// light ones. The page picks with a `prefers-color-scheme` media query.
pub const ICON_PNG: &[u8] = include_bytes!("static/icon.png");
pub const ICON_ON_LIGHT_PNG: &[u8] = include_bytes!("static/icon-on-light.png");

/// The program icon, as opposed to the mark used inside the app.
///
/// It has a plate behind it, because a desktop menu, a taskbar or a file
/// listing may be any colour, and a bare white line drawing disappears on
/// half of them. The same image is embedded in the Windows `.exe`.
pub const ICON_APP_PNG: &[u8] = include_bytes!("static/icon-app.png");

/// Icons an app window uses, which come from the manifest rather than the
/// favicon. Without them Chrome draws a letter on a coloured circle instead.
pub const ICON_192_PNG: &[u8] = include_bytes!("static/icon-192.png");
pub const ICON_512_PNG: &[u8] = include_bytes!("static/icon-512.png");
pub const ICON_MASKABLE_PNG: &[u8] = include_bytes!("static/icon-maskable.png");

/// Tells the browser this is an application, not just a page.
pub const MANIFEST: &str = include_str!("static/manifest.webmanifest");

/// Where this build came from, for the update check. Changing the fork or the
/// account means changing this.
pub const REPO: &str = "brentvblake/watchwithfriends";

/// The signalling relay this build ships with, baked in at compile time.
///
/// Set `WATCH_PARTY_RELAY` when building and every copy of the app carries it,
/// so only the person who deployed the relay ever types its address. Friends
/// download the app and type a room name - nothing else.
///
/// Unset, the app falls back to asking, and to the code exchange.
pub const DEFAULT_RELAY: Option<&str> = option_env!("WATCH_PARTY_RELAY");

/// Longest display name we keep; longer ones are truncated.
pub const MAX_NAME_LEN: usize = 24;

/// Longest chat message we relay; longer ones are truncated.
pub const MAX_CHAT_LEN: usize = 500;

/// Longest room id we accept in a URL.
pub const MAX_ROOM_ID_LEN: usize = 32;

#[derive(Clone)]
pub struct AppState {
    pub rooms: Arc<RoomManager>,

    /// Whether anybody still has the app open. See `liveness`.
    pub liveness: crate::liveness::Liveness,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            rooms: Arc::new(RoomManager::new()),
            liveness: crate::liveness::Liveness::new(),
        }
    }
}

/// Build the router with a fresh, empty set of rooms.
pub fn app() -> Router {
    app_with_state(AppState::default())
}

/// Build the router over existing state, so a test can inspect the rooms it
/// hands in.
pub fn app_with_state(state: AppState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/room/:id", get(index))
        .route("/app.js", get(app_js))
        .route("/handshake.js", get(handshake_js))
        .route("/peer.js", get(peer_js))
        .route("/transport.js", get(transport_js))
        .route("/room-state.js", get(room_state_js))
        .route("/negotiation.js", get(negotiation_js))
        .route("/screen.js", get(screen_js))
        .route("/pairing.js", get(pairing_js))
        .route("/rendezvous.js", get(rendezvous_js))
        .route("/settings.js", get(settings_js))
        .route("/shortcuts.js", get(shortcuts_js))
        .route("/log.js", get(log_js))
        .route("/latency.js", get(latency_js))
        .route("/update.js", get(update_js))
        .route("/sync-math.js", get(sync_math_js))
        .route("/style.css", get(style_css))
        .route("/icon.png", get(icon_png))
        .route("/icon-on-light.png", get(icon_on_light_png))
        .route("/icon-192.png", get(icon_192_png))
        .route("/icon-512.png", get(icon_512_png))
        .route("/icon-maskable.png", get(icon_maskable_png))
        .route("/manifest.webmanifest", get(manifest))
        .route("/healthz", get(healthz))
        .route("/alive", axum::routing::post(alive))
        .route("/goodbye", axum::routing::post(goodbye))
        .route("/version", get(version))
        .route(
            "/settings",
            get(read_settings).put(write_settings),
        )
        .route("/update/readiness", get(update_readiness))
        .route("/update/apply", axum::routing::post(update_apply))
        .route("/rooms", get(list_rooms))
        .route("/ws/:id", get(ws_handler))
        .with_state(state)
}

/// Room ids are used in URLs and as map keys, so keep them boring.
pub fn valid_room_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub async fn index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn app_js() -> Response {
    asset_response(APP_JS, "application/javascript; charset=utf-8")
}

async fn handshake_js() -> Response {
    asset_response(HANDSHAKE_JS, "application/javascript; charset=utf-8")
}

async fn peer_js() -> Response {
    asset_response(PEER_JS, "application/javascript; charset=utf-8")
}

async fn transport_js() -> Response {
    asset_response(TRANSPORT_JS, "application/javascript; charset=utf-8")
}

async fn room_state_js() -> Response {
    asset_response(ROOM_STATE_JS, "application/javascript; charset=utf-8")
}

async fn negotiation_js() -> Response {
    asset_response(NEGOTIATION_JS, "application/javascript; charset=utf-8")
}

async fn screen_js() -> Response {
    asset_response(SCREEN_JS, "application/javascript; charset=utf-8")
}

async fn latency_js() -> Response {
    asset_response(LATENCY_JS, "application/javascript; charset=utf-8")
}

async fn log_js() -> Response {
    asset_response(LOG_JS, "application/javascript; charset=utf-8")
}

async fn shortcuts_js() -> Response {
    asset_response(SHORTCUTS_JS, "application/javascript; charset=utf-8")
}

async fn settings_js() -> Response {
    asset_response(SETTINGS_JS, "application/javascript; charset=utf-8")
}

async fn rendezvous_js() -> Response {
    asset_response(RENDEZVOUS_JS, "application/javascript; charset=utf-8")
}

async fn pairing_js() -> Response {
    asset_response(PAIRING_JS, "application/javascript; charset=utf-8")
}

async fn update_js() -> Response {
    asset_response(UPDATE_JS, "application/javascript; charset=utf-8")
}

async fn sync_math_js() -> Response {
    asset_response(SYNC_MATH_JS, "application/javascript; charset=utf-8")
}

async fn icon_png() -> Response {
    png_response(ICON_PNG)
}

async fn icon_on_light_png() -> Response {
    png_response(ICON_ON_LIGHT_PNG)
}

async fn icon_192_png() -> Response {
    png_response(ICON_192_PNG)
}

async fn icon_512_png() -> Response {
    png_response(ICON_512_PNG)
}

async fn icon_maskable_png() -> Response {
    png_response(ICON_MASKABLE_PNG)
}

/// Served with its own media type, which the browser checks before using it.
async fn manifest() -> Response {
    asset_response(MANIFEST, "application/manifest+json; charset=utf-8")
}

fn png_response(bytes: &'static [u8]) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
    (headers, bytes).into_response()
}

async fn style_css() -> Response {
    asset_response(STYLE_CSS, "text/css; charset=utf-8")
}

/// Serve a compiled-in asset with an explicit content type.
fn asset_response(body: &'static str, content_type: &'static str) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));

    (headers, body).into_response()
}

async fn healthz() -> &'static str {
    "ok"
}

/// A page saying it is still open.
///
/// Sent a few times a minute, whichever transport the page is using - once a
/// peer-to-peer room is joined the page closes its WebSocket to this server,
/// so counting sockets would have shut the program down mid-session.
async fn alive(State(state): State<AppState>) -> &'static str {
    state.liveness.touch();
    "ok"
}

/// A page saying it is closing, so there is no need to wait out the timeout.
async fn goodbye(State(state): State<AppState>) -> &'static str {
    state.liveness.farewell();
    "ok"
}

/// Best-effort LAN address of this machine, for the link friends will open.
///
/// Connecting a UDP socket sends no packets; it just asks the OS which local
/// address it would route from, which is the address friends can reach.
pub fn lan_ip() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    socket.local_addr().ok().map(|addr| addr.ip())
}

/// Read the settings file.
///
/// A missing file is not an error; a corrupt one is reported, because
/// silently starting from nothing would look like losing your settings.
async fn read_settings() -> Response {
    let Some(path) = crate::settings::settings_path() else {
        return Json(crate::settings::Settings::default()).into_response();
    };

    match crate::settings::load_from(&path) {
        Ok(settings) => Json(settings).into_response(),
        Err(message) => {
            warn!(error = %message, "could not read settings");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": message })),
            )
                .into_response()
        }
    }
}

/// Update the settings file, keeping anything the request leaves out.
async fn write_settings(Json(update): Json<crate::settings::Settings>) -> Response {
    let Some(path) = crate::settings::settings_path() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "no config directory on this system" })),
        )
            .into_response();
    };

    // Read first so a partial update does not wipe the rest.
    let existing = crate::settings::load_from(&path).unwrap_or_default();
    let merged = existing.merge(update);

    match crate::settings::save_to(&path, &merged) {
        Ok(()) => Json(merged).into_response(),
        Err(message) => {
            warn!(error = %message, "could not save settings");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": message })),
            )
                .into_response()
        }
    }
}

/// Whether this build can replace itself, and why not if it cannot.
async fn update_readiness() -> Json<serde_json::Value> {
    let readiness = match std::env::current_exe() {
        Ok(path) => crate::update::readiness(&path),
        Err(err) => crate::update::Readiness::Refused {
            reason: format!("Could not find this program on disk: {err}"),
        },
    };

    Json(serde_json::to_value(readiness).unwrap_or_else(|_| serde_json::json!({})))
}

/// Replace this program with the newest release.
///
/// Takes no parameters at all, deliberately: the download URL is worked out
/// server-side from the GitHub release, so a page cannot talk the program into
/// fetching something else.
async fn update_apply() -> Response {
    match crate::update::apply_update(env!("CARGO_PKG_VERSION")).await {
        Ok(applied) => {
            info!(version = %applied.version, "updated; restart required");
            Json(serde_json::json!({
                "ok": true,
                "version": applied.version,
                "previous": applied.previous,
                "restart_required": applied.restart_required,
            }))
            .into_response()
        }
        Err(err) => {
            warn!(error = %err, "update failed");
            (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "ok": false, "error": err.to_string() })),
            )
                .into_response()
        }
    }
}

/// What this build is, so the page can ask GitHub whether it is behind.
///
/// Taken from the crate version, which the release workflow checks against the
/// pushed tag - otherwise the two drift and the app nags about an update that
/// does not exist.
async fn version() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "repo": REPO,
        // Only reachable by someone on the same network. The page labels it
        // as such, because a `localhost` link - which is what the invite
        // button used to copy - is no use to anyone but yourself.
        "lan_ip": lan_ip().map(|ip| ip.to_string()),
        // Baked in at build time, so friends never have to type it.
        "relay": DEFAULT_RELAY,
    }))
}

async fn list_rooms(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "rooms": state.rooms.list() }))
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(room_id): Path<String>,
) -> Response {
    if !valid_room_id(&room_id) {
        return (
            StatusCode::BAD_REQUEST,
            "room id must be 1-32 chars of [a-z0-9_-]",
        )
            .into_response();
    }

    ws.on_upgrade(move |socket| handle_socket(socket, state, room_id))
}

async fn handle_socket(socket: WebSocket, state: AppState, room_id: String) {
    let room = state.rooms.join(&room_id);
    room.connect();
    let peer_id = Uuid::new_v4().to_string();

    let (mut sink, mut stream) = socket.split();
    let mut rx = room.subscribe();

    // Messages addressed to this peer alone. These must never reach the rest
    // of the room, so they travel on a private channel instead of `room.tx`.
    let (direct_tx, mut direct_rx) = tokio::sync::mpsc::channel::<ServerMessage>(16);

    // Outgoing: everything the room broadcasts, plus anything sent to us directly.
    let mut send_task = tokio::spawn(async move {
        loop {
            let msg = tokio::select! {
                direct = direct_rx.recv() => match direct {
                    Some(msg) => msg,
                    None => break,
                },
                received = rx.recv() => match received {
                    Ok(msg) => msg,
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        warn!(lagged = n, "dropped messages for a slow client");
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            };

            let Ok(text) = serde_json::to_string(&msg) else {
                continue;
            };
            if sink.send(Message::Text(text)).await.is_err() {
                break;
            }
        }
    });

    // Incoming: commands, chat and clock probes.
    let room_in = room.clone();
    let peer_in = peer_id.clone();
    let mut recv_task = tokio::spawn(async move {
        let mut joined = false;

        while let Some(frame) = stream.next().await {
            match frame {
                Ok(Message::Text(text)) => match serde_json::from_str::<ClientMessage>(&text) {
                    Ok(ClientMessage::Join { name }) => {
                        let name = name.trim().chars().take(24).collect::<String>();
                        let name = if name.is_empty() {
                            "Guest".to_string()
                        } else {
                            name
                        };

                        room_in.add_member(&peer_in, name);

                        // Only greet the peer once, on its first join.
                        if !joined {
                            joined = true;
                            info!(room = %room_in.id, peer = %peer_in, "peer joined");
                            // `send` is async: the future has to be awaited
                            // or the message is silently never delivered.
                            let _ = direct_tx
                                .send(ServerMessage::Welcome {
                                    room: room_in.id.clone(),
                                    peer_id: peer_in.clone(),
                                    server_time: now_millis(),
                                    state: room_in.snapshot(),
                                    members: room_in.member_list(),
                                    host: room_in.host(),
                                })
                                .await;
                        }
                    }
                    Ok(ClientMessage::Command(cmd)) => {
                        room_in.apply(&peer_in, cmd);
                    }
                    Ok(ClientMessage::Chat { text }) => {
                        let clean: String = text.trim().chars().take(500).collect();
                        if !clean.is_empty() {
                            room_in.chat(&peer_in, clean);
                        }
                    }
                    Ok(ClientMessage::Ping { client_time }) => {
                        let _ = direct_tx
                            .send(ServerMessage::Pong {
                                client_time,
                                server_time: now_millis(),
                            })
                            .await;
                    }
                    Ok(ClientMessage::Leave) => break,
                    Err(e) => {
                        warn!(peer = %peer_in, error = %e, "ignoring malformed message");
                    }
                },
                Ok(Message::Binary(_)) => {}
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => {}
                Ok(Message::Close(_)) | Err(_) => break,
            }
        }

        if joined {
            room_in.remove_member(&peer_in);
            info!(room = %room_in.id, peer = %peer_in, "peer left");
        }
    });

    // Whichever side finishes first, tear the other one down.
    tokio::select! {
        _ = &mut send_task => {}
        _ = &mut recv_task => {}
    }

    send_task.abort();
    recv_task.abort();

    room.disconnect();
    drop(room);
    state.rooms.release(&room_id);
}
