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
        /// Result of the last update check, written by partslab-update.
        #[arg(long, env = "PARTSLAB_UPDATE_STATUS", default_value = "/var/lib/partslab-update/status.json")]
        update_status: PathBuf,
    },
    /// Print a one-time pairing QR code for a new device (valid 10 minutes).
    Pair {
        /// Public HTTPS URL of this server, e.g. https://partslab.tailnet-name.ts.net
        #[arg(long, env = "PARTSLAB_PUBLIC_URL")]
        url: String,
        /// User the new device belongs to (name or id). Default: the first owner, created on first use.
        #[arg(long)]
        user: Option<String>,
    },
    /// Manage users (household members) and their roles.
    User {
        #[command(subcommand)]
        cmd: UserCmd,
    },
    /// List or revoke paired devices and API tokens.
    Device {
        #[command(subcommand)]
        cmd: DeviceCmd,
    },
    /// API tokens for scripts and integrations (REST API, see /api/docs).
    Token {
        #[command(subcommand)]
        cmd: TokenCmd,
    },
    /// Run a backup now.
    Backup {
        #[arg(long, env = "PARTSLAB_BACKUP_DIR")]
        out: PathBuf,
    },
}

#[derive(Subcommand)]
enum UserCmd {
    /// List users.
    List,
    /// Add a user. Roles: owner (everything, incl. users), editor (change data), viewer (read only).
    Add {
        name: String,
        #[arg(long, default_value = "editor")]
        role: String,
    },
    /// Change a user's role, name, or disable/enable them (disabling cuts off all their devices).
    Set {
        /// Name or id.
        user: String,
        #[arg(long)]
        role: Option<String>,
        #[arg(long)]
        rename: Option<String>,
        #[arg(long, conflicts_with = "enable")]
        disable: bool,
        #[arg(long)]
        enable: bool,
    },
}

#[derive(Subcommand)]
enum DeviceCmd {
    /// List devices and tokens.
    List,
    /// Revoke a device or token by id (it gets 401 on its next request).
    Revoke { id: String },
}

#[derive(Subcommand)]
enum TokenCmd {
    /// Create an API token (printed once).
    Create {
        /// Label, e.g. "Home Assistant".
        #[arg(long, default_value = "API token")]
        name: String,
        /// User the token acts as (name or id). Default: the first owner.
        #[arg(long)]
        user: Option<String>,
    },
}

fn resolve_user(conn: &Connection, user: Option<&str>) -> Result<auth::User> {
    match user {
        None => {
            let id = auth::ensure_owner(conn, "owner")?;
            Ok(auth::get_user(conn, &id)?.expect("owner exists"))
        }
        Some(u) => {
            // First run: the first named user becomes the owner.
            if auth::list_users(conn)?.is_empty() {
                auth::ensure_owner(conn, u)?;
            }
            auth::find_user(conn, u)?.ok_or_else(|| {
                let names: Vec<String> =
                    auth::list_users(conn).unwrap_or_default().into_iter().map(|u| u.name).collect();
                anyhow::anyhow!("no user named {u:?} (users: {})", names.join(", "))
            })
        }
    }
}

fn admin(r: std::result::Result<auth::User, auth::AdminError>) -> Result<auth::User> {
    r.map_err(|e| anyhow::anyhow!(e.message()))
}

fn ago(ms: Option<i64>) -> String {
    match ms {
        None => "never".into(),
        Some(t) => {
            let s = (auth::now_ms() - t) / 1000;
            match s {
                ..60 => "just now".into(),
                60..3600 => format!("{}m ago", s / 60),
                3600..86400 => format!("{}h ago", s / 3600),
                _ => format!("{}d ago", s / 86400),
            }
        }
    }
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
            let u = resolve_user(&conn, user.as_deref())?;
            anyhow::ensure!(!u.disabled, "user {} is disabled", u.name);
            let code = auth::create_pairing_code(&conn, &u.id)?;
            println!("Pairing a device for {} ({})", u.name, u.role);
            let link = format!("{}/#/pair?code={}", url.trim_end_matches('/'), code);
            let qr = qrcode::QrCode::new(link.as_bytes()).map_err(|e| anyhow::anyhow!("qr: {e:?}"))?;
            let art = qr.render::<qrcode::render::unicode::Dense1x2>().quiet_zone(true).build();
            println!(
                "{art}\nScan with the phone camera, or open:\n  {link}\nCode: {code} (valid 10 minutes, single use)"
            );
        }
        Cmd::User { cmd } => {
            let conn = open_db(&cli.data_dir)?;
            match cmd {
                UserCmd::List => {
                    for u in auth::list_users(&conn)? {
                        println!(
                            "{:<36}  {:<20}  {:<7}{}",
                            u.id,
                            u.name,
                            u.role,
                            if u.disabled { "  (disabled)" } else { "" }
                        );
                    }
                }
                UserCmd::Add { name, role } => {
                    let u = admin(auth::create_user(&conn, &name, &role)?)?;
                    println!(
                        "added {} ({}) {}\npair a device: partslab-pair --user {:?}",
                        u.name, u.role, u.id, u.name
                    );
                }
                UserCmd::Set { user, role, rename, disable, enable } => {
                    let u = resolve_user(&conn, Some(&user))?;
                    let disabled = if disable {
                        Some(true)
                    } else if enable {
                        Some(false)
                    } else {
                        None
                    };
                    let u = admin(auth::update_user(&conn, &u.id, rename.as_deref(), role.as_deref(), disabled)?)?;
                    println!("{} is now {}{}", u.name, u.role, if u.disabled { ", disabled" } else { "" });
                }
            }
        }
        Cmd::Device { cmd } => {
            let conn = open_db(&cli.data_dir)?;
            match cmd {
                DeviceCmd::List => {
                    for d in auth::list_devices(&conn)? {
                        println!(
                            "{:<36}  {:<24}  {:<16}  seen {}{}",
                            d.id,
                            d.name,
                            d.user_name,
                            ago(d.last_seen_at),
                            if d.revoked { "  (revoked)" } else { "" }
                        );
                    }
                }
                DeviceCmd::Revoke { id } => {
                    anyhow::ensure!(auth::revoke_device(&conn, &id)?, "no device {id}");
                    println!("revoked {id}");
                }
            }
        }
        Cmd::Token { cmd: TokenCmd::Create { name, user } } => {
            let conn = open_db(&cli.data_dir)?;
            let u = resolve_user(&conn, user.as_deref())?;
            anyhow::ensure!(!u.disabled, "user {} is disabled", u.name);
            let t = auth::create_api_token(&conn, &u.id, &name)?;
            println!(
                "Token for {} ({}), shown once:\n\n  {}\n\nUse it as `Authorization: Bearer <token>`. API docs: https://<your-server>/api/docs\nRevoke: partslabd device revoke {}",
                u.name, u.role, t.token, t.device_id
            );
        }
        Cmd::Backup { out } => {
            let conn = open_db(&cli.data_dir)?;
            let stats = backup::run(&conn, &cli.data_dir, &out)?;
            println!("backup ok -> {} ({} new blobs)", out.display(), stats.blobs_copied);
        }
        Cmd::Serve { listen, web_dir, backup_dir, backup_interval_hours, update_status } => {
            let conn = open_db(&cli.data_dir)?;
            let core = ServerCore::open(conn, system_wall_clock())?;
            let state = Arc::new(AppState { core: Mutex::new(core), data_dir: cli.data_dir.clone(), update_status });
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
