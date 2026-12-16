//! Replacing this program with a newer one, in place.
//!
//! Friends should not have to find a file in their downloads folder and drag
//! it over the old one. The app fetches the new build itself, checks it, and
//! swaps itself out.
//!
//! The order of operations is the whole safety story, so it is spelled out:
//!
//!   1. Ask GitHub what the latest release is.
//!   2. Refuse anything whose download is not `https` on `github.com`. The
//!      release payload is written by whoever published it; if that account
//!      were ever taken over, fetching an executable from an arbitrary host is
//!      the one thing this must never do.
//!   3. Download the published `.sha256` alongside it.
//!   4. Download the binary to a temporary file *next to the current one*, so
//!      the final move is a rename within one filesystem and therefore atomic.
//!   5. Hash what arrived and compare. A download cut short fails here, with
//!      the running program untouched.
//!   6. Rename the current binary aside, then move the new one into place.
//!      Windows will not let a running executable be overwritten, but it will
//!      let it be renamed, which is what makes this work on both platforms.
//!   7. Tell the person to restart. The old binary is removed on next startup.
//!
//! The client never supplies a URL. It asks for an update and the server works
//! out what that means, so a page cannot talk the program into downloading
//! something of its choosing.

use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};

/// Where releases are published. Must match the repo the client checks.
pub const REPO: &str = "brentvblake/watchwithfriends";

/// Suffix for the binary we move aside, cleaned up on the next start.
pub const BACKUP_SUFFIX: &str = ".old";

/// How large a release binary may be. A few megabytes is normal; this is a
/// sanity bound so a wrong URL cannot fill the disk.
pub const MAX_DOWNLOAD_BYTES: u64 = 128 * 1024 * 1024;

/// What the running program can say about updating itself.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Readiness {
    /// Updating is possible.
    Ready { target: String },

    /// It is possible in principle, but not for this build.
    Refused { reason: String },
}

/// The file name published for this platform.
///
/// Returns `None` where no build is produced, rather than guessing at one that
/// would not run.
pub fn asset_name() -> Option<&'static str> {
    if cfg!(target_os = "windows") {
        Some("watch-party-windows.exe")
    } else if cfg!(target_os = "linux") {
        Some("watch-party-linux")
    } else {
        None
    }
}

/// Whether a download link may be used.
///
/// Deliberately strict: exactly `https` and exactly GitHub's own hosts. A
/// subdomain check like `ends_with("github.com")` would accept
/// `github.com.evil.test`, so the host is compared outright.
pub fn is_trusted_download(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };

    if parsed.scheme() != "https" {
        return false;
    }

    matches!(
        parsed.host_str(),
        Some("github.com") | Some("objects.githubusercontent.com")
    )
}

/// Read a hash out of the `sha256sum` output format: `<hex>  <filename>`.
///
/// Only the hash is taken; the file name in the line is whatever the build
/// machine called it and is not something to rely on.
pub fn parse_checksum(contents: &str) -> Option<String> {
    let first = contents.split_whitespace().next()?;

    if first.len() != 64 || !first.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }

    Some(first.to_ascii_lowercase())
}

/// Hex-encode a digest, lowercase, to compare against a published checksum.
pub fn hex_digest(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Hash some bytes, for comparing against the published checksum.
pub fn sha256(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_digest(&hasher.finalize())
}

/// Whether a path looks like a build tree rather than an installed program.
///
/// Updating a `cargo build` artifact would replace a file the next build
/// overwrites anyway, and would be baffling. Better to decline and say why.
pub fn looks_like_a_dev_build(path: &Path) -> bool {
    path.components().any(|c| c.as_os_str() == "target")
}

/// Where the new binary is staged and where the old one is kept.
///
/// Both sit beside the current binary so the final move stays within one
/// filesystem, where a rename is atomic. A temporary directory would not be.
pub fn swap_paths(current: &Path) -> (PathBuf, PathBuf) {
    let mut staged = current.as_os_str().to_owned();
    staged.push(".new");

    let mut backup = current.as_os_str().to_owned();
    backup.push(BACKUP_SUFFIX);

    (PathBuf::from(staged), PathBuf::from(backup))
}

/// Can this build replace itself?
pub fn readiness(current: &Path) -> Readiness {
    if update_pending_restart() {
        return Readiness::Refused {
            reason: "An update is installed and waiting. Restart the app to finish.".into(),
        };
    }

    if asset_name().is_none() {
        return Readiness::Refused {
            reason: "There is no published build for this operating system.".into(),
        };
    }

    if looks_like_a_dev_build(current) {
        return Readiness::Refused {
            reason: "This is a development build; update it with git and cargo instead.".into(),
        };
    }

    // Being able to write beside the binary is what the swap needs - not write
    // access to the binary itself, which Windows would refuse while running.
    match current.parent() {
        Some(dir) if is_writable(dir) => Readiness::Ready {
            target: current.display().to_string(),
        },
        Some(dir) => Readiness::Refused {
            reason: format!(
                "Cannot write to {}. Move the app somewhere it can update itself, \
                 such as your Downloads folder.",
                dir.display()
            ),
        },
        None => Readiness::Refused {
            reason: "Could not work out where this program lives.".into(),
        },
    }
}

/// Probe by writing, because permission bits do not tell the whole story on
/// either platform.
fn is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".watch-party-write-test-{}", std::process::id()));

    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Set once an update has been installed, so a second one is refused until
/// the program restarts.
pub static UPDATE_PENDING_RESTART: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Whether an update is installed and waiting for a restart.
pub fn update_pending_restart() -> bool {
    UPDATE_PENDING_RESTART.load(std::sync::atomic::Ordering::SeqCst)
}

/// How many times to retry a move that fails, and how long to pause between.
///
/// Virus scanners open a freshly written executable to inspect it, which
/// locks it for a moment. Retrying costs nothing and turns an alarming
/// failure into a short wait.
const MOVE_ATTEMPTS: u32 = 5;
const MOVE_PAUSE: std::time::Duration = std::time::Duration::from_millis(250);

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;

    for attempt in 0..MOVE_ATTEMPTS {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last = Some(err);
                if attempt + 1 < MOVE_ATTEMPTS {
                    std::thread::sleep(MOVE_PAUSE);
                }
            }
        }
    }

    Err(last.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

/// Put the downloaded binary in place, keeping the old one alongside.
///
/// Returns the path the previous version was moved to, so a caller can mention
/// it if the new one turns out to be broken.
pub fn swap_in(current: &Path, staged: &Path, backup: &Path) -> std::io::Result<PathBuf> {
    // A leftover backup has to go first, because Windows will not rename onto
    // a file that is locked. If it *cannot* go, that is nearly always because
    // it is the previous version and that process is still running - the
    // program was updated and never restarted. Renaming onto it would fail
    // with a bare "Access is denied", which explains nothing.
    if backup.exists() {
        if let Err(err) = std::fs::remove_file(backup) {
            return Err(std::io::Error::new(
                err.kind(),
                format!(
                    "a previous update is still waiting for a restart ({}). \
                     Close the app completely and open it again, then update.",
                    backup.display()
                ),
            ));
        }
    }

    rename_with_retry(current, backup)?;

    // From here the program has no binary at its own path, so a failure must
    // put the old one back rather than leave nothing behind.
    if let Err(err) = rename_with_retry(staged, current) {
        let _ = std::fs::rename(backup, current);
        return Err(err);
    }

    UPDATE_PENDING_RESTART.store(true, std::sync::atomic::Ordering::SeqCst);
    Ok(backup.to_path_buf())
}

/// Make the staged file executable before it is moved into place.
///
/// A no-op on Windows, where the extension decides.
pub fn make_executable(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(path)?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms)?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// Remove the previous version, left behind by an earlier update.
///
/// Called on startup rather than straight after the swap, because on Windows
/// the old file is still mapped while the old process is running.
pub fn clean_up_backup(current: &Path) {
    let (_, backup) = swap_paths(current);
    if backup.exists() {
        let _ = std::fs::remove_file(&backup);
    }
}

/// What went wrong, in words the person reading them can act on.
#[derive(Debug)]
pub struct UpdateError(pub String);

impl std::fmt::Display for UpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for UpdateError {}

fn fail(message: impl Into<String>) -> UpdateError {
    UpdateError(message.into())
}

/// The parts of a GitHub release payload we are willing to read.
#[derive(serde::Deserialize)]
struct ReleasePayload {
    tag_name: String,
    #[serde(default)]
    assets: Vec<AssetPayload>,
}

#[derive(serde::Deserialize)]
struct AssetPayload {
    name: String,
    browser_download_url: String,
}

/// The outcome of a successful update.
#[derive(Debug, Serialize)]
pub struct Applied {
    pub version: String,
    pub previous: String,
    pub restart_required: bool,
}

/// Fetch, verify and install the newest release.
///
/// See the module comment for why the steps are in this order. The caller
/// supplies nothing but the intent: the URL is derived here, so a page cannot
/// choose what gets downloaded.
pub async fn apply_update(current_version: &str) -> Result<Applied, UpdateError> {
    let current = std::env::current_exe()
        .map_err(|e| fail(format!("Could not find this program on disk: {e}")))?;

    if update_pending_restart() {
        return Err(fail(
            "An update is already installed and waiting. Close the app \
             completely and open it again to finish."
                .to_string(),
        ));
    }

    match readiness(&current) {
        Readiness::Refused { reason } => return Err(fail(reason)),
        Readiness::Ready { .. } => {}
    }

    let asset = asset_name().ok_or_else(|| fail("No published build for this system."))?;

    let client = reqwest::Client::builder()
        .user_agent("watch-party-updater")
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| fail(format!("Could not start the download: {e}")))?;

    // 1. What is the latest release?
    let release: ReleasePayload = client
        .get(format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| fail(format!("Could not reach GitHub: {e}")))?
        .error_for_status()
        .map_err(|e| fail(format!("GitHub refused the request: {e}")))?
        .json()
        .await
        .map_err(|e| fail(format!("Could not read GitHub's reply: {e}")))?;

    if !is_newer(&release.tag_name, current_version) {
        return Err(fail(format!(
            "Already up to date ({current_version}); the latest release is {}.",
            release.tag_name
        )));
    }

    // 2. Only ever from GitHub.
    let binary_url = release
        .assets
        .iter()
        .find(|a| a.name == asset)
        .map(|a| a.browser_download_url.clone())
        .ok_or_else(|| fail(format!("Release {} has no {asset}.", release.tag_name)))?;

    let checksum_url = release
        .assets
        .iter()
        .find(|a| a.name == format!("{asset}.sha256"))
        .map(|a| a.browser_download_url.clone())
        .ok_or_else(|| {
            fail(format!(
                "Release {} publishes no checksum for {asset}, so it cannot be \
                 verified. Download it by hand instead.",
                release.tag_name
            ))
        })?;

    for url in [&binary_url, &checksum_url] {
        if !is_trusted_download(url) {
            return Err(fail(
                "That release points somewhere other than GitHub, so it was not \
                 downloaded. Report this."
                    .to_string(),
            ));
        }
    }

    // 3. The published checksum.
    let checksum_text = client
        .get(&checksum_url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| fail(format!("Could not download the checksum: {e}")))?
        .text()
        .await
        .map_err(|e| fail(format!("Could not read the checksum: {e}")))?;

    let expected = parse_checksum(&checksum_text)
        .ok_or_else(|| fail("The published checksum is not readable."))?;

    // 4. The binary itself.
    let response = client
        .get(&binary_url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| fail(format!("Could not download the update: {e}")))?;

    if let Some(len) = response.content_length() {
        if len > MAX_DOWNLOAD_BYTES {
            return Err(fail(format!(
                "That download is {len} bytes, which is far larger than expected. \
                 Refusing it."
            )));
        }
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|e| fail(format!("The download did not finish: {e}")))?;

    if bytes.len() as u64 > MAX_DOWNLOAD_BYTES {
        return Err(fail("That download is far larger than expected. Refusing it."));
    }

    // 5. Verify before anything is replaced.
    let actual = sha256(&bytes);
    if actual != expected {
        return Err(fail(
            "The download does not match its published checksum, so it was not \
             installed. Try again; if it keeps happening, download by hand."
                .to_string(),
        ));
    }

    // 6. Stage beside the binary, then swap.
    let (staged, backup) = swap_paths(&current);

    std::fs::write(&staged, &bytes)
        .map_err(|e| fail(format!("Could not write the new version: {e}")))?;

    if let Err(e) = make_executable(&staged) {
        let _ = std::fs::remove_file(&staged);
        return Err(fail(format!("Could not make the new version runnable: {e}")));
    }

    let previous = swap_in(&current, &staged, &backup).map_err(|e| {
        let _ = std::fs::remove_file(&staged);
        fail(format!("Could not replace the program: {e}"))
    })?;

    Ok(Applied {
        version: release.tag_name,
        previous: previous.display().to_string(),
        restart_required: true,
    })
}

/// Whether `candidate` is a later version than `current`.
///
/// Mirrors `isNewer` in `static/update.js`; both accept the `v` prefix that
/// tags carry and the bare form that `CARGO_PKG_VERSION` gives.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    let (Some(next), Some(now)) = (parse_version(candidate), parse_version(current)) else {
        return false;
    };
    next > now
}

/// Split a version into comparable numbers.
pub fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let trimmed = text.trim().trim_start_matches('v');
    let mut parts = trimmed.split(['.', '-', '+']);

    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;

    Some((major, minor, patch))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_github_downloads_are_trusted() {
        assert!(is_trusted_download(
            "https://github.com/brentvblake/watchwithfriends/releases/download/v1/x"
        ));
        assert!(is_trusted_download(
            "https://objects.githubusercontent.com/github-production-release-asset/x"
        ));
    }

    #[test]
    fn anything_else_is_refused() {
        for bad in [
            "http://github.com/x",
            "https://evil.example.com/x",
            // The reason the host is compared outright rather than by suffix.
            "https://github.com.evil.test/x",
            "https://notgithub.com/x",
            "ftp://github.com/x",
            "javascript:alert(1)",
            "not a url",
            "",
        ] {
            assert!(!is_trusted_download(bad), "{bad} should have been refused");
        }
    }

    #[test]
    fn a_checksum_line_yields_its_hash() {
        let line = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  watch-party-linux\n";
        assert_eq!(
            parse_checksum(line).as_deref(),
            Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        );
    }

    #[test]
    fn an_uppercase_checksum_is_normalised() {
        let line = "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855  x";
        assert_eq!(
            parse_checksum(line).as_deref(),
            Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        );
    }

    #[test]
    fn a_malformed_checksum_is_refused() {
        for bad in [
            "",
            "   ",
            "not-a-hash  file",
            // One character short.
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b85  file",
            "zzb0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  file",
        ] {
            assert_eq!(parse_checksum(bad), None, "{bad:?} should have been refused");
        }
    }

    #[test]
    fn hashing_matches_the_published_format() {
        // The well-known SHA-256 of the empty input, which is what
        // `sha256sum /dev/null` prints.
        assert_eq!(
            sha256(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256(b"watch party"),
            &sha256(b"watch party")[..],
            "hashing must be deterministic"
        );
        assert_ne!(sha256(b"a"), sha256(b"b"));
    }

    #[test]
    fn a_dev_build_is_recognised() {
        assert!(looks_like_a_dev_build(Path::new(
            "/home/x/project/target/release/sync-server"
        )));
        assert!(looks_like_a_dev_build(Path::new(
            "/home/x/project/target/debug/sync-server"
        )));
    }

    #[test]
    fn an_installed_binary_is_not_a_dev_build() {
        assert!(!looks_like_a_dev_build(Path::new(
            "/home/x/Downloads/watch-party-linux"
        )));
        assert!(!looks_like_a_dev_build(Path::new(
            "C:\\Users\\x\\Downloads\\watch-party-windows.exe"
        )));
    }

    #[test]
    fn a_dev_build_refuses_to_update_itself() {
        let readiness = readiness(Path::new("/tmp/project/target/release/sync-server"));

        match readiness {
            Readiness::Refused { reason } => assert!(reason.contains("development build")),
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn staging_happens_beside_the_binary() {
        // Not in a temp directory: the final move has to be a rename within
        // one filesystem to be atomic.
        let (staged, backup) = swap_paths(Path::new("/home/x/Downloads/watch-party-linux"));

        assert_eq!(staged, Path::new("/home/x/Downloads/watch-party-linux.new"));
        assert_eq!(backup, Path::new("/home/x/Downloads/watch-party-linux.old"));
        assert_eq!(staged.parent(), Path::new("/home/x/Downloads/x").parent());
    }

    #[test]
    fn staging_keeps_a_windows_extension_intact() {
        let (staged, backup) = swap_paths(Path::new("C:\\Users\\x\\watch-party-windows.exe"));

        assert!(staged.to_string_lossy().ends_with("watch-party-windows.exe.new"));
        assert!(backup.to_string_lossy().ends_with("watch-party-windows.exe.old"));
    }

    #[test]
    fn a_swap_replaces_the_binary_and_keeps_the_old_one() {
        let dir = tempdir();
        let current = dir.join("watch-party");
        std::fs::write(&current, b"old version").unwrap();
        let (staged, backup) = swap_paths(&current);
        std::fs::write(&staged, b"new version").unwrap();

        let kept = swap_in(&current, &staged, &backup).unwrap();

        assert_eq!(std::fs::read(&current).unwrap(), b"new version");
        assert_eq!(std::fs::read(&kept).unwrap(), b"old version");
        assert!(!staged.exists(), "the staged file should have been moved");
    }

    #[test]
    fn a_swap_over_an_earlier_backup_succeeds() {
        // Windows will not rename onto an existing file, so a leftover backup
        // from a previous update has to be cleared first.
        let dir = tempdir();
        let current = dir.join("watch-party");
        std::fs::write(&current, b"v2").unwrap();
        let (staged, backup) = swap_paths(&current);
        std::fs::write(&staged, b"v3").unwrap();
        std::fs::write(&backup, b"v1").unwrap();

        swap_in(&current, &staged, &backup).unwrap();

        assert_eq!(std::fs::read(&current).unwrap(), b"v3");
        assert_eq!(std::fs::read(&backup).unwrap(), b"v2");
    }

    #[test]
    fn a_failed_swap_puts_the_old_binary_back() {
        // The dangerous window: the current binary has been renamed aside and
        // the new one cannot be moved in. Leaving nothing at the path would
        // destroy the app.
        let dir = tempdir();
        let current = dir.join("watch-party");
        std::fs::write(&current, b"old version").unwrap();
        let (staged, backup) = swap_paths(&current);
        // Never created, so the second rename fails.

        let result = swap_in(&current, &staged, &backup);

        assert!(result.is_err());
        assert!(current.exists(), "the program must still be there");
        assert_eq!(std::fs::read(&current).unwrap(), b"old version");
    }

    #[test]
    fn the_previous_version_is_cleaned_up() {
        let dir = tempdir();
        let current = dir.join("watch-party");
        std::fs::write(&current, b"current").unwrap();
        let (_, backup) = swap_paths(&current);
        std::fs::write(&backup, b"previous").unwrap();

        clean_up_backup(&current);

        assert!(!backup.exists());
        assert!(current.exists(), "cleaning up must not touch the live binary");
    }

    #[test]
    fn cleaning_up_with_nothing_to_clean_is_harmless() {
        let dir = tempdir();
        let current = dir.join("watch-party");
        std::fs::write(&current, b"current").unwrap();

        clean_up_backup(&current);

        assert!(current.exists());
    }

    #[test]
    fn this_platform_has_a_published_build() {
        // Guards the cross-platform promise: if a third platform is ever
        // built, this is where it has to be declared.
        if cfg!(any(target_os = "windows", target_os = "linux")) {
            assert!(asset_name().is_some());
        }
    }

    #[test]
    fn versions_parse_with_or_without_the_v() {
        assert_eq!(parse_version("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("  v0.1.1  "), Some((0, 1, 1)));
        assert_eq!(parse_version("v1.2.3-beta.1"), Some((1, 2, 3)));
    }

    #[test]
    fn nonsense_is_not_a_version() {
        for bad in ["", "latest", "v1.2", "x.y.z"] {
            assert_eq!(parse_version(bad), None, "{bad:?} should not parse");
        }
    }

    #[test]
    fn version_comparison_matches_the_client() {
        // Same cases as `isNewer` in static/update.js, so the two halves of
        // the update feature cannot disagree about what "newer" means.
        assert!(is_newer("v0.1.2", "0.1.1"));
        assert!(is_newer("v0.2.0", "0.1.9"));
        assert!(is_newer("v1.0.0", "0.99.99"));

        assert!(!is_newer("v0.1.1", "0.1.1"));
        assert!(!is_newer("v0.1.0", "0.1.1"));
        assert!(!is_newer("v0.9.9", "1.0.0"));
    }

    #[test]
    fn version_parts_compare_numerically() {
        // The classic bug: "10" sorts before "9" as text.
        assert!(is_newer("v0.10.0", "0.9.0"));
        assert!(!is_newer("v0.9.0", "0.10.0"));
        assert!(!is_newer("v2.0.0", "10.0.0"));
    }

    #[test]
    fn an_unreadable_version_never_updates() {
        assert!(!is_newer("latest", "0.1.1"));
        assert!(!is_newer("v0.1.2", "unknown"));
    }

    /// A scratch directory that cleans itself up.
    fn tempdir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "watch-party-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}

#[cfg(test)]
mod swap_safety_tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "watch-party-swap-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_backup_that_cannot_be_removed_is_explained() {
        // On Windows this is the previous version still running, because the
        // app was updated and never restarted. Renaming onto it fails with a
        // bare "Access is denied", which tells nobody anything.
        let dir = scratch();
        let current = dir.join("app");
        std::fs::write(&current, b"v2").unwrap();
        let (staged, backup) = swap_paths(&current);
        std::fs::write(&staged, b"v3").unwrap();

        // A directory where a file is expected cannot be removed with
        // `remove_file`, which stands in for a locked file here.
        std::fs::create_dir(&backup).unwrap();

        let err = swap_in(&current, &staged, &backup).unwrap_err();

        assert!(
            err.to_string().contains("waiting for a restart"),
            "the message should say what to do, got: {err}"
        );
        assert!(current.exists(), "the running program must be left alone");
        assert_eq!(std::fs::read(&current).unwrap(), b"v2");
    }

    #[test]
    fn a_successful_swap_marks_a_restart_as_needed() {
        UPDATE_PENDING_RESTART.store(false, std::sync::atomic::Ordering::SeqCst);

        let dir = scratch();
        let current = dir.join("app");
        std::fs::write(&current, b"old").unwrap();
        let (staged, backup) = swap_paths(&current);
        std::fs::write(&staged, b"new").unwrap();

        swap_in(&current, &staged, &backup).unwrap();

        assert!(
            update_pending_restart(),
            "a second update before restarting would replace a binary that is not running"
        );

        // Leave it as it was, since this flag is process-wide.
        UPDATE_PENDING_RESTART.store(false, std::sync::atomic::Ordering::SeqCst);
    }

    #[test]
    fn an_update_awaiting_restart_refuses_another() {
        UPDATE_PENDING_RESTART.store(true, std::sync::atomic::Ordering::SeqCst);

        let readiness = readiness(Path::new("/home/x/Downloads/watch-party-linux"));

        UPDATE_PENDING_RESTART.store(false, std::sync::atomic::Ordering::SeqCst);

        match readiness {
            Readiness::Refused { reason } => assert!(
                reason.contains("Restart"),
                "it should say to restart, got: {reason}"
            ),
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_rename_that_works_first_time_is_not_delayed() {
        let dir = scratch();
        let from = dir.join("a");
        let to = dir.join("b");
        std::fs::write(&from, b"x").unwrap();

        let started = std::time::Instant::now();
        rename_with_retry(&from, &to).unwrap();

        assert!(started.elapsed() < MOVE_PAUSE, "a success should not pause");
        assert!(to.exists());
    }

    #[test]
    fn a_rename_that_never_works_gives_up_rather_than_hanging() {
        let dir = scratch();
        let missing = dir.join("not-there");
        let to = dir.join("b");

        let started = std::time::Instant::now();
        assert!(rename_with_retry(&missing, &to).is_err());

        // It retries, but within a bound a person will wait through.
        assert!(started.elapsed() < MOVE_PAUSE * (MOVE_ATTEMPTS + 2));
    }
}
