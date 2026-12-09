//! Opening databases and applying the shared SQL schema.

use crate::error::Result;
use rusqlite::{Connection, OptionalExtension};

pub const ENTITIES_SQL: &str = include_str!("../../schema/001_entities.sql");
pub const SERVER_SQL: &str = include_str!("../../schema/002_server.sql");
pub const CLIENT_SQL: &str = include_str!("../../schema/002_client.sql");
pub const SCHEMA_VERSION: i64 = 1;

fn tune(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

pub fn init_server(conn: &Connection) -> Result<()> {
    tune(conn)?;
    conn.execute_batch(ENTITIES_SQL)?;
    conn.execute_batch(SERVER_SQL)?;
    set_meta(conn, "schema_version", &SCHEMA_VERSION.to_string())?;
    Ok(())
}

pub fn init_client(conn: &Connection) -> Result<()> {
    tune(conn)?;
    conn.execute_batch(ENTITIES_SQL)?;
    conn.execute_batch(CLIENT_SQL)?;
    set_meta(conn, "schema_version", &SCHEMA_VERSION.to_string())?;
    Ok(())
}

pub fn get_meta(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )?;
    Ok(())
}
