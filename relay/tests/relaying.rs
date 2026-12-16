//! End-to-end tests for the signalling relay, over real WebSockets.
//!
//! The relay's whole job is to let two peers that cannot see each other
//! exchange a handshake, so that is what these drive: real sockets, real
//! rooms, real forwarding.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

const TIMEOUT: Duration = Duration::from_secs(5);

async fn spawn_relay() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        let _ = axum::serve(listener, relay::app()).await;
    });

    format!("127.0.0.1:{}", addr.port())
}

async fn join(addr: &str, room: &str) -> (Ws, String) {
    let (mut ws, _) = connect_async(format!("ws://{addr}/r/{room}"))
        .await
        .expect("relay should accept the connection");

    let hello = recv(&mut ws, "hello").await;
    let id = hello["peer_id"].as_str().unwrap().to_string();
    (ws, id)
}

async fn send(ws: &mut Ws, value: Value) {
    ws.send(Message::Text(value.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws, want: &str) -> Value {
    let deadline = tokio::time::Instant::now() + TIMEOUT;

    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = tokio::time::timeout(left, ws.next())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for `{want}`"));

        match frame {
            Some(Ok(Message::Text(text))) => {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["type"] == want {
                    return value;
                }
            }
            Some(Ok(_)) => continue,
            Some(Err(e)) => panic!("websocket error: {e}"),
            None => panic!("closed while waiting for `{want}`"),
        }
    }
}

async fn expect_silence(ws: &mut Ws) {
    match tokio::time::timeout(Duration::from_millis(250), ws.next()).await {
        Err(_) => {}
        Ok(Some(Ok(Message::Text(text)))) => panic!("expected nothing, got {text}"),
        Ok(_) => {}
    }
}

#[tokio::test]
async fn the_first_peer_is_told_the_room_is_empty() {
    let addr = spawn_relay().await;
    let (_ws, id) = join(&addr, "movie-night").await;

    assert!(!id.is_empty(), "a peer needs an id to be addressed by");
}

#[tokio::test]
async fn the_second_peer_is_told_who_is_already_there() {
    // This is how a joiner knows to make the offer rather than wait for one.
    let addr = spawn_relay().await;
    let (_host, host_id) = join(&addr, "movie-night").await;

    let (mut guest, _) = connect_async(format!("ws://{addr}/r/movie-night"))
        .await
        .unwrap();
    let hello = recv(&mut guest, "hello").await;

    assert_eq!(hello["peers"][0], host_id);
}

#[tokio::test]
async fn an_arrival_is_announced_to_the_room() {
    let addr = spawn_relay().await;
    let (mut host, _) = join(&addr, "movie-night").await;

    let (_guest, guest_id) = join(&addr, "movie-night").await;

    let announced = recv(&mut host, "peer-joined").await;
    assert_eq!(announced["peer_id"], guest_id);
}

#[tokio::test]
async fn a_departure_is_announced() {
    let addr = spawn_relay().await;
    let (mut host, _) = join(&addr, "movie-night").await;
    let (guest, guest_id) = join(&addr, "movie-night").await;
    recv(&mut host, "peer-joined").await;

    drop(guest);

    let announced = recv(&mut host, "peer-left").await;
    assert_eq!(announced["peer_id"], guest_id);
}

#[tokio::test]
async fn a_handshake_crosses_the_relay() {
    // The entire point: an offer in one browser reaching another.
    let addr = spawn_relay().await;
    let (mut host, host_id) = join(&addr, "movie-night").await;
    let (mut guest, guest_id) = join(&addr, "movie-night").await;
    recv(&mut host, "peer-joined").await;

    send(
        &mut host,
        json!({ "type": "offer", "to": guest_id, "sdp": "v=0\r\nfake-offer\r\n" }),
    )
    .await;

    let offer = recv(&mut guest, "offer").await;
    assert_eq!(offer["sdp"], "v=0\r\nfake-offer\r\n");
    assert_eq!(offer["from"], host_id, "the receiver must know who to answer");

    send(
        &mut guest,
        json!({ "type": "answer", "to": host_id, "sdp": "v=0\r\nfake-answer\r\n" }),
    )
    .await;

    let answer = recv(&mut host, "answer").await;
    assert_eq!(answer["sdp"], "v=0\r\nfake-answer\r\n");
    assert_eq!(answer["from"], guest_id);
}

#[tokio::test]
async fn a_directed_message_reaches_only_its_target() {
    let addr = spawn_relay().await;
    let (mut a, _) = join(&addr, "movie-night").await;
    let (mut b, b_id) = join(&addr, "movie-night").await;
    let (mut c, _) = join(&addr, "movie-night").await;
    recv(&mut a, "peer-joined").await;
    recv(&mut a, "peer-joined").await;
    recv(&mut b, "peer-joined").await;

    send(&mut a, json!({ "type": "offer", "to": b_id, "sdp": "x" })).await;

    recv(&mut b, "offer").await;
    expect_silence(&mut c).await;
}

#[tokio::test]
async fn an_undirected_message_reaches_everyone_else() {
    let addr = spawn_relay().await;
    let (mut a, _) = join(&addr, "movie-night").await;
    let (mut b, _) = join(&addr, "movie-night").await;
    let (mut c, _) = join(&addr, "movie-night").await;
    recv(&mut a, "peer-joined").await;
    recv(&mut a, "peer-joined").await;
    recv(&mut b, "peer-joined").await;

    send(&mut a, json!({ "type": "ping" })).await;

    recv(&mut b, "ping").await;
    recv(&mut c, "ping").await;
}

#[tokio::test]
async fn a_sender_cannot_claim_to_be_somebody_else() {
    // `from` is stamped by the relay, not taken from the message.
    let addr = spawn_relay().await;
    let (mut a, a_id) = join(&addr, "movie-night").await;
    let (mut b, b_id) = join(&addr, "movie-night").await;
    recv(&mut a, "peer-joined").await;

    send(
        &mut a,
        json!({ "type": "offer", "to": b_id, "from": "somebody-else", "sdp": "x" }),
    )
    .await;

    assert_eq!(recv(&mut b, "offer").await["from"], a_id);
}

#[tokio::test]
async fn rooms_do_not_leak_into_each_other() {
    let addr = spawn_relay().await;
    let (mut a, _) = join(&addr, "room-a").await;
    let (mut b, _) = join(&addr, "room-b").await;

    send(&mut a, json!({ "type": "offer", "sdp": "x" })).await;

    expect_silence(&mut b).await;
}

#[tokio::test]
async fn a_bad_room_name_is_refused() {
    let addr = spawn_relay().await;

    for bad in ["", "has spaces", "slash/es", &"x".repeat(65)] {
        assert!(
            connect_async(format!("ws://{addr}/r/{bad}")).await.is_err(),
            "room name {bad:?} should have been refused"
        );
    }
}

#[tokio::test]
async fn an_oversized_message_is_dropped_without_killing_the_connection() {
    // A cap stops the relay being used to shift anything substantial, but a
    // peer that trips it should not lose its session.
    let addr = spawn_relay().await;
    let (mut a, _) = join(&addr, "movie-night").await;
    let (mut b, b_id) = join(&addr, "movie-night").await;
    recv(&mut a, "peer-joined").await;

    let huge = "x".repeat(relay::MAX_MESSAGE_BYTES + 1);
    send(&mut a, json!({ "type": "offer", "to": b_id, "sdp": huge })).await;
    expect_silence(&mut b).await;

    send(&mut a, json!({ "type": "offer", "to": b_id, "sdp": "small" })).await;
    assert_eq!(recv(&mut b, "offer").await["sdp"], "small");
}

#[tokio::test]
async fn a_room_fills_up_rather_than_growing_without_limit() {
    let addr = spawn_relay().await;

    let mut held = Vec::new();
    for _ in 0..relay::MAX_PEERS_PER_ROOM {
        held.push(join(&addr, "big").await);
    }

    let (mut extra, _) = connect_async(format!("ws://{addr}/r/big")).await.unwrap();
    let refused = recv(&mut extra, "error").await;

    assert!(refused["message"].as_str().unwrap().contains("full"));
}

#[tokio::test]
async fn an_empty_room_is_forgotten() {
    // Nothing is stored, so a room has to disappear with its last peer.
    let state = relay::AppState::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = format!("127.0.0.1:{}", listener.local_addr().unwrap().port());
    let rooms = state.rooms.clone();

    tokio::spawn(async move {
        let _ = axum::serve(listener, relay::app_with_state(state)).await;
    });

    {
        let (_ws, _id) = join(&addr, "movie-night").await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(rooms.peer_count("movie-night"), 1);
    }

    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rooms.room_count(), 0, "rooms must not accumulate");
}

#[tokio::test]
async fn garbage_is_ignored_rather_than_forwarded() {
    let addr = spawn_relay().await;
    let (mut a, _) = join(&addr, "movie-night").await;
    let (mut b, _) = join(&addr, "movie-night").await;
    recv(&mut a, "peer-joined").await;

    a.send(Message::Text("{ not json".into())).await.unwrap();
    expect_silence(&mut b).await;

    send(&mut a, json!({ "type": "offer", "sdp": "still works" })).await;
    assert_eq!(recv(&mut b, "offer").await["sdp"], "still works");
}

#[tokio::test]
async fn peers_are_listed_oldest_first() {
    // The app gives the playback timeline to whoever was there first, so an
    // arbitrary order would mean a different authority on different days.
    let addr = spawn_relay().await;

    let (_a, a_id) = join(&addr, "ordered").await;
    let (_b, b_id) = join(&addr, "ordered").await;
    let (_c, c_id) = join(&addr, "ordered").await;

    let (mut fourth, _) = connect_async(format!("ws://{addr}/r/ordered")).await.unwrap();
    let hello = recv(&mut fourth, "hello").await;

    let listed: Vec<&str> = hello["peers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();

    assert_eq!(listed, vec![a_id.as_str(), b_id.as_str(), c_id.as_str()]);
}
