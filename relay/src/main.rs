//! Run the signalling relay.
//!
//! Used two ways: deployed somewhere small and free so friends can find each
//! other, and run locally by the tests.

use clap::Parser;
use tracing::info;

#[derive(Parser, Debug)]
#[command(name = "relay", version, about = "Watch Party signalling relay")]
struct Args {
    /// Address to bind to.
    #[arg(long, default_value = "0.0.0.0")]
    host: String,

    /// Port to bind to. 0 asks the OS for a free one.
    #[arg(short, long, default_value_t = 9000)]
    port: u16,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "relay=info".into()),
        )
        .init();

    let args = Args::parse();
    let listener = tokio::net::TcpListener::bind((args.host.as_str(), args.port)).await?;
    let addr = listener.local_addr()?;

    info!("signalling relay listening on http://{addr}");
    println!("relay listening on http://{addr}");

    axum::serve(listener, relay::app())
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;

    Ok(())
}
