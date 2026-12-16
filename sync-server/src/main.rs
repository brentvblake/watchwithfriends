// No console window on Windows for a release build.
//
// Most people open this by double-clicking it, and a black terminal sitting
// behind the app is noise they did not ask for. Debug builds keep theirs, so
// development is unaffected.
//
// The catch is that a GUI-subsystem program has nowhere to print, so anything
// that would have gone to the terminal - including the reason it failed to
// start - is also written to a log file. See `log_path`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use anyhow::Context as _;
use clap::Parser;
use tracing::info;

use sync_server::{app, lan_ip};

/// Where the automatic port search starts, and how many ports it will try
/// before giving up.
const DEFAULT_PORT: u16 = 8080;
const PORT_SCAN_RANGE: u16 = 20;

#[derive(Parser, Debug)]
#[command(
    name = "sync-server",
    version,
    about = "Synchronised YouTube watch-party server"
)]
struct Args {
    /// Address to bind to.
    #[arg(long, default_value = "0.0.0.0")]
    host: String,

    /// Port to bind to. If omitted, the first free port at or above 8080 is
    /// used, so a port already taken by something else is not a hard failure.
    #[arg(short, long)]
    port: Option<u16>,

    /// Do not open a window on startup.
    ///
    /// Opening one is the default, because most people start this by
    /// double-clicking it and should not have to find the address themselves.
    #[arg(long)]
    no_open: bool,

    /// Open an ordinary browser tab instead of an app window.
    #[arg(long)]
    tab: bool,

    /// Write the program icon to a file and exit.
    ///
    /// Linux desktop entries point at an icon on disk, and the icon lives
    /// inside this binary, so the installer asks for it rather than
    /// downloading a second copy that could drift out of step.
    #[arg(long, value_name = "PATH")]
    export_icon: Option<std::path::PathBuf>,
}

/// Where a fatal error is recorded when there is no console to print it to.
///
/// Beside the settings, because that is already the place this app keeps
/// things, and because somewhere under the user's own profile needs no
/// special permission.
fn log_path() -> Option<std::path::PathBuf> {
    sync_server::settings::settings_path().map(|p| p.with_file_name("last-error.log"))
}

/// Record why the app could not start, for the case where nobody saw it.
fn record_failure(err: &anyhow::Error) {
    let Some(path) = log_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let _ = std::fs::write(
        &path,
        format!(
            "Watch Party {} could not start:\n\n{err:#}\n",
            env!("CARGO_PKG_VERSION")
        ),
    );
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        // Printed here rather than returned, because returning it would make
        // anyhow print it a second time.
        eprintln!("Error: {err:#}");

        // On Windows this is the only trace a release build leaves, since
        // there is no console attached to print to.
        record_failure(&err);

        std::process::exit(1);
    }
}

async fn run() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "sync_server=info".into()),
        )
        .init();

    let args = Args::parse();

    if let Some(path) = args.export_icon.as_deref() {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("could not create {}", parent.display()))?;
        }
        std::fs::write(path, sync_server::ICON_APP_PNG)
            .with_context(|| format!("could not write {}", path.display()))?;

        println!("{}", path.display());
        return Ok(());
    }

    // An update leaves the previous binary beside this one, because Windows
    // keeps it mapped while the old process is running. By now that process
    // has gone, so it can be removed.
    if let Ok(path) = std::env::current_exe() {
        sync_server::update::clean_up_backup(&path);
    }

    // Built from a state we keep a handle on, so the shutdown watcher can see
    // whether anybody still has the app open.
    let state = sync_server::AppState::default();
    let liveness = state.liveness.clone();
    let app = sync_server::app_with_state(state);

    let listener = match args.port {
        // An explicit --port is an instruction, not a hint: fail loudly rather
        // than quietly listening somewhere the user did not ask for.
        Some(port) => bind_exact(&args.host, port).await?,
        None => bind_first_free(&args.host, DEFAULT_PORT, PORT_SCAN_RANGE).await?,
    };

    let addr = listener.local_addr()?;
    info!("watch-party server listening on http://{addr}");
    print_share_banner(addr.port(), !args.no_open);

    if !args.no_open {
        open_window(addr.port(), args.tab);
    }

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            // Whichever comes first: an interrupt, or nobody using it.
            tokio::select! {
                _ = tokio::signal::ctrl_c() => info!("interrupted"),
                reason = wait_until_unused(liveness) => info!("stopping: {reason}"),
            }
        })
        .await?;

    info!("shutting down");
    Ok(())
}

/// Bind one specific port. Used when the operator passed `--port`.
async fn bind_exact(host: &str, port: u16) -> anyhow::Result<tokio::net::TcpListener> {
    tokio::net::TcpListener::bind((host, port))
        .await
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::AddrInUse => anyhow::anyhow!(
                "port {port} is already in use by another program. \
                 Re-run without --port to pick a free port automatically."
            ),
            _ => anyhow::Error::new(err).context(format!("could not bind {host}:{port}")),
        })
}

/// Bind the first free port in `start..start + range`.
///
/// There is deliberately no "is this port free?" pre-check: between asking and
/// binding, another process can take the port. Attempting the bind and handling
/// `AddrInUse` is the only answer that cannot go stale.
async fn bind_first_free(
    host: &str,
    start: u16,
    range: u16,
) -> anyhow::Result<tokio::net::TcpListener> {
    let last = start.saturating_add(range.saturating_sub(1));

    for port in start..=last {
        match tokio::net::TcpListener::bind((host, port)).await {
            Ok(listener) => return Ok(listener),
            Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
                info!("port {port} is in use, trying the next one");
            }
            Err(err) => {
                return Err(
                    anyhow::Error::new(err).context(format!("could not bind {host}:{port}"))
                );
            }
        }
    }

    anyhow::bail!("every port from {start} to {last} is already in use")
}

/// Wait until nobody has the app open any more.
///
/// Without this the program runs for ever on Windows, where a release build
/// has no console to close - so every launch left another copy behind.
async fn wait_until_unused(liveness: sync_server::liveness::Liveness) -> &'static str {
    loop {
        tokio::time::sleep(sync_server::liveness::CHECK_EVERY).await;
        if let Some(reason) = liveness.verdict() {
            return reason;
        }
    }
}

/// Browsers that understand `--app=`, most likely first.
///
/// All of these are Chromium underneath, which matters: it is the engine with
/// working WebRTC and screen capture on both Windows and Linux. Firefox has no
/// equivalent flag, so it is only reached through the ordinary-tab fallback.
fn chromium_candidates() -> &'static [&'static str] {
    if cfg!(target_os = "windows") {
        // Edge is on every Windows 10 and 11 machine, so it is tried first.
        &["msedge", "chrome", "brave", "vivaldi"]
    } else if cfg!(target_os = "macos") {
        &["google-chrome", "chromium"]
    } else {
        &[
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "brave-browser",
            "microsoft-edge",
            "vivaldi-stable",
        ]
    }
}

/// Open a window that looks like an application rather than a browser.
///
/// `--app=` gives a Chromium window with no tab strip, no address bar and its
/// own entry in the taskbar. It is the closest thing to a native window that
/// does not mean shipping a browser engine of our own:
///
///   - The system webview (WebKitGTK via wry) was measured and ruled out: on
///     Fedora it is built with WebRTC off - `createOffer` and the GStreamer
///     glue are simply absent from the library - so peer-to-peer and screen
///     sharing cannot work there at all. WebView2 on Windows would be fine,
///     which would mean a feature that works on one platform only.
///   - Bundling Chromium, as Electron does, would work everywhere but turns a
///     3 MB download into 150 MB.
///
/// Falls back to an ordinary tab when no Chromium-based browser is found, so a
/// machine with only Firefox still works.
fn open_window(port: u16, force_tab: bool) {
    let url = format!("http://localhost:{port}");

    #[cfg(unix)]
    if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
        info!("no display detected, not opening a window");
        return;
    }

    if !force_tab {
        for browser in chromium_candidates() {
            let spawned = std::process::Command::new(browser)
                .arg(format!("--app={url}"))
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();

            if spawned.is_ok() {
                info!("opened an app window with {browser}");
                return;
            }
        }
        info!("no Chromium-based browser found, falling back to a browser tab");
    }

    open_browser(port);
}

/// Open the app in whatever browser the person already uses.
///
/// This is what makes double-clicking the program enough: the window appears by
/// itself and nobody has to copy an address out of a console.
///
/// `localhost` rather than the LAN address on purpose - it is a secure origin,
/// which a bare IP is not, and screen capture is only allowed on one of those.
///
/// Failure is deliberately quiet. The address is printed either way, and a
/// machine with no browser (a server, a bare container) is not a problem worth
/// stopping for.
fn open_browser(port: u16) {
    let url = format!("http://localhost:{port}");

    // A headless machine has nothing to open, and on Linux `xdg-open` would
    // block or fail confusingly.
    #[cfg(unix)]
    if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
        info!("no display detected, not opening a browser");
        return;
    }

    let spawned = if cfg!(target_os = "windows") {
        // Through `cmd` because `start` is a shell builtin, not a program.
        // The empty "" is the window title, which `start` would otherwise take
        // the URL to be.
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(&url).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(&url).spawn()
    };

    match spawned {
        Ok(_) => info!("opened {url}"),
        Err(err) => info!("could not open a browser ({err}); open {url} yourself"),
    }
}

/// Print the copy-and-paste link, since the port may not be the default one.
///
/// `opening` says whether a browser is on its way, so the banner does not
/// promise a window that will never appear.
fn print_share_banner(port: u16, opening: bool) {
    let host = match lan_ip() {
        Some(ip) => ip.to_string(),
        None => "<your-ip>".to_string(),
    };

    println!();
    if opening {
        println!("  Watch Party is running. Its window should open by itself.");
    } else {
        println!("  Watch Party is running. Open the address below to use it.");
    }
    println!();
    if cfg!(target_os = "windows") {
        println!("  Close the Watch Party window when you are done and it will stop.");
    } else {
        println!("  Leave this window open while you watch. Closing it stops the app.");
    }
    println!();
    println!("  If you are all on the same network, friends can use this link:");
    println!();
    println!("      http://{host}:{port}/room/friday-night");
    println!();
    println!();
    println!("  Otherwise open the app and use \"Host a room\" to connect directly.");
    println!();
    println!("  On this computer:  http://localhost:{port}");
    println!();
}

