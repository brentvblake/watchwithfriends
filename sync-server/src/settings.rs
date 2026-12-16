//! Settings that live on disk rather than in a browser profile.
//!
//! Your name, the relay, the room you last used: all of it used to sit in
//! `localStorage`, which means it is lost when the browser profile is cleared
//! and is not shared if you open the app in a different browser. A file is
//! simpler to reason about and can be edited or copied between machines.
//!
//! Deliberately small: a flat set of known keys, a size cap, and an atomic
//! write. It is a preferences file, not a database.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// Largest settings file accepted, generous for a handful of short strings.
pub const MAX_BYTES: usize = 16 * 1024;

/// Longest value kept for any single field.
const MAX_VALUE_LEN: usize = 256;

/// What the app remembers between sessions.
///
/// Every field is optional, so an older or hand-edited file still loads, and
/// unknown keys are discarded rather than carried around.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Settings {
    /// Display name shown to everyone else.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,

    /// Relay address, when overriding the one built in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,

    /// The room last opened.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,

    /// Screen-share quality preset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,

    /// Who was last watched with, for the reconnect button.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub friend: Option<String>,

    /// Audio input to send with a screen share.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_source: Option<String>,
}

impl Settings {
    /// Trim every field and drop anything empty or absurdly long.
    ///
    /// Applied on the way in *and* on the way out, so a hand-edited file
    /// cannot put the app into a strange state either.
    pub fn tidy(mut self) -> Self {
        fn clean(value: &mut Option<String>) {
            let Some(text) = value.take() else { return };

            let trimmed: String = text.trim().chars().take(MAX_VALUE_LEN).collect();
            if !trimmed.is_empty() {
                *value = Some(trimmed);
            }
        }

        clean(&mut self.name);
        clean(&mut self.relay);
        clean(&mut self.room);
        clean(&mut self.quality);
        clean(&mut self.friend);
        clean(&mut self.audio_source);
        self
    }

    /// Overlay whatever the update specifies, leaving the rest alone.
    ///
    /// A partial save - recording the quality, say - must not wipe the name.
    pub fn merge(mut self, update: Settings) -> Self {
        if update.name.is_some() {
            self.name = update.name;
        }
        if update.relay.is_some() {
            self.relay = update.relay;
        }
        if update.room.is_some() {
            self.room = update.room;
        }
        if update.quality.is_some() {
            self.quality = update.quality;
        }
        if update.friend.is_some() {
            self.friend = update.friend;
        }
        if update.audio_source.is_some() {
            self.audio_source = update.audio_source;
        }
        self.tidy()
    }
}

/// Where the settings file belongs on this platform.
///
/// Written by hand rather than with a crate: it is three branches, and the
/// app already avoids dependencies it does not need.
pub fn settings_path() -> Option<PathBuf> {
    let dir = if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
    }?;

    Some(dir.join("watch-party").join("settings.json"))
}

/// Read the settings, or the defaults when there are none.
///
/// A missing file is normal. A corrupt one is reported, because silently
/// starting from nothing would look like the settings had been lost.
pub fn load_from(path: &std::path::Path) -> Result<Settings, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Settings::default())
        }
        Err(err) => return Err(format!("could not read {}: {err}", path.display())),
    };

    if text.len() > MAX_BYTES {
        return Err(format!("{} is larger than a settings file should be", path.display()));
    }

    serde_json::from_str::<Settings>(&text)
        .map(Settings::tidy)
        .map_err(|err| format!("{} is not valid settings: {err}", path.display()))
}

/// Write the settings, creating the directory if needed.
///
/// Written to a temporary file and renamed, so an interrupted save cannot
/// leave a half-written file where the settings used to be.
pub fn save_to(path: &std::path::Path, settings: &Settings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("could not create {}: {err}", parent.display()))?;
    }

    let text = serde_json::to_string_pretty(settings)
        .map_err(|err| format!("could not encode settings: {err}"))?;

    let temporary = path.with_extension("json.tmp");
    std::fs::write(&temporary, text.as_bytes())
        .map_err(|err| format!("could not write {}: {err}", temporary.display()))?;

    std::fs::rename(&temporary, path).map_err(|err| {
        let _ = std::fs::remove_file(&temporary);
        format!("could not save {}: {err}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "watch-party-settings-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("settings.json")
    }

    #[test]
    fn missing_settings_are_the_defaults_not_an_error() {
        let path = scratch();
        assert_eq!(load_from(&path).unwrap(), Settings::default());
    }

    #[test]
    fn settings_survive_a_round_trip() {
        let path = scratch();
        let settings = Settings {
            name: Some("Brent".into()),
            relay: Some("https://relay.example".into()),
            room: Some("friday-night".into()),
            quality: Some("sharp".into()),
            friend: Some("Alex".into()),
            audio_source: Some("monitor-1".into()),
        };

        save_to(&path, &settings).unwrap();

        assert_eq!(load_from(&path).unwrap(), settings);
    }

    #[test]
    fn a_partial_save_keeps_the_rest() {
        // Recording the quality must not wipe the name.
        let existing = Settings {
            name: Some("Brent".into()),
            room: Some("friday-night".into()),
            ..Default::default()
        };

        let merged = existing.merge(Settings {
            quality: Some("sharp".into()),
            ..Default::default()
        });

        assert_eq!(merged.name.as_deref(), Some("Brent"));
        assert_eq!(merged.room.as_deref(), Some("friday-night"));
        assert_eq!(merged.quality.as_deref(), Some("sharp"));
    }

    #[test]
    fn the_audio_source_merges_like_the_rest() {
        let merged = Settings {
            name: Some("Brent".into()),
            ..Default::default()
        }
        .merge(Settings {
            audio_source: Some("monitor-1".into()),
            ..Default::default()
        });

        assert_eq!(merged.name.as_deref(), Some("Brent"));
        assert_eq!(merged.audio_source.as_deref(), Some("monitor-1"));
    }

    #[test]
    fn values_are_trimmed_and_empties_dropped() {
        let tidied = Settings {
            name: Some("  Brent  ".into()),
            room: Some("   ".into()),
            ..Default::default()
        }
        .tidy();

        assert_eq!(tidied.name.as_deref(), Some("Brent"));
        assert_eq!(tidied.room, None, "an empty value is no value");
    }

    #[test]
    fn an_absurdly_long_value_is_capped() {
        let tidied = Settings {
            name: Some("y".repeat(10_000)),
            ..Default::default()
        }
        .tidy();

        assert_eq!(tidied.name.unwrap().chars().count(), MAX_VALUE_LEN);
    }

    #[test]
    fn a_value_is_capped_in_characters_not_bytes() {
        // Cutting by bytes would split a surrogate pair and produce rubbish.
        let tidied = Settings {
            name: Some("👋".repeat(500)),
            ..Default::default()
        }
        .tidy();

        let name = tidied.name.unwrap();
        assert_eq!(name.chars().count(), MAX_VALUE_LEN);
        assert!(!name.contains('\u{FFFD}'));
    }

    #[test]
    fn unknown_keys_are_discarded_rather_than_carried() {
        let path = scratch();
        std::fs::write(&path, r#"{"name":"Brent","favourite_colour":"blue"}"#).unwrap();

        let loaded = load_from(&path).unwrap();

        assert_eq!(loaded.name.as_deref(), Some("Brent"));
        save_to(&path, &loaded).unwrap();
        assert!(!std::fs::read_to_string(&path).unwrap().contains("favourite_colour"));
    }

    #[test]
    fn a_corrupt_file_is_reported_not_silently_ignored() {
        // Starting from nothing would look like the settings had been lost.
        let path = scratch();
        std::fs::write(&path, "{ this is not json").unwrap();

        let err = load_from(&path).unwrap_err();
        assert!(err.contains("not valid settings"), "{err}");
    }

    #[test]
    fn an_oversized_file_is_refused() {
        let path = scratch();
        std::fs::write(&path, "x".repeat(MAX_BYTES + 1)).unwrap();

        assert!(load_from(&path).unwrap_err().contains("larger than"));
    }

    #[test]
    fn saving_creates_the_directory() {
        let path = scratch().parent().unwrap().join("nested/deeper/settings.json");

        save_to(&path, &Settings { name: Some("Brent".into()), ..Default::default() }).unwrap();

        assert!(path.exists());
    }

    #[test]
    fn saving_leaves_no_temporary_file_behind() {
        let path = scratch();
        save_to(&path, &Settings::default()).unwrap();

        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn the_settings_path_is_under_a_config_directory() {
        let path = settings_path().expect("this platform should have one");

        assert!(path.ends_with("watch-party/settings.json") || path.ends_with("watch-party\\settings.json"));
    }
}
