//! Mosaic server: accounts, spaces, text chat and (next phases) voice and video,
//! in a single self-hosted binary.

mod auth;
mod config;
mod db;
mod error;
mod gateway;
mod hub;
mod ids;
mod models;
mod perms;
mod routes;
mod security;
mod state;
mod uploads;
mod voice;

use clap::Parser;
use config::Config;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(name = "mosaic-server", version, about = "Self-hosted chat, voice and video")]
struct Cli {
    /// Path to the config file.
    #[arg(short, long, default_value = "mosaic.toml")]
    config: PathBuf,
    /// Write a default config file (if missing) and start.
    #[arg(long)]
    init: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| "mosaic_server=info".into()),
        )
        .init();

    let cli = Cli::parse();
    if cli.init && !cli.config.exists() {
        Config::write_default(&cli.config)?;
        println!("Wrote default config to {}", cli.config.display());
    }
    let cfg = Config::load(&cli.config)?;

    for sub in ["avatars", "icons", "emoji", "attachments"] {
        std::fs::create_dir_all(cfg.data_dir.join(sub))?;
    }
    if !cfg.client_dir.join("index.html").exists() {
        tracing::warn!(
            "web client not found at {} — the API will work but / will 404. Build it with `npm run build` in client/.",
            cfg.client_dir.display()
        );
    }

    let conn = db::open(&cfg.data_dir.join("mosaic.db"))?;
    let needs_setup: bool =
        conn.query_row("SELECT COUNT(*) = 0 FROM users", [], |r| r.get(0))?;
    let bind = cfg.bind.clone();
    let (media, media_events) = voice::start(cfg.media_bind_ip, cfg.media_port, cfg.public_ip.clone())?;
    let st = state::AppState::new(conn, cfg, media);
    tokio::spawn(voice::run_events(st.clone(), media_events));

    // Hourly housekeeping: drop attachments that were uploaded but never sent.
    {
        let st = st.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(3600));
            loop {
                tick.tick().await;
                routes::messages::cleanup_orphans(&st);
            }
        });
    }

    let app = routes::router(st);
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    tracing::info!("Mosaic listening on http://{bind}");
    if needs_setup {
        tracing::info!("No accounts yet: the first account you register becomes the instance owner.");
    }
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
        tracing::info!("shutting down");
    })
    .await?;
    Ok(())
}
