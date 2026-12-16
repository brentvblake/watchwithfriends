use clap::Parser;
use tracing::info;

use sync_server::app;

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

    /// Do not open a browser on startup.
    ///
    /// Opening one is the default, because most people start this by
    /// double-clicking it and should not have to find the address themselves.
    #[arg(long)]
    no_open: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "sync_server=info".into()),
        )
        .init();

    let args = Args::parse();

    // An update leaves the previous binary beside this one, because Windows
    // keeps it mapped while the old process is running. By now that process
    // has gone, so it can be removed.
    if let Ok(path) = std::env::current_exe() {
        sync_server::update::clean_up_backup(&path);
    }

    let app = app();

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
        open_browser(addr.port());
    }

    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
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

/// Best-effort LAN address of this machine, for the link friends will open.
///
/// Connecting a UDP socket sends no packets; it just asks the OS which local
/// address it would route from, which is the address friends can reach.
fn lan_ip() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    socket.local_addr().ok().map(|addr| addr.ip())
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
        println!("  Watch Party is running. Your browser should open by itself.");
    } else {
        println!("  Watch Party is running. Open the address below to use it.");
    }
    println!();
    println!("  Leave this window open while you watch. Closing it stops the app.");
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

