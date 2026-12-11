//! Users, device tokens and QR pairing codes. Tokens never touch disk in clear text.

use crate::{ApiError, PairResponse};
use axum::http::{HeaderMap, StatusCode};
use partslab_core::{CoreError, new_id};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};

pub const PAIRING_TTL_MS: i64 = 10 * 60 * 1000;
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("OS RNG unavailable");
    b
}

pub struct Device {
    pub device_id: String,
    pub user_id: String,
    pub role: String,
}

impl Device {
    pub fn can_write(&self) -> bool {
        self.role != "viewer"
    }
}

pub fn bearer(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .ok_or(ApiError(StatusCode::UNAUTHORIZED, "missing bearer token".into()))
}

pub fn authenticate(conn: &Connection, token: &str) -> Result<Device, ApiError> {
    conn.query_row(
        "SELECT d.id, d.user_id, u.role FROM devices d JOIN users u ON u.id = d.user_id
         WHERE d.token_sha256 = ?1 AND d.revoked = 0 AND u.disabled = 0",
        [sha256_hex(token.as_bytes())],
        |r| Ok(Device { device_id: r.get(0)?, user_id: r.get(1)?, role: r.get(2)? }),
    )
    .optional()
    .map_err(CoreError::from)?
    .ok_or(ApiError(StatusCode::UNAUTHORIZED, "unknown or revoked device".into()))
}

/// Returns the owner user, creating it on first run.
pub fn ensure_owner(conn: &Connection, name: &str) -> Result<String, CoreError> {
    if let Some(id) = conn
        .query_row("SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1", [], |r| r.get(0))
        .optional()?
    {
        return Ok(id);
    }
    let id = new_id();
    conn.execute(
        "INSERT INTO users(id, name, role, created_at) VALUES (?1, ?2, 'owner', ?3)",
        params![id, name, now_ms()],
    )?;
    Ok(id)
}

/// One-time code, e.g. `K7PQ-M2XD-9H`, valid for 10 minutes.
pub fn create_pairing_code(conn: &Connection, user_id: &str) -> Result<String, CoreError> {
    let raw: String = random_bytes::<10>().iter().map(|b| CODE_ALPHABET[(*b as usize) % 32] as char).collect();
    let code = format!("{}-{}-{}", &raw[0..4], &raw[4..8], &raw[8..10]);
    conn.execute(
        "INSERT INTO pairing_codes(code_sha256, user_id, expires_at) VALUES (?1, ?2, ?3)",
        params![sha256_hex(normalize_code(&code).as_bytes()), user_id, now_ms() + PAIRING_TTL_MS],
    )?;
    Ok(code)
}

fn normalize_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

pub fn device_exists(conn: &Connection, id: &str) -> Result<bool, CoreError> {
    Ok(conn.query_row("SELECT 1 FROM devices WHERE id = ?1", [id], |_| Ok(())).optional()?.is_some())
}

pub fn redeem_pairing_code(
    conn: &Connection,
    code: &str,
    device_name: &str,
    device_id: Option<&str>,
) -> Result<Option<PairResponse>, CoreError> {
    let hash = sha256_hex(normalize_code(code).as_bytes());
    let now = now_ms();
    let updated = conn.execute(
        "UPDATE pairing_codes SET used_at = ?1 WHERE code_sha256 = ?2 AND used_at IS NULL AND expires_at > ?1",
        params![now, hash],
    )?;
    if updated == 0 {
        return Ok(None);
    }
    let user_id: String =
        conn.query_row("SELECT user_id FROM pairing_codes WHERE code_sha256 = ?1", [&hash], |r| r.get(0))?;
    let token = hex(&random_bytes::<32>());
    let device_id = device_id.map(str::to_string).unwrap_or_else(new_id);
    conn.execute(
        "INSERT INTO devices(id, user_id, name, token_sha256, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![device_id, user_id, device_name, sha256_hex(token.as_bytes()), now],
    )?;
    Ok(Some(PairResponse { device_id, user_id, token }))
}

// ---- users, devices, API tokens (multi-user with roles) ----

pub const ROLES: &[&str] = &["owner", "editor", "viewer"];

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq)]
pub struct User {
    pub id: String,
    pub name: String,
    pub role: String,
    pub disabled: bool,
    pub created_at: i64,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq)]
pub struct DeviceInfo {
    pub id: String,
    pub user_id: String,
    pub user_name: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub revoked: bool,
}

#[derive(Debug, PartialEq)]
pub enum AdminError {
    BadRole,
    BadName,
    NotFound,
    NameTaken,
    LastOwner,
}

impl AdminError {
    pub fn message(&self) -> &'static str {
        match self {
            AdminError::BadRole => "role must be owner, editor or viewer",
            AdminError::BadName => "name must be 1 to 100 characters",
            AdminError::NotFound => "no such user or device",
            AdminError::NameTaken => "a user with that name exists",
            AdminError::LastOwner => "there must always be at least one active owner",
        }
    }
}

fn user_row(r: &rusqlite::Row) -> rusqlite::Result<User> {
    Ok(User {
        id: r.get(0)?,
        name: r.get(1)?,
        role: r.get(2)?,
        disabled: r.get::<_, i64>(3)? != 0,
        created_at: r.get(4)?,
    })
}

pub fn list_users(conn: &Connection) -> Result<Vec<User>, CoreError> {
    let mut st = conn.prepare("SELECT id, name, role, disabled, created_at FROM users ORDER BY created_at, name")?;
    let rows = st.query_map([], user_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn get_user(conn: &Connection, id: &str) -> Result<Option<User>, CoreError> {
    Ok(conn
        .query_row("SELECT id, name, role, disabled, created_at FROM users WHERE id = ?1", [id], user_row)
        .optional()?)
}

/// Case-insensitive lookup by name or exact id (what the CLI accepts).
pub fn find_user(conn: &Connection, name_or_id: &str) -> Result<Option<User>, CoreError> {
    Ok(conn
        .query_row(
            "SELECT id, name, role, disabled, created_at FROM users WHERE id = ?1 OR lower(name) = lower(?1)
             ORDER BY id = ?1 DESC LIMIT 1",
            [name_or_id],
            user_row,
        )
        .optional()?)
}

pub fn create_user(conn: &Connection, name: &str, role: &str) -> Result<Result<User, AdminError>, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 100 {
        return Ok(Err(AdminError::BadName));
    }
    if !ROLES.contains(&role) {
        return Ok(Err(AdminError::BadRole));
    }
    if find_user(conn, name)?.is_some() {
        return Ok(Err(AdminError::NameTaken));
    }
    let id = new_id();
    conn.execute(
        "INSERT INTO users(id, name, role, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, role, now_ms()],
    )?;
    Ok(Ok(get_user(conn, &id)?.expect("just inserted")))
}

fn active_owners(conn: &Connection) -> Result<i64, CoreError> {
    Ok(conn.query_row("SELECT count(*) FROM users WHERE role = 'owner' AND disabled = 0", [], |r| r.get(0))?)
}

/// Change name, role and/or disabled. Refuses to leave the server without an active owner.
pub fn update_user(
    conn: &Connection,
    id: &str,
    name: Option<&str>,
    role: Option<&str>,
    disabled: Option<bool>,
) -> Result<Result<User, AdminError>, CoreError> {
    let Some(u) = get_user(conn, id)? else { return Ok(Err(AdminError::NotFound)) };
    if let Some(r) = role
        && !ROLES.contains(&r)
    {
        return Ok(Err(AdminError::BadRole));
    }
    let new_role = role.unwrap_or(&u.role);
    let new_disabled = disabled.unwrap_or(u.disabled);
    let loses_owner = u.role == "owner" && !u.disabled && (new_role != "owner" || new_disabled);
    if loses_owner && active_owners(conn)? <= 1 {
        return Ok(Err(AdminError::LastOwner));
    }
    let new_name = match name.map(str::trim) {
        Some(n) if n.is_empty() || n.chars().count() > 100 => return Ok(Err(AdminError::BadName)),
        Some(n) => {
            if find_user(conn, n)?.is_some_and(|o| o.id != u.id) {
                return Ok(Err(AdminError::NameTaken));
            }
            n.to_string()
        }
        None => u.name.clone(),
    };
    conn.execute(
        "UPDATE users SET name = ?2, role = ?3, disabled = ?4 WHERE id = ?1",
        params![id, new_name, new_role, new_disabled as i64],
    )?;
    Ok(Ok(get_user(conn, id)?.expect("exists")))
}

pub fn list_devices(conn: &Connection) -> Result<Vec<DeviceInfo>, CoreError> {
    let mut st = conn.prepare(
        "SELECT d.id, d.user_id, u.name, d.name, d.created_at, d.last_seen_at, d.revoked
           FROM devices d JOIN users u ON u.id = d.user_id ORDER BY d.revoked, d.created_at",
    )?;
    let rows = st
        .query_map([], |r| {
            Ok(DeviceInfo {
                id: r.get(0)?,
                user_id: r.get(1)?,
                user_name: r.get(2)?,
                name: r.get(3)?,
                created_at: r.get(4)?,
                last_seen_at: r.get(5)?,
                revoked: r.get::<_, i64>(6)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn revoke_device(conn: &Connection, id: &str) -> Result<bool, CoreError> {
    Ok(conn.execute("UPDATE devices SET revoked = 1 WHERE id = ?1", [id])? > 0)
}

/// A token for scripts and integrations (the REST API): a device without an app. Shown once.
pub fn create_api_token(conn: &Connection, user_id: &str, name: &str) -> Result<PairResponse, CoreError> {
    let token = hex(&random_bytes::<32>());
    let device_id = new_id();
    conn.execute(
        "INSERT INTO devices(id, user_id, name, token_sha256, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![device_id, user_id, name, sha256_hex(token.as_bytes()), now_ms()],
    )?;
    Ok(PairResponse { device_id, user_id: user_id.into(), token })
}

/// Who a token belongs to, for `/api/v1/me`.
pub fn whoami(conn: &Connection, device_id: &str) -> Result<serde_json::Value, CoreError> {
    Ok(conn.query_row(
        "SELECT d.id, d.name, u.id, u.name, u.role FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ?1",
        [device_id],
        |r| {
            Ok(serde_json::json!({
                "device_id": r.get::<_, String>(0)?, "device_name": r.get::<_, String>(1)?,
                "user_id": r.get::<_, String>(2)?, "user_name": r.get::<_, String>(3)?, "role": r.get::<_, String>(4)?,
            }))
        },
    )?)
}

impl Device {
    pub fn is_owner(&self) -> bool {
        self.role == "owner"
    }
}
