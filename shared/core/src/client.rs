//! Client replica: full local copy, local edits go to the outbox, remote ops merge in.

use crate::error::Result;
use crate::hlc::{Clock, Hlc};
use crate::op::*;
use crate::store;
use crate::{new_id, WallClock};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub struct Replica {
    pub conn: Connection,
    pub device_id: String,
    clock: Clock,
    wall: WallClock,
}

impl Replica {
    pub fn open(conn: Connection, device_id: &str, wall: WallClock) -> Result<Self> {
        crate::db::init_client(&conn)?;
        let last = get_state(&conn, "hlc")?.map(|s| Hlc::parse(&s)).transpose()?;
        let clock = Clock::resume(device_id, last.as_ref());
        set_state(&conn, "device_id", device_id)?;
        Ok(Replica { conn, device_id: device_id.into(), clock, wall })
    }

    fn stamp(&mut self) -> Result<Hlc> {
        let h = self.clock.tick((self.wall)());
        set_state(&self.conn, "hlc", &h.encode())?;
        Ok(h)
    }

    fn commit_local(&mut self, op: Op) -> Result<Op> {
        let tx = self.conn.transaction()?;
        store::apply(&tx, &op)?;
        tx.execute(
            "INSERT INTO outbox(op_id, op) VALUES (?1, ?2)",
            params![op.op_id, serde_json::to_string(&op)?],
        )?;
        tx.commit()?;
        Ok(op)
    }

    pub fn set(&mut self, entity: &str, id: &str, field: &str, value: Value) -> Result<Op> {
        let prev = store::field_version(&self.conn, entity, id, field)?.map(|v| v.hlc);
        let op = Op {
            op_id: new_id(),
            device_id: self.device_id.clone(),
            hlc: self.stamp()?,
            entity: entity.into(),
            entity_id: id.into(),
            field: field.into(),
            kind: OpKind::Set { value, prev },
        };
        store::validate(&op)?;
        self.commit_local(op)
    }

    pub fn delta(&mut self, entity: &str, id: &str, field: &str, amount: i64) -> Result<Op> {
        let op = Op {
            op_id: new_id(),
            device_id: self.device_id.clone(),
            hlc: self.stamp()?,
            entity: entity.into(),
            entity_id: id.into(),
            field: field.into(),
            kind: OpKind::Delta { amount },
        };
        store::validate(&op)?;
        self.commit_local(op)
    }

    pub fn create(&mut self, entity: &str, fields: &[(&str, Value)]) -> Result<String> {
        let id = new_id();
        for (f, v) in fields {
            self.set(entity, &id, f, v.clone())?;
        }
        if fields.is_empty() {
            self.set(entity, &id, "deleted", json!(false))?;
        }
        Ok(id)
    }

    pub fn delete(&mut self, entity: &str, id: &str) -> Result<Op> {
        self.set(entity, id, "deleted", json!(true))
    }

    pub fn restore(&mut self, entity: &str, id: &str) -> Result<Op> {
        self.set(entity, id, "deleted", json!(false))
    }

    /// Resolve a conflict: keep the current (winning) value, or re-apply the losing value
    /// as a fresh edit that will win everywhere.
    pub fn resolve_conflict(&mut self, conflict_id: &str, take_loser: bool) -> Result<()> {
        let (entity, entity_id, field, loser): (String, String, String, Option<String>) = self.conn.query_row(
            "SELECT entity, entity_id, field, loser_value FROM conflicts WHERE id = ?1",
            [conflict_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        if take_loser {
            let v: Value = loser.map(|s| serde_json::from_str(&s)).transpose()?.unwrap_or(Value::Null);
            self.set(&entity, &entity_id, &field, v)?;
        }
        self.set("conflict", conflict_id, "status", json!(if take_loser { "replaced" } else { "kept" }))?;
        Ok(())
    }

    pub fn pending(&self, limit: usize) -> Result<Vec<Op>> {
        let mut stmt = self.conn.prepare_cached("SELECT op FROM outbox ORDER BY local_seq LIMIT ?1")?;
        let rows = stmt.query_map([limit as i64], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }

    pub fn pending_count(&self) -> Result<i64> {
        Ok(self.conn.query_row("SELECT count(*) FROM outbox", [], |r| r.get(0))?)
    }

    /// Drop acknowledged ops from the outbox. Clock-skew rejections stay queued for retry;
    /// other rejections are dropped and recorded (they cannot ever succeed).
    pub fn ack(&mut self, resp: &PushResponse) -> Result<usize> {
        let wall = (self.wall)();
        self.clock.observe(&resp.server_hlc, wall);
        let tx = self.conn.transaction()?;
        let mut rejected = 0;
        for r in &resp.results {
            let drop = match &r.status {
                OpStatus::Accepted { .. } | OpStatus::Duplicate => true,
                OpStatus::Rejected { reason } if reason == REJECT_CLOCK_SKEW => false,
                OpStatus::Rejected { reason } => {
                    rejected += 1;
                    set_state(&tx, "last_error", &format!("op {} rejected: {reason}", r.op_id))?;
                    true
                }
            };
            if drop {
                tx.execute("DELETE FROM outbox WHERE op_id = ?1", [&r.op_id])?;
            }
        }
        set_state(&tx, "hlc", &self.clock.last().encode())?;
        tx.commit()?;
        Ok(rejected)
    }

    /// Merge a page of remote ops and advance the cursor, atomically.
    pub fn apply_remote(&mut self, resp: &PullResponse) -> Result<usize> {
        let wall = (self.wall)();
        let tx = self.conn.transaction()?;
        let mut applied = 0;
        for sop in &resp.ops {
            self.clock.observe(&sop.op.hlc, wall);
            match store::apply(&tx, &sop.op) {
                Ok(store::Outcome::Applied) => applied += 1,
                Ok(_) => {}
                // A newer server may know entities/fields this build does not: skip, don't wedge.
                Err(crate::CoreError::UnknownEntity(_) | crate::CoreError::UnknownField { .. }) => {}
                Err(e) => return Err(e),
            }
        }
        self.clock.observe(&resp.server_hlc, wall);
        set_state(&tx, "cursor", &resp.cursor.to_string())?;
        set_state(&tx, "hlc", &self.clock.last().encode())?;
        tx.commit()?;
        Ok(applied)
    }

    pub fn cursor(&self) -> Result<i64> {
        Ok(get_state(&self.conn, "cursor")?.and_then(|s| s.parse().ok()).unwrap_or(0))
    }
}

pub fn get_state(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM sync_state WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_state(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO sync_state(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )?;
    Ok(())
}
