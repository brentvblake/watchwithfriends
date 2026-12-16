//! Wire protocol shared by the server and every client.
//!
//! Everything is JSON over a single WebSocket per peer. Enums are internally
//! tagged ("type" / "kind") so the JavaScript side can dispatch on a plain
//! string.

use serde::{Deserialize, Serialize};

/// Client -> server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    /// Announce ourselves. May be sent again to change display name.
    Join { name: String },

    /// A playback command. The server applies it and relays it to everyone.
    Command(Command),

    /// Chat message.
    Chat { text: String },

    /// Clock-synchronisation probe.
    Ping { client_time: f64 },

    /// Graceful disconnect.
    Leave,
}

/// A change to the shared playback state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Command {
    /// Swap in a different video, rewound to zero.
    Load { video_id: String },

    /// Start playing from `position` seconds.
    Play { position: f64 },

    /// Pause at `position` seconds.
    Pause { position: f64 },

    /// Jump to `position` seconds, keeping the current play/pause state.
    Seek { position: f64 },

    /// Change playback rate (0.25 ..= 2.0).
    Rate { rate: f64 },
}

/// Server -> client.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    /// Sent once per connection, right after the peer joins.
    Welcome {
        room: String,
        peer_id: String,
        server_time: f64,
        state: RoomState,
        members: Vec<Member>,
        /// Peer id of the host, i.e. whoever created the room.
        host: Option<String>,
    },

    /// The shared state changed.
    Sync {
        state: RoomState,
        server_time: f64,
        /// Peer that caused the change; clients use this to ignore their own echo.
        origin: Option<String>,
    },

    /// The member list changed, or the host did.
    Members {
        members: Vec<Member>,
        /// Peer id of the host. Changes when the host leaves and the role
        /// passes to whoever has been in the room longest.
        host: Option<String>,
    },

    /// Someone said something.
    Chat {
        from: String,
        text: String,
        server_time: f64,
    },

    /// Reply to a `Ping`.
    Pong { client_time: f64, server_time: f64 },

    /// Something went wrong; shown to the user.
    Error { message: String },
}

/// The single source of truth for playback.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomState {
    /// YouTube video id, or `None` when nothing is loaded.
    pub video_id: Option<String>,

    /// Whether the room is currently playing.
    pub playing: bool,

    /// Position in seconds, valid as of `updated_at`.
    pub position: f64,

    /// Playback rate, 1.0 = normal speed.
    pub rate: f64,

    /// Server clock (unix milliseconds) at which `position` was recorded.
    pub updated_at: f64,
}

impl Default for RoomState {
    fn default() -> Self {
        Self {
            video_id: None,
            playing: false,
            position: 0.0,
            rate: 1.0,
            updated_at: 0.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Member {
    pub id: String,
    pub name: String,

    /// Arrival order within the room. Not sent to clients; it exists so that
    /// handing the host role on is deterministic rather than whatever the
    /// hash map iterates first.
    #[serde(skip)]
    pub seq: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// These tests pin the exact JSON the browser client in `static/app.js`
    /// sends and receives. If one fails, the Rust side and the JavaScript side
    /// have drifted apart and the app will silently stop responding.
    fn parse(json: &str) -> ClientMessage {
        serde_json::from_str(json).expect("client message should parse")
    }

    #[test]
    fn join_matches_the_client() {
        // app.js: send({ type: 'join', name: displayName() })
        match parse(r#"{"type":"join","name":"Brent"}"#) {
            ClientMessage::Join { name } => assert_eq!(name, "Brent"),
            other => panic!("expected join, got {other:?}"),
        }
    }

    #[test]
    fn chat_matches_the_client() {
        // app.js: send({ type: 'chat', text: text })
        match parse(r#"{"type":"chat","text":"hi"}"#) {
            ClientMessage::Chat { text } => assert_eq!(text, "hi"),
            other => panic!("expected chat, got {other:?}"),
        }
    }

    #[test]
    fn ping_matches_the_client() {
        // app.js: send({ type: 'ping', client_time: Date.now() })
        match parse(r#"{"type":"ping","client_time":1700000000000}"#) {
            ClientMessage::Ping { client_time } => assert_eq!(client_time, 1.7e12),
            other => panic!("expected ping, got {other:?}"),
        }
    }

    /// Regression test. `app.js` used to send
    /// `{"type":"command","command":{...}}`, which serde rejects because
    /// `Command` is a newtype variant and is therefore flattened. The server
    /// dropped every play/pause/seek as malformed, so playback controls did
    /// nothing at all. The command fields must sit next to the tag.
    #[test]
    fn commands_are_flat_not_nested() {
        let flat = r#"{"type":"command","kind":"play","position":5.0}"#;
        match parse(flat) {
            ClientMessage::Command(Command::Play { position }) => assert_eq!(position, 5.0),
            other => panic!("expected a play command, got {other:?}"),
        }

        let nested = r#"{"type":"command","command":{"kind":"play","position":5.0}}"#;
        assert!(
            serde_json::from_str::<ClientMessage>(nested).is_err(),
            "nesting under a `command` key must stay unsupported, so the \
             flat shape above is the one the client has to send"
        );
    }

    #[test]
    fn every_command_kind_parses() {
        let cases = [
            (
                r#"{"type":"command","kind":"load","video_id":"abc123"}"#,
                "load",
            ),
            (
                r#"{"type":"command","kind":"play","position":1.5}"#,
                "play",
            ),
            (
                r#"{"type":"command","kind":"pause","position":2.5}"#,
                "pause",
            ),
            (
                r#"{"type":"command","kind":"seek","position":3.5}"#,
                "seek",
            ),
            (r#"{"type":"command","kind":"rate","rate":1.25}"#, "rate"),
        ];

        for (json, label) in cases {
            let parsed = serde_json::from_str::<ClientMessage>(json);
            assert!(parsed.is_ok(), "{label} command should parse: {parsed:?}");
        }
    }

    #[test]
    fn unknown_message_types_are_rejected_not_guessed() {
        assert!(serde_json::from_str::<ClientMessage>(r#"{"type":"nonsense"}"#).is_err());
        assert!(serde_json::from_str::<ClientMessage>(r#"{"no_type":true}"#).is_err());
        assert!(serde_json::from_str::<ClientMessage>("not json at all").is_err());
    }

    #[test]
    fn server_messages_use_the_tags_the_client_switches_on() {
        // app.js: switch (msg.type) { case 'welcome' | 'sync' | 'members'
        //                           | 'chat' | 'pong' | 'error' }
        let samples = vec![
            (
                ServerMessage::Welcome {
                    room: "r".into(),
                    peer_id: "p".into(),
                    server_time: 1.0,
                    state: RoomState::default(),
                    members: vec![],
                    host: None,
                },
                "welcome",
            ),
            (
                ServerMessage::Sync {
                    state: RoomState::default(),
                    server_time: 1.0,
                    origin: Some("p".into()),
                },
                "sync",
            ),
            (
                ServerMessage::Members {
                    members: vec![],
                    host: None,
                },
                "members",
            ),
            (
                ServerMessage::Chat {
                    from: "a".into(),
                    text: "b".into(),
                    server_time: 1.0,
                },
                "chat",
            ),
            (
                ServerMessage::Pong {
                    client_time: 1.0,
                    server_time: 2.0,
                },
                "pong",
            ),
            (
                ServerMessage::Error {
                    message: "bad".into(),
                },
                "error",
            ),
        ];

        for (msg, expected_tag) in samples {
            let json: serde_json::Value =
                serde_json::from_str(&serde_json::to_string(&msg).unwrap()).unwrap();
            assert_eq!(
                json["type"], expected_tag,
                "the client dispatches on this exact string"
            );
        }
    }

    #[test]
    fn welcome_carries_the_fields_the_client_reads() {
        let msg = ServerMessage::Welcome {
            room: "movie-night".into(),
            peer_id: "peer-1".into(),
            server_time: 123.0,
            state: RoomState::default(),
            members: vec![Member {
                id: "peer-1".into(),
                name: "Brent".into(),
                seq: 0,
            }],
            host: Some("peer-1".into()),
        };

        let json: serde_json::Value = serde_json::to_value(&msg).unwrap();
        // app.js reads msg.peer_id, msg.state and msg.members.
        assert_eq!(json["peer_id"], "peer-1");
        assert!(json["state"].is_object());
        assert_eq!(json["members"][0]["name"], "Brent");
        assert_eq!(
            json["host"], "peer-1",
            "the client compares this against its own peer id to know if it hosts"
        );
    }

    #[test]
    fn arrival_order_is_not_sent_to_clients() {
        let member = Member {
            id: "peer-1".into(),
            name: "Brent".into(),
            seq: 7,
        };

        let json: serde_json::Value = serde_json::to_value(&member).unwrap();
        assert!(
            json.get("seq").is_none(),
            "arrival order is a server-side detail"
        );
    }

    #[test]
    fn sync_carries_origin_so_a_client_can_ignore_its_own_echo() {
        let msg = ServerMessage::Sync {
            state: RoomState::default(),
            server_time: 1.0,
            origin: Some("peer-1".into()),
        };

        let json: serde_json::Value = serde_json::to_value(&msg).unwrap();
        // app.js: if (msg.origin !== peerId) applyToPlayer();
        assert_eq!(json["origin"], "peer-1");
    }

    #[test]
    fn room_state_serialises_the_fields_the_drift_maths_needs() {
        let json: serde_json::Value = serde_json::to_value(RoomState::default()).unwrap();

        for field in ["video_id", "playing", "position", "rate", "updated_at"] {
            assert!(
                json.get(field).is_some(),
                "app.js projects the timeline from `{field}`"
            );
        }
        assert!(json["video_id"].is_null(), "an empty room has no video");
        assert_eq!(json["rate"], 1.0);
    }

    #[test]
    fn state_survives_a_round_trip() {
        let state = RoomState {
            video_id: Some("abc123".into()),
            playing: true,
            position: 61.25,
            rate: 1.5,
            updated_at: 1.7e12,
        };

        let back: RoomState =
            serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();

        assert_eq!(back.video_id, state.video_id);
        assert_eq!(back.playing, state.playing);
        assert_eq!(back.position, state.position);
        assert_eq!(back.rate, state.rate);
        assert_eq!(back.updated_at, state.updated_at);
    }
}
