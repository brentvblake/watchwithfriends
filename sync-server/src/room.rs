use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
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

    /// Peer id of the host: whoever created the room. Passed on rather than
    /// lost when that peer leaves, so the room outlives its founder.
    host: Mutex<Option<String>>,

    /// Arrival counter, handed out to members as they join.
    next_seq: AtomicU64,

    /// Open sockets, joined or not. A room is only safe to discard at zero;
    /// counting members instead would drop a room out from under a peer that
    /// has connected but not yet sent its `join`.
    connections: AtomicUsize,

    pub tx: broadcast::Sender<ServerMessage>,
}

impl Room {
    pub fn new(id: String) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            id,
            state: Mutex::new(RoomState::default()),
            members: Mutex::new(HashMap::new()),
            host: Mutex::new(None),
            next_seq: AtomicU64::new(0),
            connections: AtomicUsize::new(0),
            tx,
        }
    }

    /// Peer id of the current host, if the room has one.
    pub fn host(&self) -> Option<String> {
        self.host.lock().expect("room host poisoned").clone()
    }

    /// Note that a socket has opened against this room.
    pub fn connect(&self) {
        self.connections.fetch_add(1, Ordering::SeqCst);
    }

    /// Note that a socket has closed.
    pub fn disconnect(&self) {
        self.connections.fetch_sub(1, Ordering::SeqCst);
    }

    /// True when nothing is holding this room open any more.
    pub fn is_idle(&self) -> bool {
        self.connections.load(Ordering::SeqCst) == 0
            && self.members.lock().expect("room members poisoned").is_empty()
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
        {
            let mut members = self.members.lock().expect("room members poisoned");

            // Rejoining under a new name keeps your original arrival order, so
            // renaming yourself cannot cost you the host role.
            let seq = match members.get(id) {
                Some(existing) => existing.seq,
                None => self.next_seq.fetch_add(1, Ordering::SeqCst),
            };

            members.insert(
                id.to_string(),
                Member {
                    id: id.to_string(),
                    name,
                    seq,
                },
            );
        }

        // Creating a room makes you its host.
        {
            let mut host = self.host.lock().expect("room host poisoned");
            if host.is_none() {
                *host = Some(id.to_string());
            }
        }

        self.announce_members();
    }

    pub fn remove_member(&self, id: &str) {
        let removed = self.members.lock().expect("room members poisoned").remove(id);
        if removed.is_none() {
            return;
        }

        // If the host just left, the role passes to whoever has been here
        // longest, so the room carries on without them.
        {
            let mut host = self.host.lock().expect("room host poisoned");
            if host.as_deref() == Some(id) {
                let members = self.members.lock().expect("room members poisoned");
                *host = members
                    .values()
                    .min_by_key(|m| m.seq)
                    .map(|m| m.id.clone());
            }
        }

        self.announce_members();
    }

    /// Tell the room who is in it and who is hosting.
    fn announce_members(&self) {
        let _ = self.tx.send(ServerMessage::Members {
            members: self.member_list(),
            host: self.host(),
        });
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

    /// Relay a chat message.
    ///
    /// `from` is a peer id, which is a UUID and means nothing to a reader, so
    /// it is resolved to that peer's display name before it goes out.
    pub fn chat(&self, from: &str, text: String) {
        let name = self
            .members
            .lock()
            .expect("room members poisoned")
            .get(from)
            .map(|m| m.name.clone())
            .unwrap_or_else(|| "Guest".to_string());

        let _ = self.tx.send(ServerMessage::Chat {
            from: name,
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

    /// Drop a room once nothing is holding it open.
    ///
    /// Without this, every room id anyone ever connects to stays in memory for
    /// the life of the process.
    pub fn release(&self, room_id: &str) {
        let mut rooms = self.rooms.lock().expect("room manager poisoned");
        if let Some(room) = rooms.get(room_id) {
            if room.is_idle() {
                rooms.remove(room_id);
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ServerMessage;

    /// Pull the next message off a receiver, failing the test if none arrived.
    fn next(rx: &mut broadcast::Receiver<ServerMessage>) -> ServerMessage {
        rx.try_recv().expect("expected a broadcast message")
    }

    fn state_of(msg: &ServerMessage) -> &RoomState {
        match msg {
            ServerMessage::Sync { state, .. } => state,
            other => panic!("expected a sync message, got {other:?}"),
        }
    }

    #[test]
    fn new_room_starts_empty_and_paused() {
        let room = Room::new("test".into());
        let st = room.snapshot();

        assert_eq!(st.video_id, None);
        assert!(!st.playing);
        assert_eq!(st.position, 0.0);
        assert_eq!(st.rate, 1.0);
        assert!(room.member_list().is_empty());
    }

    #[test]
    fn play_sets_playing_and_position() {
        let room = Room::new("test".into());
        let mut rx = room.subscribe();

        room.apply("peer-a", Command::Play { position: 42.5 });

        let st = room.snapshot();
        assert!(st.playing);
        assert_eq!(st.position, 42.5);
        assert!(st.updated_at > 0.0, "play must stamp the server clock");

        // Everyone in the room hears about it, tagged with who did it.
        match next(&mut rx) {
            ServerMessage::Sync { origin, .. } => {
                assert_eq!(origin.as_deref(), Some("peer-a"));
            }
            other => panic!("expected sync, got {other:?}"),
        }
    }

    #[test]
    fn pause_keeps_position_but_stops_playback() {
        let room = Room::new("test".into());
        room.apply("peer-a", Command::Play { position: 10.0 });
        room.apply("peer-a", Command::Pause { position: 17.25 });

        let st = room.snapshot();
        assert!(!st.playing);
        assert_eq!(st.position, 17.25);
    }

    #[test]
    fn seek_preserves_play_state() {
        let room = Room::new("test".into());

        // Seeking while playing stays playing.
        room.apply("peer-a", Command::Play { position: 5.0 });
        room.apply("peer-a", Command::Seek { position: 90.0 });
        let st = room.snapshot();
        assert!(st.playing, "a seek must not pause the room");
        assert_eq!(st.position, 90.0);

        // Seeking while paused stays paused.
        room.apply("peer-a", Command::Pause { position: 90.0 });
        room.apply("peer-a", Command::Seek { position: 12.0 });
        let st = room.snapshot();
        assert!(!st.playing, "a seek must not start playback");
        assert_eq!(st.position, 12.0);
    }

    #[test]
    fn load_rewinds_and_pauses() {
        let room = Room::new("test".into());
        room.apply("peer-a", Command::Play { position: 500.0 });

        room.apply(
            "peer-a",
            Command::Load {
                video_id: "dQw4w9WgXcQ".into(),
            },
        );

        let st = room.snapshot();
        assert_eq!(st.video_id.as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(st.position, 0.0, "a new video starts at zero");
        assert!(!st.playing, "a new video starts paused");
    }

    #[test]
    fn negative_positions_are_clamped_to_zero() {
        let room = Room::new("test".into());

        for cmd in [
            Command::Play { position: -5.0 },
            Command::Pause { position: -1.0 },
            Command::Seek { position: -99.0 },
        ] {
            room.apply("peer-a", cmd);
            assert_eq!(
                room.snapshot().position,
                0.0,
                "a negative position must never reach the clients"
            );
        }
    }

    #[test]
    fn rate_is_clamped_to_the_supported_range() {
        let room = Room::new("test".into());

        room.apply("peer-a", Command::Rate { rate: 99.0 });
        assert_eq!(room.snapshot().rate, 2.0, "rate must cap at 2.0");

        room.apply("peer-a", Command::Rate { rate: 0.0 });
        assert_eq!(room.snapshot().rate, 0.25, "rate must floor at 0.25");

        room.apply("peer-a", Command::Rate { rate: 1.5 });
        assert_eq!(room.snapshot().rate, 1.5, "a valid rate passes through");
    }

    #[test]
    fn rate_change_does_not_move_the_playhead() {
        let room = Room::new("test".into());
        room.apply("peer-a", Command::Play { position: 33.0 });

        room.apply("peer-b", Command::Rate { rate: 2.0 });

        let st = room.snapshot();
        assert_eq!(st.position, 33.0, "changing speed must not seek");
        assert!(st.playing, "changing speed must not pause");
    }

    #[test]
    fn updated_at_advances_so_clients_can_project_the_timeline() {
        let room = Room::new("test".into());
        room.apply("peer-a", Command::Play { position: 0.0 });
        let first = room.snapshot().updated_at;

        std::thread::sleep(std::time::Duration::from_millis(5));
        room.apply("peer-a", Command::Seek { position: 1.0 });
        let second = room.snapshot().updated_at;

        assert!(
            second > first,
            "each command must re-stamp updated_at, or drift maths breaks"
        );
    }

    #[test]
    fn members_are_tracked_and_announced() {
        let room = Room::new("test".into());
        let mut rx = room.subscribe();

        room.add_member("id-1", "Brent".into());
        match next(&mut rx) {
            ServerMessage::Members { members, .. } => assert_eq!(members.len(), 1),
            other => panic!("expected members, got {other:?}"),
        }

        room.add_member("id-2", "Friend".into());
        assert_eq!(room.member_list().len(), 2);

        room.remove_member("id-1");
        let left = room.member_list();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].name, "Friend");
    }

    #[test]
    fn removing_an_unknown_member_is_silent() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Brent".into());
        let mut rx = room.subscribe();

        room.remove_member("never-joined");

        assert!(
            rx.try_recv().is_err(),
            "a no-op removal must not spam the room"
        );
    }

    #[test]
    fn rejoining_under_a_new_name_replaces_the_old_entry() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Brent".into());
        room.add_member("id-1", "Brent (phone)".into());

        let members = room.member_list();
        assert_eq!(members.len(), 1, "same peer id must not appear twice");
        assert_eq!(members[0].name, "Brent (phone)");
    }

    #[test]
    fn member_list_is_sorted_case_insensitively() {
        let room = Room::new("test".into());
        room.add_member("1", "zoe".into());
        room.add_member("2", "Brent".into());
        room.add_member("3", "alice".into());

        let names: Vec<String> = room.member_list().into_iter().map(|m| m.name).collect();
        assert_eq!(names, vec!["alice", "Brent", "zoe"]);
    }

    #[test]
    fn chat_reaches_the_room_named_after_its_sender() {
        // Regression: this used to send the peer id, so the chat showed a raw
        // UUID instead of whoever said it.
        let room = Room::new("test".into());
        room.add_member("peer-uuid-1", "Brent".into());
        let mut rx = room.subscribe();

        room.chat("peer-uuid-1", "starting in 5".into());

        match next(&mut rx) {
            ServerMessage::Chat { from, text, .. } => {
                assert_eq!(from, "Brent", "a UUID is no use to a reader");
                assert_eq!(text, "starting in 5");
            }
            other => panic!("expected chat, got {other:?}"),
        }
    }

    #[test]
    fn chat_from_an_unknown_peer_is_still_readable() {
        let room = Room::new("test".into());
        let mut rx = room.subscribe();

        room.chat("never-joined", "hello".into());

        match next(&mut rx) {
            ServerMessage::Chat { from, .. } => assert_eq!(from, "Guest"),
            other => panic!("expected chat, got {other:?}"),
        }
    }

    #[test]
    fn a_renamed_peer_chats_under_the_new_name() {
        let room = Room::new("test".into());
        room.add_member("peer-1", "Brent".into());
        room.add_member("peer-1", "Brent (phone)".into());
        let mut rx = room.subscribe();

        room.chat("peer-1", "still me".into());

        match next(&mut rx) {
            ServerMessage::Chat { from, .. } => assert_eq!(from, "Brent (phone)"),
            other => panic!("expected chat, got {other:?}"),
        }
    }

    #[test]
    fn late_joiners_get_the_current_state() {
        let room = Room::new("test".into());
        room.apply(
            "peer-a",
            Command::Load {
                video_id: "abc123".into(),
            },
        );
        room.apply("peer-a", Command::Play { position: 120.0 });

        // A peer that subscribes now missed the broadcasts, but the snapshot
        // it is handed on join still describes the room.
        let st = room.snapshot();
        assert_eq!(st.video_id.as_deref(), Some("abc123"));
        assert!(st.playing);
        assert_eq!(st.position, 120.0);
    }

    #[test]
    fn every_subscriber_sees_each_command() {
        let room = Room::new("test".into());
        let mut a = room.subscribe();
        let mut b = room.subscribe();

        room.apply("peer-a", Command::Play { position: 7.0 });

        assert_eq!(state_of(&next(&mut a)).position, 7.0);
        assert_eq!(state_of(&next(&mut b)).position, 7.0);
    }

    #[test]
    fn manager_reuses_a_room_for_the_same_id() {
        let mgr = RoomManager::new();
        let first = mgr.join("movie-night");
        let second = mgr.join("movie-night");

        assert!(
            Arc::ptr_eq(&first, &second),
            "joining twice must land in the same room, not a copy"
        );

        first.apply("peer-a", Command::Play { position: 3.0 });
        assert_eq!(second.snapshot().position, 3.0);
    }

    #[test]
    fn manager_keeps_rooms_separate() {
        let mgr = RoomManager::new();
        let a = mgr.join("room-a");
        let b = mgr.join("room-b");

        a.apply("peer-a", Command::Play { position: 50.0 });

        assert_eq!(b.snapshot().position, 0.0, "rooms must not bleed into each other");
        assert!(!b.snapshot().playing);
    }

    #[test]
    fn manager_lists_rooms_sorted() {
        let mgr = RoomManager::new();
        mgr.join("zulu");
        mgr.join("alpha");
        mgr.join("mike");

        assert_eq!(mgr.list(), vec!["alpha", "mike", "zulu"]);
    }

    #[test]
    fn now_millis_looks_like_a_unix_timestamp() {
        let now = now_millis();
        // 2020-01-01 in ms; guards against a seconds/millis mix-up.
        assert!(now > 1_577_836_800_000.0, "clock must be in milliseconds");
    }

    // --- host role ---------------------------------------------------------

    #[test]
    fn creating_a_room_makes_you_the_host() {
        let room = Room::new("test".into());
        assert_eq!(room.host(), None, "an empty room has no host");

        room.add_member("id-1", "Brent".into());
        assert_eq!(room.host().as_deref(), Some("id-1"));
    }

    #[test]
    fn joining_an_existing_room_does_not_take_the_host_role() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Brent".into());
        room.add_member("id-2", "Friend".into());

        assert_eq!(
            room.host().as_deref(),
            Some("id-1"),
            "the founder stays host while they are present"
        );
    }

    #[test]
    fn the_host_role_passes_on_when_the_host_leaves() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Host".into());
        room.add_member("id-2", "Second".into());
        room.add_member("id-3", "Third".into());

        room.remove_member("id-1");

        assert_eq!(
            room.host().as_deref(),
            Some("id-2"),
            "the role goes to whoever has been here longest, not at random"
        );
    }

    #[test]
    fn a_guest_leaving_does_not_disturb_the_host() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Host".into());
        room.add_member("id-2", "Guest".into());

        room.remove_member("id-2");

        assert_eq!(room.host().as_deref(), Some("id-1"));
    }

    #[test]
    fn the_last_peer_leaving_clears_the_host() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Host".into());

        room.remove_member("id-1");

        assert_eq!(room.host(), None);
        assert!(room.member_list().is_empty());
    }

    #[test]
    fn renaming_yourself_does_not_cost_you_the_host_role() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Host".into());
        room.add_member("id-2", "Guest".into());

        // A second join from the same peer is a rename, not a new arrival.
        room.add_member("id-1", "Host (phone)".into());

        assert_eq!(
            room.host().as_deref(),
            Some("id-1"),
            "a rename must not look like leaving and coming back"
        );
    }

    #[test]
    fn a_rename_keeps_arrival_order_intact() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Host".into());
        room.add_member("id-2", "Second".into());
        room.add_member("id-3", "Third".into());

        room.add_member("id-2", "Second renamed".into());

        // A third member is needed for this to prove anything: with only one
        // peer left it inherits the room whatever its arrival order says.
        room.remove_member("id-1");
        assert_eq!(
            room.host().as_deref(),
            Some("id-2"),
            "a rename must not send you to the back of the queue"
        );
    }

    #[test]
    fn the_host_is_announced_with_the_member_list() {
        let room = Room::new("test".into());
        let mut rx = room.subscribe();

        room.add_member("id-1", "Host".into());

        match next(&mut rx) {
            ServerMessage::Members { host, .. } => {
                assert_eq!(host.as_deref(), Some("id-1"));
            }
            other => panic!("expected members, got {other:?}"),
        }
    }

    #[test]
    fn a_handover_is_announced() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Host".into());
        room.add_member("id-2", "Guest".into());
        let mut rx = room.subscribe();

        room.remove_member("id-1");

        match next(&mut rx) {
            ServerMessage::Members { host, members } => {
                assert_eq!(host.as_deref(), Some("id-2"));
                assert_eq!(members.len(), 1);
            }
            other => panic!("expected members, got {other:?}"),
        }
    }

    // --- room lifetime -----------------------------------------------------

    #[test]
    fn a_room_with_an_open_socket_is_not_idle() {
        let room = Room::new("test".into());
        assert!(room.is_idle(), "a fresh room is idle");

        room.connect();
        assert!(
            !room.is_idle(),
            "a connected-but-not-joined peer must hold the room open"
        );

        room.disconnect();
        assert!(room.is_idle());
    }

    #[test]
    fn a_room_with_members_is_not_idle() {
        let room = Room::new("test".into());
        room.add_member("id-1", "Brent".into());

        assert!(!room.is_idle());
    }

    #[test]
    fn the_manager_discards_idle_rooms() {
        let mgr = RoomManager::new();
        let room = mgr.join("movie-night");
        room.connect();
        assert_eq!(mgr.list(), vec!["movie-night"]);

        // Still held open while the socket is alive.
        mgr.release("movie-night");
        assert_eq!(mgr.list(), vec!["movie-night"]);

        room.disconnect();
        mgr.release("movie-night");
        assert!(
            mgr.list().is_empty(),
            "rooms must not accumulate for the life of the process"
        );
    }

    #[test]
    fn releasing_a_busy_room_is_a_no_op() {
        let mgr = RoomManager::new();
        let room = mgr.join("busy");
        room.connect();
        room.add_member("id-1", "Brent".into());

        mgr.release("busy");

        assert_eq!(mgr.list(), vec!["busy"]);
    }

    #[test]
    fn releasing_an_unknown_room_is_harmless() {
        let mgr = RoomManager::new();
        mgr.release("never-existed");
        assert!(mgr.list().is_empty());
    }

    #[test]
    fn a_rejoined_room_starts_clean() {
        let mgr = RoomManager::new();
        {
            let room = mgr.join("movie-night");
            room.connect();
            room.add_member("id-1", "Brent".into());
            room.apply("id-1", Command::Play { position: 500.0 });
            room.remove_member("id-1");
            room.disconnect();
        }
        mgr.release("movie-night");

        let fresh = mgr.join("movie-night");
        assert_eq!(
            fresh.snapshot().position,
            0.0,
            "a discarded room must not leave its playhead behind"
        );
        assert_eq!(fresh.host(), None);
    }
}

