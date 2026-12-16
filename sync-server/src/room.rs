use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::broadcast;

use crate::protocol::{Command, Member, RoomState, ServerMessage};

const BROADCAST_CAPACITY: usize = 512;

/// Server clock in unix milliseconds, as a float so it can cross the wire
/// without precision loss for the next ~292 million years.
pub fn now_millis() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

#[derive(Debug)]
pub struct Room {
    pub id: String,
    state: Mutex<RoomState>,
    members: Mutex<HashMap<String, Member>>,
    pub tx: broadcast::Sender<ServerMessage>,
}

impl Room {
    pub fn new(id: String) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            id,
            state: Mutex::new(RoomState::default()),
            members: Mutex::new(HashMap::new()),
            tx,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ServerMessage> {
        self.tx.subscribe()
    }

    pub fn snapshot(&self) -> RoomState {
        self.state.lock().expect("room state poisoned").clone()
    }

    pub fn member_list(&self) -> Vec<Member> {
        let mut list: Vec<Member> = self
            .members
            .lock()
            .expect("room members poisoned")
            .values()
            .cloned()
            .collect();
        list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        list
    }

    pub fn add_member(&self, id: &str, name: String) {
        let member = Member {
            id: id.to_string(),
            name,
        };
        self.members
            .lock()
            .expect("room members poisoned")
            .insert(id.to_string(), member);

        let _ = self.tx.send(ServerMessage::Members {
            members: self.member_list(),
        });
    }

    pub fn remove_member(&self, id: &str) {
        let removed = self.members.lock().expect("room members poisoned").remove(id);
        if removed.is_some() {
            let _ = self.tx.send(ServerMessage::Members {
                members: self.member_list(),
            });
        }
    }

    /// Apply a command to the shared state and tell everybody about it.
    pub fn apply(&self, origin: &str, cmd: Command) {
        {
            let mut st = self.state.lock().expect("room state poisoned");
            let now = now_millis();

            match cmd {
                Command::Load { video_id } => {
                    st.video_id = Some(video_id);
                    st.playing = false;
                    st.position = 0.0;
                    st.updated_at = now;
                }
                Command::Play { position } => {
                    st.playing = true;
                    st.position = position.max(0.0);
                    st.updated_at = now;
                }
                Command::Pause { position } => {
                    st.playing = false;
                    st.position = position.max(0.0);
                    st.updated_at = now;
                }
                Command::Seek { position } => {
                    st.position = position.max(0.0);
                    st.updated_at = now;
                }
                Command::Rate { rate } => {
                    st.rate = rate.clamp(0.25, 2.0);
                    st.updated_at = now;
                }
            }
        }

        let _ = self.tx.send(ServerMessage::Sync {
            state: self.snapshot(),
            server_time: now_millis(),
            origin: Some(origin.to_string()),
        });
    }

    pub fn chat(&self, from: &str, text: String) {
        let _ = self.tx.send(ServerMessage::Chat {
            from: from.to_string(),
            text,
            server_time: now_millis(),
        });
    }
}

#[derive(Default)]
pub struct RoomManager {
    rooms: Mutex<HashMap<String, Arc<Room>>>,
}

impl RoomManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Get (or lazily create) a room.
    pub fn join(&self, room_id: &str) -> Arc<Room> {
        let mut rooms = self.rooms.lock().expect("room manager poisoned");
        rooms
            .entry(room_id.to_string())
            .or_insert_with(|| Arc::new(Room::new(room_id.to_string())))
            .clone()
    }

    pub fn list(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .rooms
            .lock()
            .expect("room manager poisoned")
            .keys()
            .cloned()
            .collect();
        ids.sort();
        ids
    }
}
