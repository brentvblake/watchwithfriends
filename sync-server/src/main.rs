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

    let app = app();

    let listener = match args.port {
        // An explicit --port is an instruction, not a hint: fail loudly rather
        // than quietly listening somewhere the user did not ask for.
        Some(port) => bind_exact(&args.host, port).await?,
        None => bind_first_free(&args.host, DEFAULT_PORT, PORT_SCAN_RANGE).await?,
    };

    let addr = listener.local_addr()?;
    info!("watch-party server listening on http://{addr}");
    print_share_banner(addr.port());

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
fn print_share_banner(port: u16) {
    let host = match lan_ip() {
        Some(ip) => ip.to_string(),
        None => "<your-ip>".to_string(),
    };

    println!();
    println!("  Watch Party is running.");
    println!();
    println!("  Send your friends this link:");
    println!();
    println!("      http://{host}:{port}/room/friday-night");
    println!();
    println!("  Any room name works - everyone who opens the same link watches together.");
    println!("  On this computer:  http://localhost:{port}");
    println!();
    println!("  Press Ctrl+C to stop.");
    println!();
}

