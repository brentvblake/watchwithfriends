mod protocol;
mod room;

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
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::broadcast;
use tracing::{info, warn};
use uuid::Uuid;

use crate::protocol::{ClientMessage, ServerMessage};
use crate::room::{now_millis, RoomManager};

/// The web client is compiled into the binary so the server is a single
/// self-contained executable on both Windows and Linux.
const INDEX_HTML: &str = include_str!("static/index.html");
const APP_JS: &str = include_str!("static/app.js");
const STYLE_CSS: &str = include_str!("static/style.css");

#[derive(Parser, Debug)]
#[command(name = "sync-server", version, about = "Synchronised YouTube watch-party server")]
struct Args {
    /// Address to bind to.
    #[arg(long, default_value = "0.0.0.0")]
    host: String,

    /// Port to bind to.
    #[arg(short, long, default_value_t = 8080)]
    port: u16,
}

#[derive(Clone)]
struct AppState {
    rooms: Arc<RoomManager>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "sync_server=info".into()),
        )
        .init();

    let args = Args::parse();

    let state = AppState {
        rooms: Arc::new(RoomManager::new()),
    };

    let app = Router::new()
        .route("/", get(index))
        .route("/room/:id", get(index))
        .route("/app.js", get(app_js))
        .route("/style.css", get(style_css))
        .route("/healthz", get(healthz))
        .route("/rooms", get(list_rooms))
        .route("/ws/:id", get(ws_handler))
        .with_state(state);

    let addr = format!("{}:{}", args.host, args.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    info!("watch-party server listening on http://{addr}");

    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;

    info!("shutting down");
    Ok(())
}

/// Room ids are used in URLs and as map keys, so keep them boring.
fn valid_room_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

async fn index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn app_js() -> Response {
    asset_response(APP_JS, "application/javascript; charset=utf-8")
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
                            let _ = direct_tx.send(ServerMessage::Welcome {
                                room: room_in.id.clone(),
                                peer_id: peer_in.clone(),
                                server_time: now_millis(),
                                state: room_in.snapshot(),
                                members: room_in.member_list(),
                            });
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
                        let _ = direct_tx.send(ServerMessage::Pong {
                            client_time,
                            server_time: now_millis(),
                        });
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
}
