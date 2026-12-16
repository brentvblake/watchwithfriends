//! End-to-end tests against the real router, over real HTTP and real
//! WebSockets on an ephemeral port.
//!
//! These exercise the stack the browser actually talks to. A unit test on
//! `Room` cannot catch a client and server that disagree about the wire
//! format; these can.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream,
};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Anything slower than this is a hang, not a slow machine.
const TIMEOUT: Duration = Duration::from_secs(5);

/// Start the real server on a free port chosen by the OS.
async fn spawn_server() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");

    tokio::spawn(async move {
        let _ = axum::serve(listener, sync_server::app()).await;
    });

    format!("127.0.0.1:{}", addr.port())
}

async fn open_ws(addr: &str, room: &str) -> Ws {
    let (ws, _) = connect_async(format!("ws://{addr}/ws/{room}"))
        .await
        .expect("websocket should connect");
    ws
}

async fn send_json(ws: &mut Ws, value: Value) {
    ws.send(Message::Text(value.to_string()))
        .await
        .expect("send should succeed");
}

/// Read until a message of `want_type` arrives.
///
/// The server emits `members` and `welcome` from two different channels, so
/// their relative order is not guaranteed. Tests therefore look for the
/// message they care about instead of assuming a position in the stream.
async fn recv_type(ws: &mut Ws, want_type: &str) -> Value {
    let deadline = tokio::time::Instant::now() + TIMEOUT;

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = tokio::time::timeout(remaining, ws.next())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for a `{want_type}` message"));

        match frame {
            Some(Ok(Message::Text(text))) => {
                let value: Value = serde_json::from_str(&text).expect("server sends valid JSON");
                if value["type"] == want_type {
                    return value;
                }
            }
            Some(Ok(_)) => continue,
            Some(Err(e)) => panic!("websocket error while waiting for `{want_type}`: {e}"),
            None => panic!("connection closed while waiting for `{want_type}`"),
        }
    }
}

/// Assert that no message of `want_type` shows up in a short window.
async fn expect_no(ws: &mut Ws, want_type: &str) {
    let window = Duration::from_millis(300);
    let deadline = tokio::time::Instant::now() + window;

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        match tokio::time::timeout(remaining, ws.next()).await {
            Err(_) => return,
            Ok(Some(Ok(Message::Text(text)))) => {
                let value: Value = serde_json::from_str(&text).unwrap();
                assert_ne!(value["type"], want_type, "did not expect a `{want_type}` here");
            }
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Ok(None) => return,
        }
    }
}

/// Connect, join under `name`, and return the socket plus our peer id.
///
/// A join produces two messages: the private `welcome` and the room-wide
/// `members`. Both are consumed here, in whichever order they arrive, so the
/// caller starts reading from a clean socket rather than tripping over its own
/// join traffic.
async fn join(addr: &str, room: &str, name: &str) -> (Ws, String) {
    let mut ws = open_ws(addr, room).await;
    send_json(&mut ws, json!({ "type": "join", "name": name })).await;

    let mut peer_id = None;
    let mut seen_members = false;
    let deadline = tokio::time::Instant::now() + TIMEOUT;

    while peer_id.is_none() || !seen_members {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = tokio::time::timeout(remaining, ws.next())
            .await
            .expect("timed out joining");

        match frame {
            Some(Ok(Message::Text(text))) => {
                let value: Value = serde_json::from_str(&text).expect("valid JSON");
                match value["type"].as_str() {
                    Some("welcome") => {
                        peer_id = Some(value["peer_id"].as_str().expect("peer_id").to_string());
                    }
                    Some("members") => seen_members = true,
                    _ => {}
                }
            }
            Some(Ok(_)) => continue,
            Some(Err(e)) => panic!("websocket error during join: {e}"),
            None => panic!("connection closed during join"),
        }
    }

    (ws, peer_id.expect("welcome carries a peer id"))
}

// ---------------------------------------------------------------------------
// HTTP surface
// ---------------------------------------------------------------------------

#[tokio::test]
async fn health_endpoint_reports_ok() {
    let addr = spawn_server().await;

    let body = reqwest::get(format!("http://{addr}/healthz"))
        .await
        .expect("healthz should respond")
        .text()
        .await
        .unwrap();

    assert_eq!(body, "ok");
}

#[tokio::test]
async fn the_player_page_is_served_at_the_root_and_at_room_urls() {
    let addr = spawn_server().await;

    for path in ["/", "/room/friday-night"] {
        let res = reqwest::get(format!("http://{addr}{path}")).await.unwrap();
        assert!(res.status().is_success(), "{path} should serve the page");

        let body = res.text().await.unwrap();
        assert!(
            body.contains("<!DOCTYPE html>") || body.contains("<!doctype html>"),
            "{path} should return the HTML player"
        );
    }
}

#[tokio::test]
async fn static_assets_are_served_with_usable_content_types() {
    let addr = spawn_server().await;

    let js = reqwest::get(format!("http://{addr}/app.js")).await.unwrap();
    assert!(js.status().is_success());
    assert!(
        js.headers()["content-type"]
            .to_str()
            .unwrap()
            .contains("javascript"),
        "browsers refuse to run a script served as the wrong type"
    );

    let css = reqwest::get(format!("http://{addr}/style.css")).await.unwrap();
    assert!(css.status().is_success());
    assert!(css.headers()["content-type"].to_str().unwrap().contains("css"));
}

#[tokio::test]
async fn rooms_endpoint_lists_rooms_that_have_been_joined() {
    let addr = spawn_server().await;

    let before: Value = reqwest::get(format!("http://{addr}/rooms"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before["rooms"].as_array().unwrap().len(), 0);

    let (_ws, _id) = join(&addr, "movie-night", "Brent").await;

    let after: Value = reqwest::get(format!("http://{addr}/rooms"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after["rooms"][0], "movie-night");
}

#[tokio::test]
async fn malformed_room_ids_are_refused() {
    let addr = spawn_server().await;

    // Too long, and containing characters that have no business in a URL or
    // a map key.
    for bad in ["", "has spaces", "slash/es", "dot.dot", &"x".repeat(33)] {
        let result = connect_async(format!("ws://{addr}/ws/{bad}")).await;
        assert!(
            result.is_err(),
            "room id {bad:?} should have been rejected"
        );
    }
}

#[tokio::test]
async fn sensible_room_ids_are_accepted() {
    let addr = spawn_server().await;

    for good in ["a", "friday-night", "movie_night_2", &"x".repeat(32)] {
        let result = connect_async(format!("ws://{addr}/ws/{good}")).await;
        assert!(result.is_ok(), "room id {good:?} should have been accepted");
    }
}

// ---------------------------------------------------------------------------
// Joining
// ---------------------------------------------------------------------------

#[tokio::test]
async fn joining_returns_a_welcome_describing_the_room() {
    let addr = spawn_server().await;
    let mut ws = open_ws(&addr, "friday-night").await;

    send_json(&mut ws, json!({ "type": "join", "name": "Brent" })).await;
    let welcome = recv_type(&mut ws, "welcome").await;

    assert_eq!(welcome["room"], "friday-night");
    assert!(!welcome["peer_id"].as_str().unwrap().is_empty());
    assert!(welcome["server_time"].as_f64().unwrap() > 0.0);
    assert!(welcome["state"].is_object());
    assert_eq!(welcome["state"]["video_id"], Value::Null);
    assert_eq!(welcome["state"]["playing"], false);
}

#[tokio::test]
async fn each_peer_gets_its_own_id() {
    let addr = spawn_server().await;

    let (_a, id_a) = join(&addr, "friday-night", "A").await;
    let (_b, id_b) = join(&addr, "friday-night", "B").await;

    assert_ne!(id_a, id_b, "peer ids must be unique or echo suppression breaks");
}

#[tokio::test]
async fn a_blank_name_becomes_guest() {
    let addr = spawn_server().await;
    let mut ws = open_ws(&addr, "friday-night").await;

    send_json(&mut ws, json!({ "type": "join", "name": "   " })).await;
    let members = recv_type(&mut ws, "members").await;

    assert_eq!(members["members"][0]["name"], "Guest");
}

#[tokio::test]
async fn an_overlong_name_is_truncated() {
    let addr = spawn_server().await;
    let mut ws = open_ws(&addr, "friday-night").await;

    send_json(&mut ws, json!({ "type": "join", "name": "x".repeat(100) })).await;
    let members = recv_type(&mut ws, "members").await;

    let name = members["members"][0]["name"].as_str().unwrap();
    assert_eq!(name.chars().count(), 24);
}

#[tokio::test]
async fn the_member_list_tracks_arrivals_and_departures() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "Brent").await;

    // A second peer arrives; the first is told.
    let (b, _) = join(&addr, "friday-night", "Friend").await;
    let members = recv_type(&mut a, "members").await;
    assert_eq!(members["members"].as_array().unwrap().len(), 2);

    // It leaves; the first is told again.
    drop(b);
    let members = recv_type(&mut a, "members").await;
    assert_eq!(members["members"].as_array().unwrap().len(), 1);
    assert_eq!(members["members"][0]["name"], "Brent");
}

// ---------------------------------------------------------------------------
// Playback, the part that was silently broken
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_play_command_reaches_the_other_peer() {
    let addr = spawn_server().await;
    let (mut a, id_a) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "play", "position": 42.0 }),
    )
    .await;

    let sync = recv_type(&mut b, "sync").await;
    assert_eq!(sync["state"]["playing"], true);
    assert_eq!(sync["state"]["position"], 42.0);
    assert_eq!(
        sync["origin"], id_a,
        "the sync must name the peer that caused it"
    );
}

#[tokio::test]
async fn every_playback_command_is_applied() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "load", "video_id": "dQw4w9WgXcQ" }),
    )
    .await;
    let sync = recv_type(&mut b, "sync").await;
    assert_eq!(sync["state"]["video_id"], "dQw4w9WgXcQ");
    assert_eq!(sync["state"]["playing"], false);

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "play", "position": 10.0 }),
    )
    .await;
    assert_eq!(recv_type(&mut b, "sync").await["state"]["playing"], true);

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "seek", "position": 70.0 }),
    )
    .await;
    let sync = recv_type(&mut b, "sync").await;
    assert_eq!(sync["state"]["position"], 70.0);
    assert_eq!(sync["state"]["playing"], true, "seek must not pause");

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "rate", "rate": 1.5 }),
    )
    .await;
    assert_eq!(recv_type(&mut b, "sync").await["state"]["rate"], 1.5);

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "pause", "position": 75.0 }),
    )
    .await;
    let sync = recv_type(&mut b, "sync").await;
    assert_eq!(sync["state"]["playing"], false);
    assert_eq!(sync["state"]["position"], 75.0);
}

#[tokio::test]
async fn a_peer_joining_late_is_handed_the_state_in_progress() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "load", "video_id": "abc123" }),
    )
    .await;
    recv_type(&mut a, "sync").await;
    send_json(
        &mut a,
        json!({ "type": "command", "kind": "play", "position": 300.0 }),
    )
    .await;
    recv_type(&mut a, "sync").await;

    // Somebody shows up halfway through the film.
    let mut late = open_ws(&addr, "friday-night").await;
    send_json(&mut late, json!({ "type": "join", "name": "Late" })).await;
    let welcome = recv_type(&mut late, "welcome").await;

    assert_eq!(welcome["state"]["video_id"], "abc123");
    assert_eq!(welcome["state"]["playing"], true);
    assert_eq!(welcome["state"]["position"], 300.0);
    assert!(
        welcome["state"]["updated_at"].as_f64().unwrap() > 0.0,
        "without updated_at the late peer cannot work out where to seek"
    );
}

#[tokio::test]
async fn out_of_range_values_are_clamped_before_clients_see_them() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "seek", "position": -50.0 }),
    )
    .await;
    assert_eq!(recv_type(&mut b, "sync").await["state"]["position"], 0.0);

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "rate", "rate": 10.0 }),
    )
    .await;
    assert_eq!(recv_type(&mut b, "sync").await["state"]["rate"], 2.0);
}

#[tokio::test]
async fn rooms_do_not_leak_into_each_other() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "room-a", "A").await;
    let (mut b, _) = join(&addr, "room-b", "B").await;

    send_json(
        &mut a,
        json!({ "type": "command", "kind": "play", "position": 99.0 }),
    )
    .await;

    expect_no(&mut b, "sync").await;
}

// ---------------------------------------------------------------------------
// Chat and clock sync
// ---------------------------------------------------------------------------

#[tokio::test]
async fn chat_reaches_the_other_peer() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(&mut a, json!({ "type": "chat", "text": "  ready?  " })).await;

    let chat = recv_type(&mut b, "chat").await;
    assert_eq!(chat["text"], "ready?", "chat should be trimmed");
    assert!(chat["server_time"].as_f64().unwrap() > 0.0);
}

#[tokio::test]
async fn empty_chat_is_dropped() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(&mut a, json!({ "type": "chat", "text": "   " })).await;

    expect_no(&mut b, "chat").await;
}

#[tokio::test]
async fn overlong_chat_is_truncated() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(&mut a, json!({ "type": "chat", "text": "x".repeat(900) })).await;

    let chat = recv_type(&mut b, "chat").await;
    assert_eq!(chat["text"].as_str().unwrap().chars().count(), 500);
}

#[tokio::test]
async fn ping_is_answered_with_the_clock_pair_the_client_needs() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;

    send_json(&mut a, json!({ "type": "ping", "client_time": 1234.0 })).await;
    let pong = recv_type(&mut a, "pong").await;

    assert_eq!(
        pong["client_time"], 1234.0,
        "the client's own stamp must come back untouched to measure round trip"
    );
    assert!(pong["server_time"].as_f64().unwrap() > 0.0);
}

#[tokio::test]
async fn a_pong_goes_only_to_the_peer_that_asked() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;
    let (mut b, _) = join(&addr, "friday-night", "B").await;

    send_json(&mut a, json!({ "type": "ping", "client_time": 1.0 })).await;
    recv_type(&mut a, "pong").await;

    expect_no(&mut b, "pong").await;
}

// ---------------------------------------------------------------------------
// Robustness
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_malformed_message_does_not_kill_the_connection() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "A").await;

    send_json(&mut a, json!({ "type": "not-a-real-message" })).await;
    a.send(Message::Text("{ this is not json".into()))
        .await
        .unwrap();
    send_json(&mut a, json!({ "kind": "play" })).await;

    // The socket should still work afterwards.
    send_json(&mut a, json!({ "type": "ping", "client_time": 7.0 })).await;
    let pong = recv_type(&mut a, "pong").await;
    assert_eq!(pong["client_time"], 7.0);
}

#[tokio::test]
async fn commands_before_joining_still_apply() {
    let addr = spawn_server().await;

    // The browser sends `join` first, but a command arriving before it should
    // not be lost or crash the handler.
    let mut early = open_ws(&addr, "friday-night").await;
    send_json(
        &mut early,
        json!({ "type": "command", "kind": "play", "position": 5.0 }),
    )
    .await;
    recv_type(&mut early, "sync").await;

    let (mut later, _) = join(&addr, "friday-night", "Later").await;
    send_json(&mut later, json!({ "type": "ping", "client_time": 1.0 })).await;
    recv_type(&mut later, "pong").await;
}

#[tokio::test]
async fn a_peer_that_disappears_is_removed_from_the_room() {
    let addr = spawn_server().await;
    let (mut a, _) = join(&addr, "friday-night", "Brent").await;

    {
        let (mut b, _) = join(&addr, "friday-night", "Friend").await;
        recv_type(&mut a, "members").await;
        // Leave politely rather than just dropping the socket.
        send_json(&mut b, json!({ "type": "leave" })).await;
    }

    let members = recv_type(&mut a, "members").await;
    assert_eq!(members["members"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn many_peers_in_one_room_all_receive_the_same_state() {
    let addr = spawn_server().await;
    let (mut host, _) = join(&addr, "big-room", "Host").await;

    let mut guests = Vec::new();
    for i in 0..8 {
        let (ws, _) = join(&addr, "big-room", &format!("Guest {i}")).await;
        guests.push(ws);
    }

    send_json(
        &mut host,
        json!({ "type": "command", "kind": "play", "position": 123.0 }),
    )
    .await;

    for (i, guest) in guests.iter_mut().enumerate() {
        let sync = recv_type(guest, "sync").await;
        assert_eq!(
            sync["state"]["position"], 123.0,
            "guest {i} should have received the play"
        );
    }
}

// ---------------------------------------------------------------------------
// Hosting
// ---------------------------------------------------------------------------

#[tokio::test]
async fn creating_a_room_makes_you_its_host() {
    let addr = spawn_server().await;
    let mut ws = open_ws(&addr, "movie-night").await;

    send_json(&mut ws, json!({ "type": "join", "name": "Brent" })).await;
    let welcome = recv_type(&mut ws, "welcome").await;

    assert_eq!(
        welcome["host"], welcome["peer_id"],
        "the first peer into a room hosts it"
    );
}

#[tokio::test]
async fn a_guest_is_told_who_the_host_is() {
    let addr = spawn_server().await;
    let (_host, host_id) = join(&addr, "movie-night", "Host").await;

    let mut guest = open_ws(&addr, "movie-night").await;
    send_json(&mut guest, json!({ "type": "join", "name": "Guest" })).await;
    let welcome = recv_type(&mut guest, "welcome").await;

    assert_eq!(welcome["host"], host_id);
    assert_ne!(
        welcome["host"], welcome["peer_id"],
        "joining an existing room does not make you host"
    );
}

#[tokio::test]
async fn the_room_survives_its_host_leaving() {
    let addr = spawn_server().await;
    let (host, _host_id) = join(&addr, "movie-night", "Host").await;
    let (mut guest, guest_id) = join(&addr, "movie-night", "Guest").await;

    // The guest's arrival is announced to the host; the guest sees nothing new.
    drop(host);

    let members = recv_type(&mut guest, "members").await;
    assert_eq!(
        members["host"], guest_id,
        "the remaining peer should inherit the room"
    );
    assert_eq!(members["members"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn an_inherited_room_keeps_playing() {
    let addr = spawn_server().await;
    let (mut host, _) = join(&addr, "movie-night", "Host").await;
    let (mut guest, _) = join(&addr, "movie-night", "Guest").await;

    send_json(
        &mut host,
        json!({ "type": "command", "kind": "load", "video_id": "abc123" }),
    )
    .await;
    recv_type(&mut guest, "sync").await;
    send_json(
        &mut host,
        json!({ "type": "command", "kind": "play", "position": 90.0 }),
    )
    .await;
    recv_type(&mut guest, "sync").await;

    drop(host);
    recv_type(&mut guest, "members").await;

    // The new host can still drive playback.
    send_json(
        &mut guest,
        json!({ "type": "command", "kind": "pause", "position": 95.0 }),
    )
    .await;

    let mut late = open_ws(&addr, "movie-night").await;
    send_json(&mut late, json!({ "type": "join", "name": "Late" })).await;
    let welcome = recv_type(&mut late, "welcome").await;

    assert_eq!(welcome["state"]["video_id"], "abc123");
    assert_eq!(welcome["state"]["position"], 95.0);
}

#[tokio::test]
async fn an_empty_room_is_discarded() {
    let addr = spawn_server().await;

    {
        let (_ws, _id) = join(&addr, "movie-night", "Brent").await;
        let listed: Value = reqwest::get(format!("http://{addr}/rooms"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(listed["rooms"][0], "movie-night");
    }

    // Give the handler a moment to notice the socket closed.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let listed: Value = reqwest::get(format!("http://{addr}/rooms"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        listed["rooms"].as_array().unwrap().is_empty(),
        "rooms must not pile up once everyone has gone"
    );
}

#[tokio::test]
async fn a_busy_room_is_kept() {
    let addr = spawn_server().await;
    let (_staying, _) = join(&addr, "movie-night", "Staying").await;

    {
        let (_leaving, _) = join(&addr, "movie-night", "Leaving").await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;

    let listed: Value = reqwest::get(format!("http://{addr}/rooms"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        listed["rooms"][0], "movie-night",
        "one peer leaving must not close the room on the others"
    );
}

#[tokio::test]
async fn a_reused_room_name_starts_fresh() {
    let addr = spawn_server().await;

    {
        let (mut ws, _) = join(&addr, "movie-night", "First").await;
        send_json(
            &mut ws,
            json!({ "type": "command", "kind": "play", "position": 600.0 }),
        )
        .await;
        recv_type(&mut ws, "sync").await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;

    let mut ws = open_ws(&addr, "movie-night").await;
    send_json(&mut ws, json!({ "type": "join", "name": "Second" })).await;
    let welcome = recv_type(&mut ws, "welcome").await;

    assert_eq!(
        welcome["state"]["position"], 0.0,
        "a fresh room must not inherit the last one's playhead"
    );
    assert_eq!(welcome["host"], welcome["peer_id"]);
}
