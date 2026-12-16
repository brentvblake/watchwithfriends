//! A thin native window around the watch-party web app.
//!
//! This is optional convenience: the server's web client works in any browser,
//! so friends who'd rather not install anything can just open the URL. This
//! binary gives people who *do* want a desktop app a real window with no
//! browser chrome, using the platform's native webview (WebView2 on Windows,
//! WebKitGTK on Linux).

use anyhow::{Context, Result};
use clap::Parser;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

#[derive(Parser, Debug)]
#[command(name = "sync-client", version, about = "Native window for Watch Party")]
struct Args {
    /// Base URL of the server, e.g. http://192.168.1.42:8080
    server: String,

    /// Open a specific room directly.
    #[arg(short, long)]
    room: Option<String>,

    /// Window title.
    #[arg(long, default_value = "Watch Party")]
    title: String,

    #[arg(long, default_value_t = 1280)]
    width: u32,

    #[arg(long, default_value_t = 800)]
    height: u32,

    /// Open the web inspector.
    #[arg(long)]
    devtools: bool,
}

fn build_url(args: &Args) -> String {
    let mut base = args.server.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        base = "http://localhost:8080".to_string();
    }
    if !base.contains("://") {
        base = format!("http://{base}");
    }

    match args.room.as_deref() {
        Some(room) => format!("{base}/room/{}", room.trim()),
        None => base,
    }
}

fn main() -> Result<()> {
    let args = Args::parse();
    let url = build_url(&args);

    let event_loop = EventLoop::new();

    let window = WindowBuilder::new()
        .with_title(args.title.clone())
        .with_inner_size(LogicalSize::new(
            f64::from(args.width),
            f64::from(args.height),
        ))
        .build(&event_loop)
        .context("could not create the window")?;

    // On Linux the webview has to be built into the window's GTK container
    // rather than from the generic window handle: the generic path only
    // understands X11, so under Wayland it fails outright with "the window
    // handle kind is not supported". Fedora, KDE and GNOME all default to
    // Wayland now, so that is the common case rather than the exception.
    #[cfg(target_os = "linux")]
    let builder = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;

        WebViewBuilder::new_gtk(window.gtk_window())
    };

    // Everywhere else the generic constructor is right: WebView2 on Windows,
    // WKWebView on macOS.
    #[cfg(not(target_os = "linux"))]
    let builder = WebViewBuilder::new(&window);

    // Deliberately built without a URL on Linux: WebRTC has to be switched on
    // before the page loads, or the page that is already running never sees
    // it. The navigation happens below, once the settings are in place.
    #[cfg(target_os = "linux")]
    let builder = builder.with_devtools(args.devtools);

    #[cfg(not(target_os = "linux"))]
    let builder = builder.with_url(&url).with_devtools(args.devtools);

    // Keep the webview alive for the lifetime of the event loop.
    let webview = builder.build().context("could not create the webview")?;

    // WebKitGTK ships with WebRTC turned off, so `RTCPeerConnection` does not
    // exist until it is switched on - which would leave screen sharing with
    // nowhere to send the picture. WebView2 on Windows needs none of this.
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{SettingsExt, WebViewExt};
        use wry::WebViewExtUnix;

        let inner = webview.webview();

        match WebViewExt::settings(&inner) {
            Some(settings) => {
                settings.set_enable_webrtc(true);
                settings.set_enable_media_stream(true);
            }
            None => {
                eprintln!(
                    "warning: could not reach the webview settings, so screen \
                     sharing will not work in this window"
                );
            }
        }

        // Only now is it safe to load the page.
        webview.load_url(&url);
    }

    let _webview = webview;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        if let Event::WindowEvent {
            window_id,
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            if window_id == window.id() {
                *control_flow = ControlFlow::Exit;
            }
        }
    });
}
