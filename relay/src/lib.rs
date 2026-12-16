//! A signalling relay: the smallest thing that lets two browsers find each
//! other.
//!
//! Two machines behind home routers cannot introduce themselves. This does
//! the introduction and then gets out of the way:
//!
//!   - It carries **only** the WebRTC handshake - two SDP blobs and some ICE
//!     candidates, a few kilobytes per session. Video and audio never touch
//!     it; those go directly between the two browsers.
//!   - It stores **nothing**. A room exists only while someone is connected
//!     to it, so there is no database, no history and nothing to leak. A
//!     "saved room" is just a name both people remember.
//!   - It does not read what it forwards. The only field it looks at is `to`,
//!     which says who a message is for.
//!
//! That is the whole design, and it is why this fits in a free tier
//! comfortably: a session costs a handful of small messages.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tracing::{info, warn};
use uuid::Uuid;

/// Longest room name accepted, matching the app's own limit.
pub const MAX_ROOM_ID_LEN: usize = 64;

/// Largest message forwarded. An SDP offer with candidates is a few KB; this
/// leaves generous headroom while stopping the relay being used to shift
/// anything substantial.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// Most peers in one room. A watch party is a handful of people, and a cap
/// stops one room being used as a general-purpose message bus.
pub const MAX_PEERS_PER_ROOM: usize = 8;

type Sink = mpsc::Sender<String>;

/// One attached socket, with the order it arrived in.
///
/// Order matters to the app, not to the relay: the peer that was there first
/// owns the playback timeline, so `hello` has to list peers oldest first. A
/// plain hash map would hand back an arbitrary order and the room would pick
/// a different authority on different days.
#[derive(Clone)]
struct Member {
    seq: u64,
    sink: Sink,
}

/// Live rooms. Nothing is persisted: a room is the set of sockets currently
/// attached to a name.
#[derive(Default)]
pub struct Rooms {
    inner: Mutex<HashMap<String, HashMap<String, Member>>>,
    next_seq: std::sync::atomic::AtomicU64,
}

impl Rooms {
    pub fn new() -> Self {
        Self::default()
    }

    /// Add a peer. Returns the peers already present, oldest first, or `None`
    /// if the room is full.
    pub fn join(&self, room: &str, peer: &str, sink: Sink) -> Option<Vec<String>> {
        let seq = self
            .next_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        let mut rooms = self.inner.lock().expect("rooms poisoned");
        let members = rooms.entry(room.to_string()).or_default();

        if members.len() >= MAX_PEERS_PER_ROOM {
            return None;
        }

        let mut existing: Vec<(u64, String)> = members
            .iter()
            .map(|(id, m)| (m.seq, id.clone()))
            .collect();
        existing.sort_by_key(|(seq, _)| *seq);

        members.insert(peer.to_string(), Member { seq, sink });

        Some(existing.into_iter().map(|(_, id)| id).collect())
    }

    /// Remove a peer, discarding the room once it is empty.
    pub fn leave(&self, room: &str, peer: &str) {
        let mut rooms = self.inner.lock().expect("rooms poisoned");

        if let Some(members) = rooms.get_mut(room) {
            members.remove(peer);
            if members.is_empty() {
                rooms.remove(room);
            }
        }
    }

    /// Everyone in a room except `peer`.
    pub fn others(&self, room: &str, peer: &str) -> Vec<(String, Sink)> {
        self.inner
            .lock()
            .expect("rooms poisoned")
            .get(room)
            .map(|members| {
                members
                    .iter()
                    .filter(|(id, _)| id.as_str() != peer)
                    .map(|(id, m)| (id.clone(), m.sink.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// One specific peer's sink.
    pub fn peer(&self, room: &str, peer: &str) -> Option<Sink> {
        self.inner
            .lock()
            .expect("rooms poisoned")
            .get(room)
            .and_then(|members| members.get(peer).map(|m| m.sink.clone()))
    }

    pub fn room_count(&self) -> usize {
        self.inner.lock().expect("rooms poisoned").len()
    }

    pub fn peer_count(&self, room: &str) -> usize {
        self.inner
            .lock()
            .expect("rooms poisoned")
            .get(room)
            .map(|m| m.len())
            .unwrap_or(0)
    }
}

/// Room names go in URLs, so keep them boring.
pub fn valid_room_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ROOM_ID_LEN
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[derive(Clone)]
pub struct AppState {
    pub rooms: Arc<Rooms>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            rooms: Arc::new(Rooms::new()),
        }
    }
}

pub fn app() -> Router {
    app_with_state(AppState::default())
}

pub fn app_with_state(state: AppState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/healthz", get(healthz))
        .route("/r/:room", get(ws_handler))
        .with_state(state)
}

async fn index() -> &'static str {
    "Watch Party signalling relay. It forwards connection handshakes and \
     nothing else - no video passes through here, and nothing is stored."
}

async fn healthz() -> &'static str {
    "ok"
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(room): Path<String>,
) -> Response {
    if !valid_room_id(&room) {
        return (
            StatusCode::BAD_REQUEST,
            "room name must be 1-64 chars of [a-z0-9_-]",
        )
            .into_response();
    }

    ws.on_upgrade(move |socket| handle_socket(socket, state, room))
}

async fn handle_socket(socket: WebSocket, state: AppState, room: String) {
    let peer_id = Uuid::new_v4().to_string();
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<String>(64);

    let Some(existing) = state.rooms.join(&room, &peer_id, tx.clone()) else {
        let _ = sink
            .send(Message::Text(
                serde_json::json!({ "type": "error", "message": "that room is full" })
                    .to_string(),
            ))
            .await;
        return;
    };

    info!(room = %room, peer = %peer_id, "peer joined");

    // Tell the newcomer who is already here, so it knows whether to make an
    // offer or wait for one.
    let hello = serde_json::json!({
        "type": "hello",
        "peer_id": peer_id,
        "peers": existing,
    });
    let _ = tx.send(hello.to_string()).await;

    // And tell everyone else somebody arrived.
    announce(
        &state,
        &room,
        &peer_id,
        serde_json::json!({ "type": "peer-joined", "peer_id": peer_id }),
    )
    .await;

    let mut send_task = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(Message::Text(text)).await.is_err() {
                break;
            }
        }
    });

    let room_in = room.clone();
    let peer_in = peer_id.clone();
    let state_in = state.clone();

    let mut recv_task = tokio::spawn(async move {
        while let Some(frame) = stream.next().await {
            let Ok(Message::Text(text)) = frame else {
                match frame {
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => continue,
                }
            };

            if text.len() > MAX_MESSAGE_BYTES {
                warn!(peer = %peer_in, bytes = text.len(), "message too large, dropped");
                continue;
            }

            // The only field read is `to`. Everything else is forwarded
            // verbatim: the relay has no business understanding a handshake.
            let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&text) else {
                continue;
            };

            let to = value
                .get("to")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            // Stamp the sender so the far side knows who to answer, and so a
            // peer cannot claim to be somebody else.
            value["from"] = serde_json::Value::String(peer_in.clone());
            let payload = value.to_string();

            match to {
                Some(target) => {
                    if let Some(sink) = state_in.rooms.peer(&room_in, &target) {
                        let _ = sink.send(payload).await;
                    }
                }
                None => {
                    for (_, sink) in state_in.rooms.others(&room_in, &peer_in) {
                        let _ = sink.send(payload.clone()).await;
                    }
                }
            }
        }
    });

    tokio::select! {
        _ = &mut send_task => {}
        _ = &mut recv_task => {}
    }

    send_task.abort();
    recv_task.abort();

    state.rooms.leave(&room, &peer_id);
    announce(
        &state,
        &room,
        &peer_id,
        serde_json::json!({ "type": "peer-left", "peer_id": peer_id }),
    )
    .await;

    info!(room = %room, peer = %peer_id, "peer left");
}

async fn announce(state: &AppState, room: &str, from: &str, message: serde_json::Value) {
    let text = message.to_string();
    for (_, sink) in state.rooms.others(room, from) {
        let _ = sink.send(text.clone()).await;
    }
}
