use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use partslab_core::{db, server::ServerCore, system_wall_clock};
use partslab_server::{AppState, auth, backup, router};
use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Parser)]
#[command(name = "partslabd", version, about = "Partslab self-hosted sync server")]
struct Cli {
    /// Data directory (SQLite database + blobs).
    #[arg(long, env = "PARTSLAB_DATA_DIR", default_value = "/var/lib/partslab", global = true)]
    data_dir: PathBuf,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the HTTP server.
    Serve {
        /// Bind address. Keep it on loopback and let `tailscale serve` provide HTTPS.
        #[arg(long, env = "PARTSLAB_LISTEN", default_value = "127.0.0.1:8787")]
        listen: String,
        /// Built PWA to serve on the same origin.
        #[arg(long, env = "PARTSLAB_WEB_DIR", default_value = "/usr/share/partslab/web")]
        web_dir: PathBuf,
        /// Backup target folder for restic; empty disables the built-in scheduler.
        #[arg(long, env = "PARTSLAB_BACKUP_DIR", default_value = "")]
        backup_dir: String,
        #[arg(long, env = "PARTSLAB_BACKUP_INTERVAL_HOURS", default_value_t = 24)]
        backup_interval_hours: u64,
    },
    /// Print a one-time pairing QR code for a new device (valid 10 minutes).
    Pair {
        /// Public HTTPS URL of this server, e.g. https://partslab.tailnet-name.ts.net
        #[arg(long, env = "PARTSLAB_PUBLIC_URL")]
        url: String,
        #[arg(long, default_value = "owner")]
        user: String,
    },
    /// Run a backup now.
    Backup {
        #[arg(long, env = "PARTSLAB_BACKUP_DIR")]
        out: PathBuf,
    },
}

fn open_db(data_dir: &PathBuf) -> Result<Connection> {
    std::fs::create_dir_all(data_dir).with_context(|| format!("create {}", data_dir.display()))?;
    let conn = Connection::open(data_dir.join("partslab.db"))?;
    db::init_server(&conn)?;
    Ok(conn)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,tower_http=info".into()),
        )
        .init();
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Pair { url, user } => {
            let conn = open_db(&cli.data_dir)?;
            let uid = auth::ensure_owner(&conn, &user)?;
            let code = auth::create_pairing_code(&conn, &uid)?;
            let link = format!("{}/#/pair?code={}", url.trim_end_matches('/'), code);
            let qr = qrcode::QrCode::new(link.as_bytes()).map_err(|e| anyhow::anyhow!("qr: {e:?}"))?;
            let art = qr.render::<qrcode::render::unicode::Dense1x2>().quiet_zone(true).build();
            println!(
                "{art}\nScan with the phone camera, or open:\n  {link}\nCode: {code} (valid 10 minutes, single use)"
            );
        }
        Cmd::Backup { out } => {
            let conn = open_db(&cli.data_dir)?;
            let stats = backup::run(&conn, &cli.data_dir, &out)?;
            println!("backup ok -> {} ({} new blobs)", out.display(), stats.blobs_copied);
        }
        Cmd::Serve { listen, web_dir, backup_dir, backup_interval_hours } => {
            let conn = open_db(&cli.data_dir)?;
            let core = ServerCore::open(conn, system_wall_clock())?;
            let state = Arc::new(AppState { core: Mutex::new(core), data_dir: cli.data_dir.clone() });
            if !backup_dir.is_empty() {
                spawn_backups(state.clone(), PathBuf::from(backup_dir), backup_interval_hours);
            }
            let app = router(state, Some(web_dir));
            let listener = tokio::net::TcpListener::bind(&listen).await.with_context(|| format!("bind {listen}"))?;
            tracing::info!("partslabd listening on {listen}");
            axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = tokio::signal::ctrl_c().await;
                })
                .await?;
        }
    }
    Ok(())
}

/// Checks every 10 minutes; runs when the last successful backup is older than the interval.
/// The timestamp lives in the DB, so restarts never cause a missed or doubled backup.
fn spawn_backups(state: Arc<AppState>, out: PathBuf, hours: u64) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(600));
        loop {
            tick.tick().await;
            let (state, out) = (state.clone(), out.clone());
            let res = tokio::task::spawn_blocking(move || -> Result<Option<usize>> {
                let core = state.core.lock().map_err(|_| anyhow::anyhow!("poisoned"))?;
                let last: i64 = db::get_meta(&core.conn, "last_backup_ms")?.and_then(|v| v.parse().ok()).unwrap_or(0);
                if auth::now_ms() - last < (hours * 3_600_000) as i64 {
                    return Ok(None);
                }
                let stats = backup::run(&core.conn, &state.data_dir, &out)?;
                db::set_meta(&core.conn, "last_backup_ms", &auth::now_ms().to_string())?;
                Ok(Some(stats.blobs_copied))
            })
            .await;
            match res {
                Ok(Ok(Some(n))) => tracing::info!("backup ok ({n} new blobs)"),
                Ok(Ok(None)) => {}
                Ok(Err(e)) => tracing::error!("backup failed: {e:#}"),
                Err(e) => tracing::error!("backup task panicked: {e}"),
            }
        }
    });
}
