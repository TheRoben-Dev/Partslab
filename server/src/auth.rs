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
