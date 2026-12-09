//! Server side of sync: the authoritative append-only log, push validation and
//! true-conflict detection. HTTP lives in /server; this module is transport-free so the
//! simulation tests exercise exactly the code the real server runs.

use crate::error::Result;
use crate::hlc::{Clock, Hlc, MAX_DRIFT_MS};
use crate::op::*;
use crate::store::{self, FieldVersion};
use crate::{WallClock, new_id, schema};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

/// Device id used for ops the server itself generates (conflict records).
pub const SERVER_DEVICE: &str = "server";
pub const MAX_PULL: usize = 1000;

pub struct ServerCore {
    pub conn: Connection,
    clock: Clock,
    wall: WallClock,
}

impl ServerCore {
    pub fn open(conn: Connection, wall: WallClock) -> Result<Self> {
        crate::db::init_server(&conn)?;
        let last: Option<String> = conn.query_row("SELECT max(hlc) FROM ops", [], |r| r.get(0)).optional()?.flatten();
        let last = last.map(|s| Hlc::parse(&s)).transpose()?;
        let mut clock = Clock::resume(SERVER_DEVICE, last.as_ref());
        clock.observe(&clock.last(), wall());
        Ok(ServerCore { conn, clock, wall })
    }

    pub fn now_hlc(&self) -> Hlc {
        self.clock.last()
    }

    /// Apply a batch from one authenticated device in a single transaction.
    pub fn push(&mut self, device_id: &str, user_id: Option<&str>, ops: &[Op]) -> Result<PushResponse> {
        let wall = (self.wall)();
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut results = Vec::with_capacity(ops.len());

        for op in ops {
            let status = 'status: {
                if op.device_id != device_id {
                    break 'status OpStatus::Rejected { reason: "device_id does not match token".into() };
                }
                let exists: bool = tx
                    .query_row("SELECT 1 FROM ops WHERE op_id = ?1", [&op.op_id], |_| Ok(true))
                    .optional()?
                    .unwrap_or(false);
                if exists {
                    break 'status OpStatus::Duplicate;
                }
                if op.hlc.ms > wall + MAX_DRIFT_MS {
                    break 'status OpStatus::Rejected { reason: REJECT_CLOCK_SKEW.into() };
                }
                if op.hlc.node != crate::hlc::node_for(device_id) {
                    break 'status OpStatus::Rejected { reason: "hlc node does not match device".into() };
                }
                let def = match store::validate(op) {
                    Ok((def, _)) => def,
                    Err(e) => break 'status OpStatus::Rejected { reason: e.to_string() },
                };
                if !schema::client_may_write(def, &op.field) {
                    break 'status OpStatus::Rejected { reason: format!("{}.{} is server-owned", op.entity, op.field) };
                }
                self.clock.observe(&op.hlc, wall);

                let conflict = detect_conflict(&tx, op)?;
                let seq = append(&tx, op, user_id, wall)?;
                store::apply(&tx, op)?;
                if let Some((winner, loser)) = conflict {
                    record_conflict(&tx, &mut self.clock, wall, op, winner, loser)?;
                }
                OpStatus::Accepted { seq }
            };
            results.push(OpResult { op_id: op.op_id.clone(), status });
        }
        tx.execute("UPDATE devices SET last_seen_at = ?1 WHERE id = ?2", params![wall as i64, device_id])?;
        tx.commit()?;
        Ok(PushResponse { results, server_hlc: self.clock.last() })
    }

    pub fn pull(&self, after: i64, limit: usize) -> Result<PullResponse> {
        let limit = limit.clamp(1, MAX_PULL);
        let mut stmt = self.conn.prepare_cached(
            "SELECT seq, op_id, device_id, hlc, entity, entity_id, field, kind, value, prev_hlc
             FROM ops WHERE seq > ?1 ORDER BY seq LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![after, (limit + 1) as i64], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<String>>(9)?,
            ))
        })?;
        let mut ops = Vec::new();
        for row in rows {
            let (seq, op_id, device_id, hlc, entity, entity_id, field, kind, value, prev) = row?;
            let kind = match kind.as_str() {
                "delta" => OpKind::Delta { amount: value.as_deref().unwrap_or("0").parse().unwrap_or(0) },
                _ => OpKind::Set {
                    value: value.map(|v| serde_json::from_str(&v)).transpose()?.unwrap_or(Value::Null),
                    prev: prev.map(|p| Hlc::parse(&p)).transpose()?,
                },
            };
            ops.push(SeqOp {
                seq,
                op: Op { op_id, device_id, hlc: Hlc::parse(&hlc)?, entity, entity_id, field, kind },
            });
        }
        let has_more = ops.len() > limit;
        ops.truncate(limit);
        let cursor = ops.last().map(|o| o.seq).unwrap_or(after);
        Ok(PullResponse { ops, cursor, has_more, server_hlc: self.clock.last() })
    }

    pub fn head(&self) -> Result<i64> {
        Ok(self.conn.query_row("SELECT COALESCE(max(seq), 0) FROM ops", [], |r| r.get(0))?)
    }
}

fn append(conn: &Connection, op: &Op, user_id: Option<&str>, wall: u64) -> Result<i64> {
    let (kind, value, prev) = match &op.kind {
        OpKind::Set { value, prev } => ("set", serde_json::to_string(value)?, prev.as_ref().map(Hlc::encode)),
        OpKind::Delta { amount } => ("delta", amount.to_string(), None),
    };
    conn.execute(
        "INSERT INTO ops(op_id, device_id, user_id, hlc, entity, entity_id, field, kind, value, prev_hlc, received_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            op.op_id,
            op.device_id,
            user_id,
            op.hlc.encode(),
            op.entity,
            op.entity_id,
            op.field,
            kind,
            value,
            prev,
            wall as i64
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// A true conflict: a `set` whose author had not seen the field's current version, where
/// that version came from a different device and holds a different value.
/// Returns (winner, loser) by HLC; LWW has already decided the value either way.
fn detect_conflict(conn: &Connection, op: &Op) -> Result<Option<(FieldVersion, FieldVersion)>> {
    let OpKind::Set { value, prev } = &op.kind else { return Ok(None) };
    if op.entity == "conflict" {
        return Ok(None);
    }
    let Some(cur) = store::field_version(conn, &op.entity, &op.entity_id, &op.field)? else {
        return Ok(None);
    };
    let concurrent = cur.device_id != op.device_id && cur.device_id != SERVER_DEVICE && prev.as_ref() != Some(&cur.hlc);
    if !concurrent || &cur.value == value {
        return Ok(None);
    }
    let incoming = FieldVersion {
        hlc: op.hlc.clone(),
        op_id: op.op_id.clone(),
        device_id: op.device_id.clone(),
        value: value.clone(),
    };
    Ok(Some(if incoming.hlc > cur.hlc { (incoming, cur) } else { (cur, incoming) }))
}

/// Writes the conflict as server-authored ops so every device receives it through the log.
/// One open conflict per field: a repeat updates it instead of stacking duplicates.
fn record_conflict(
    conn: &Connection,
    clock: &mut Clock,
    wall: u64,
    op: &Op,
    winner: FieldVersion,
    loser: FieldVersion,
) -> Result<()> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM conflicts WHERE entity = ?1 AND entity_id = ?2 AND field = ?3
             AND status = 'open' AND deleted = 0",
            params![op.entity, op.entity_id, op.field],
            |r| r.get(0),
        )
        .optional()?;
    let id = existing.unwrap_or_else(new_id);
    let fields: [(&str, Value); 10] = [
        ("entity", json!(op.entity)),
        ("entity_id", json!(op.entity_id)),
        ("field", json!(op.field)),
        ("winner_op", json!(winner.op_id)),
        ("winner_value", winner.value),
        ("winner_device", json!(winner.device_id)),
        ("loser_op", json!(loser.op_id)),
        ("loser_value", loser.value),
        ("loser_device", json!(loser.device_id)),
        ("status", json!("open")),
    ];
    for (field, value) in fields {
        let sop = Op {
            op_id: new_id(),
            device_id: SERVER_DEVICE.into(),
            hlc: clock.tick(wall),
            entity: "conflict".into(),
            entity_id: id.clone(),
            field: field.into(),
            kind: OpKind::Set { value, prev: None },
        };
        append(conn, &sop, None, wall)?;
        store::apply(conn, &sop)?;
    }
    Ok(())
}
