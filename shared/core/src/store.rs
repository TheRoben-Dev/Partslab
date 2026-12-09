//! The merge engine: applies one op to the materialized tables. Commutative and idempotent,
//! so replicas that have seen the same set of ops hold the same state regardless of order.

use crate::error::{CoreError, Result};
use crate::hlc::Hlc;
use crate::op::{Op, OpKind};
use crate::schema::{self, EntityDef, FieldKind, FieldRef};
use rusqlite::{Connection, OptionalExtension, params, types::Value as SqlValue};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub struct FieldVersion {
    pub hlc: Hlc,
    pub op_id: String,
    pub device_id: String,
    pub value: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The op changed the field (or added a delta).
    Applied,
    /// A newer (or the same) version is already present; nothing changed.
    Stale,
    /// The delta was already counted.
    Duplicate,
}

pub fn field_version(conn: &Connection, entity: &str, id: &str, field: &str) -> Result<Option<FieldVersion>> {
    let row: Option<(String, String, String, Option<String>)> = conn
        .query_row(
            "SELECT hlc, op_id, device_id, value FROM field_clock
             WHERE entity = ?1 AND entity_id = ?2 AND field = ?3",
            params![entity, id, field],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    row.map(|(hlc, op_id, device_id, value)| {
        Ok(FieldVersion {
            hlc: Hlc::parse(&hlc)?,
            op_id,
            device_id,
            value: match value {
                Some(v) => serde_json::from_str(&v)?,
                None => Value::Null,
            },
        })
    })
    .transpose()
}

/// Structural validation shared by clients (before queueing) and the server (on push).
pub fn validate(op: &Op) -> Result<(&'static EntityDef, FieldRef)> {
    let def = schema::entity(&op.entity)?;
    if op.entity_id.is_empty() || op.entity_id.len() > 64 || op.op_id.is_empty() || op.op_id.len() > 64 {
        return Err(CoreError::InvalidOp("bad id".into()));
    }
    let fref = schema::resolve(def, &op.field)?;
    match (&op.kind, &fref) {
        (OpKind::Set { value, .. }, _) => schema::check_value(def, &op.field, &fref, value)?,
        (OpKind::Delta { .. }, FieldRef::Column(_, FieldKind::Counter)) => {}
        (OpKind::Delta { .. }, _) => {
            return Err(CoreError::InvalidOp(format!("delta on non-counter field {}", op.field)));
        }
    }
    Ok((def, fref))
}

pub fn apply(conn: &Connection, op: &Op) -> Result<Outcome> {
    let (def, fref) = validate(op)?;
    conn.execute(&format!("INSERT OR IGNORE INTO {} (id) VALUES (?1)", def.table), [&op.entity_id])?;

    let outcome = match &op.kind {
        OpKind::Set { value, .. } => {
            if let Some(cur) = field_version(conn, &op.entity, &op.entity_id, &op.field)?
                && cur.hlc >= op.hlc
            {
                return Ok(Outcome::Stale);
            }
            conn.execute(
                "INSERT INTO field_clock(entity, entity_id, field, hlc, op_id, device_id, value)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(entity, entity_id, field) DO UPDATE SET
                   hlc = excluded.hlc, op_id = excluded.op_id,
                   device_id = excluded.device_id, value = excluded.value",
                params![
                    op.entity,
                    op.entity_id,
                    op.field,
                    op.hlc.encode(),
                    op.op_id,
                    op.device_id,
                    serde_json::to_string(value)?
                ],
            )?;
            match &fref {
                FieldRef::Column(col, FieldKind::Counter) => recompute_counter(conn, def, col, &op.entity_id)?,
                FieldRef::Column(col, kind) => write_column(conn, def, col, *kind, &op.entity_id, value)?,
                FieldRef::Spec(key) => write_spec(conn, &op.entity_id, key, value)?,
            }
            Outcome::Applied
        }
        OpKind::Delta { amount } => {
            let FieldRef::Column(col, _) = fref else { unreachable!("validated") };
            let n = conn.execute(
                "INSERT OR IGNORE INTO counter_deltas(op_id, entity, entity_id, field, hlc, amount)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![op.op_id, op.entity, op.entity_id, op.field, op.hlc.encode(), amount],
            )?;
            if n == 0 {
                return Ok(Outcome::Duplicate);
            }
            recompute_counter(conn, def, col, &op.entity_id)?;
            Outcome::Applied
        }
    };

    if def.name == "item" {
        reindex_item(conn, &op.entity_id)?;
    }
    Ok(outcome)
}

fn to_sql(kind: FieldKind, field: &str, v: &Value) -> Result<SqlValue> {
    Ok(match (kind, v) {
        (FieldKind::Bool, Value::Null) if field == "deleted" => SqlValue::Integer(0),
        (_, Value::Null) => SqlValue::Null,
        (FieldKind::Bool, Value::Bool(b)) => SqlValue::Integer(*b as i64),
        (FieldKind::Int | FieldKind::Counter, Value::Number(n)) => SqlValue::Integer(n.as_i64().unwrap_or(0)),
        (FieldKind::Real, Value::Number(n)) => SqlValue::Real(n.as_f64().unwrap_or(0.0)),
        (FieldKind::Text, Value::String(s)) => SqlValue::Text(s.clone()),
        (FieldKind::Json, v) => SqlValue::Text(serde_json::to_string(v)?),
        (_, v) => return Err(CoreError::InvalidOp(format!("cannot store {v} in {field}"))),
    })
}

fn write_column(conn: &Connection, def: &EntityDef, col: &str, kind: FieldKind, id: &str, v: &Value) -> Result<()> {
    conn.execute(&format!("UPDATE {} SET {} = ?1 WHERE id = ?2", def.table, col), params![to_sql(kind, col, v)?, id])?;
    Ok(())
}

fn write_spec(conn: &Connection, item_id: &str, key: &str, v: &Value) -> Result<()> {
    let (num, text): (Option<f64>, Option<String>) = match v {
        Value::Null => {
            conn.execute("DELETE FROM item_specs WHERE item_id = ?1 AND key = ?2", params![item_id, key])?;
            return Ok(());
        }
        Value::Number(n) => (n.as_f64(), None),
        Value::Bool(b) => (None, Some(b.to_string())),
        Value::String(s) => (None, Some(s.clone())),
        other => return Err(CoreError::InvalidOp(format!("bad spec value {other}"))),
    };
    conn.execute(
        "INSERT INTO item_specs(item_id, key, num_value, text_value) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(item_id, key) DO UPDATE SET num_value = excluded.num_value, text_value = excluded.text_value",
        params![item_id, key, num, text],
    )?;
    Ok(())
}

/// qty = LWW base (last recount, default 0) + every delta stamped after that base.
fn recompute_counter(conn: &Connection, def: &EntityDef, col: &str, id: &str) -> Result<()> {
    let base = field_version(conn, def.name, id, col)?;
    let (base_val, base_hlc) = match &base {
        Some(fv) => (fv.value.as_i64().unwrap_or(0), Some(fv.hlc.encode())),
        None => (0, None),
    };
    let sum: i64 = conn.query_row(
        "SELECT COALESCE(SUM(amount), 0) FROM counter_deltas
         WHERE entity = ?1 AND entity_id = ?2 AND field = ?3 AND (?4 IS NULL OR hlc > ?4)",
        params![def.name, id, col, base_hlc],
        |r| r.get(0),
    )?;
    conn.execute(&format!("UPDATE {} SET {} = ?1 WHERE id = ?2", def.table, col), params![base_val + sum, id])?;
    Ok(())
}

/// Rebuild the FTS row for an item (own fields + spec values; location/category names are
/// matched by the search query through joins, so renaming a bin does not reindex its items).
pub fn reindex_item(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM items_fts WHERE item_id = ?1", [id])?;
    conn.execute(
        "INSERT INTO items_fts(item_id, name, body)
         SELECT i.id, COALESCE(i.name, ''),
                concat_ws(' ', i.manufacturer, i.model, i.serial, i.barcode, i.label_code, i.notes,
                          (SELECT group_concat(COALESCE(s.text_value, s.num_value), ' ')
                             FROM item_specs s WHERE s.item_id = i.id))
           FROM items i WHERE i.id = ?1 AND i.deleted = 0",
        [id],
    )?;
    Ok(())
}
