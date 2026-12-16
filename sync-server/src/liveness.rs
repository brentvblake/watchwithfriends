//! Knowing when nobody is using the app any more.
//!
//! On Windows a release build has no console, so there is no window to close
//! and no obvious way to stop the program. Closing the browser left it
//! running, and every launch started another one - a task manager full of
//! copies, each holding the next port.
//!
//! So the page says it is still there, a few times a minute, and the program
//! stops when nothing has said so for a while. That works whichever transport
//! the page is using, which matters: once a peer-to-peer room is joined the
//! page closes its WebSocket to this server, so counting sockets would have
//! shut the program down mid-session.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// How long without a word from any page before shutting down.
///
/// Comfortably longer than the page's heartbeat, so one missed beat while a
/// machine is busy does not close the app underneath somebody.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(45);

/// How long to wait for the first page before concluding none is coming.
///
/// A browser that failed to open should not leave a program running for
/// ever, but a slow machine opening a cold browser deserves some patience.
pub const STARTUP_GRACE: Duration = Duration::from_secs(150);

/// How often to look.
pub const CHECK_EVERY: Duration = Duration::from_secs(5);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Tracks whether anybody is still looking at the app.
#[derive(Clone, Debug)]
pub struct Liveness {
    last_seen: Arc<AtomicU64>,
    seen_any: Arc<AtomicBool>,
    farewell: Arc<AtomicBool>,
    started: u64,
}

impl Default for Liveness {
    fn default() -> Self {
        Self::new()
    }
}

impl Liveness {
    pub fn new() -> Self {
        Self {
            last_seen: Arc::new(AtomicU64::new(0)),
            seen_any: Arc::new(AtomicBool::new(false)),
            farewell: Arc::new(AtomicBool::new(false)),
            started: now_ms(),
        }
    }

    /// A page says it is still open.
    pub fn touch(&self) {
        self.last_seen.store(now_ms(), Ordering::SeqCst);
        self.seen_any.store(true, Ordering::SeqCst);
        self.farewell.store(false, Ordering::SeqCst);
    }

    /// A page says it is closing, so there is no need to wait out the idle
    /// timeout.
    pub fn farewell(&self) {
        self.farewell.store(true, Ordering::SeqCst);
    }

    pub fn has_seen_anyone(&self) -> bool {
        self.seen_any.load(Ordering::SeqCst)
    }

    /// Whether the program should stop, and why.
    ///
    /// Taking `now` and the durations as arguments keeps this a plain
    /// decision that can be tested without waiting for real minutes to pass.
    pub fn verdict_at(&self, now: u64, idle: Duration, grace: Duration) -> Option<&'static str> {
        if self.farewell.load(Ordering::SeqCst) && self.seen_any.load(Ordering::SeqCst) {
            return Some("the window was closed");
        }

        if !self.seen_any.load(Ordering::SeqCst) {
            return if now.saturating_sub(self.started) > grace.as_millis() as u64 {
                Some("no browser ever connected")
            } else {
                None
            };
        }

        let quiet = now.saturating_sub(self.last_seen.load(Ordering::SeqCst));
        if quiet > idle.as_millis() as u64 {
            Some("nobody is using it any more")
        } else {
            None
        }
    }

    /// The same decision, now, with the usual timings.
    pub fn verdict(&self) -> Option<&'static str> {
        self.verdict_at(now_ms(), IDLE_TIMEOUT, STARTUP_GRACE)
    }

    /// For tests: pretend the last word came at this moment.
    pub fn set_last_seen(&self, at: u64) {
        self.last_seen.store(at, Ordering::SeqCst);
        self.seen_any.store(true, Ordering::SeqCst);
    }

    pub fn started_at(&self) -> u64 {
        self.started
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const IDLE: Duration = Duration::from_secs(45);
    const GRACE: Duration = Duration::from_secs(150);

    #[test]
    fn a_fresh_start_waits_for_a_browser() {
        let live = Liveness::new();
        let start = live.started_at();

        assert_eq!(live.verdict_at(start + 1_000, IDLE, GRACE), None);
        assert_eq!(live.verdict_at(start + 60_000, IDLE, GRACE), None);
    }

    #[test]
    fn a_browser_that_never_arrives_does_not_leave_it_running_for_ever() {
        let live = Liveness::new();
        let start = live.started_at();

        assert_eq!(
            live.verdict_at(start + 151_000, IDLE, GRACE),
            Some("no browser ever connected")
        );
    }

    #[test]
    fn a_page_that_keeps_in_touch_keeps_it_alive() {
        let live = Liveness::new();
        live.set_last_seen(1_000_000);

        assert_eq!(live.verdict_at(1_010_000, IDLE, GRACE), None);
        assert_eq!(live.verdict_at(1_044_000, IDLE, GRACE), None);
    }

    #[test]
    fn silence_for_long_enough_stops_it() {
        let live = Liveness::new();
        live.set_last_seen(1_000_000);

        assert_eq!(
            live.verdict_at(1_046_000, IDLE, GRACE),
            Some("nobody is using it any more")
        );
    }

    #[test]
    fn one_missed_beat_does_not_close_the_app_underneath_somebody() {
        // The page speaks every ten seconds; the timeout is forty-five. A
        // busy machine skipping a beat or two must not be fatal.
        let live = Liveness::new();
        live.set_last_seen(1_000_000);

        assert_eq!(live.verdict_at(1_020_000, IDLE, GRACE), None);
        assert_eq!(live.verdict_at(1_030_000, IDLE, GRACE), None);
    }

    #[test]
    fn a_closing_page_does_not_wait_out_the_timeout() {
        let live = Liveness::new();
        live.touch();
        live.farewell();

        assert_eq!(live.verdict(), Some("the window was closed"));
    }

    #[test]
    fn a_farewell_before_anyone_arrived_is_ignored() {
        // Otherwise a stray request could stop a program nobody has used yet.
        let live = Liveness::new();
        live.farewell();

        assert_eq!(live.verdict(), None);
    }

    #[test]
    fn coming_back_cancels_a_farewell() {
        // Reloading the page sends a farewell and then reconnects.
        let live = Liveness::new();
        live.touch();
        live.farewell();
        live.touch();

        assert_eq!(live.verdict(), None);
    }

    #[test]
    fn the_timeout_leaves_room_for_the_heartbeat() {
        // A timeout shorter than a couple of heartbeats would close the app
        // on anyone whose machine stalled briefly.
        assert!(IDLE_TIMEOUT >= Duration::from_secs(30));
        assert!(STARTUP_GRACE > IDLE_TIMEOUT);
        assert!(CHECK_EVERY < IDLE_TIMEOUT);
    }
}
