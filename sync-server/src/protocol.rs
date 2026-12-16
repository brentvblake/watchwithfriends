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
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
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
    },

    /// The shared state changed.
    Sync {
        state: RoomState,
        server_time: f64,
        /// Peer that caused the change; clients use this to ignore their own echo.
        origin: Option<String>,
    },

    /// The member list changed.
    Members { members: Vec<Member> },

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
}
