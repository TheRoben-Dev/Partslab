//! Registry of synced entities and fields. This is the schema the merge engine trusts:
//! table/column names used in dynamic SQL come only from here.

use crate::error::{CoreError, Result};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldKind {
    Text,
    Int,
    Real,
    Bool,
    /// Arbitrary JSON, stored as text.
    Json,
    /// Integer with a LWW base (`set`, i.e. a recount) plus additive `delta`s.
    Counter,
}

pub struct EntityDef {
    pub name: &'static str,
    pub table: &'static str,
    pub fields: &'static [(&'static str, FieldKind)],
    /// Accepts dynamic `spec.<key>` fields (materialized into item_specs).
    pub has_specs: bool,
    /// Written only by the server (except the fields in `client_fields`).
    pub server_owned: bool,
    pub client_fields: &'static [&'static str],
}

use FieldKind::*;

pub static ENTITIES: &[EntityDef] = &[
    EntityDef {
        name: "location",
        table: "locations",
        fields: &[
            ("parent_id", Text),
            ("name", Text),
            ("kind", Text),
            ("code", Text),
            ("notes", Text),
            ("sort", Int),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "category",
        table: "categories",
        fields: &[("parent_id", Text), ("name", Text), ("icon", Text), ("sort", Int), ("deleted", Bool)],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "spec_field",
        table: "spec_fields",
        fields: &[
            ("category_id", Text),
            ("key", Text),
            ("label", Text),
            ("type", Text),
            ("unit", Text),
            ("options", Json),
            ("sort", Int),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "item",
        table: "items",
        fields: &[
            ("name", Text),
            ("category_id", Text),
            ("location_id", Text),
            ("tracking", Text),
            ("serial", Text),
            ("barcode", Text),
            ("manufacturer", Text),
            ("model", Text),
            ("condition", Text),
            ("qty", Counter),
            ("low_stock_threshold", Int),
            ("label_code", Text),
            ("notes", Text),
            ("deleted", Bool),
        ],
        has_specs: true,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "purchase",
        table: "purchases",
        fields: &[
            ("item_id", Text),
            ("price_cents", Int),
            ("currency", Text),
            ("store", Text),
            ("order_ref", Text),
            ("purchased_on", Text),
            ("warranty_until", Text),
            ("receipt_id", Text),
            ("notes", Text),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "rma",
        table: "rmas",
        fields: &[
            ("item_id", Text),
            ("vendor", Text),
            ("rma_number", Text),
            ("status", Text),
            ("opened_on", Text),
            ("closed_on", Text),
            ("notes", Text),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "loan",
        table: "loans",
        fields: &[
            ("item_id", Text),
            ("borrower", Text),
            ("qty", Int),
            ("lent_on", Text),
            ("due_on", Text),
            ("remind_at", Text),
            ("returned_on", Text),
            ("notes", Text),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "attachment",
        table: "attachments",
        fields: &[
            ("owner_type", Text),
            ("owner_id", Text),
            ("kind", Text),
            ("sha256", Text),
            ("mime", Text),
            ("size", Int),
            ("filename", Text),
            ("sort", Int),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: false,
        client_fields: &[],
    },
    EntityDef {
        name: "conflict",
        table: "conflicts",
        fields: &[
            ("entity", Text),
            ("entity_id", Text),
            ("field", Text),
            ("winner_op", Text),
            ("winner_value", Json),
            ("winner_device", Text),
            ("loser_op", Text),
            ("loser_value", Json),
            ("loser_device", Text),
            ("status", Text),
            ("deleted", Bool),
        ],
        has_specs: false,
        server_owned: true,
        client_fields: &["status"],
    },
];

pub fn entity(name: &str) -> Result<&'static EntityDef> {
    ENTITIES.iter().find(|e| e.name == name).ok_or_else(|| CoreError::UnknownEntity(name.into()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FieldRef {
    Column(&'static str, FieldKind),
    Spec(String),
}

pub const SPEC_PREFIX: &str = "spec.";

pub fn valid_spec_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 40 && key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

pub fn resolve(def: &EntityDef, field: &str) -> Result<FieldRef> {
    if let Some((name, kind)) = def.fields.iter().find(|(n, _)| *n == field) {
        return Ok(FieldRef::Column(name, *kind));
    }
    if def.has_specs
        && let Some(key) = field.strip_prefix(SPEC_PREFIX)
        && valid_spec_key(key)
    {
        return Ok(FieldRef::Spec(key.into()));
    }
    Err(CoreError::UnknownField { entity: def.name.into(), field: field.into() })
}

pub fn check_value(def: &EntityDef, field: &str, fref: &FieldRef, v: &Value) -> Result<()> {
    let ok = match fref {
        FieldRef::Column(_, kind) => match (kind, v) {
            (_, Value::Null) => true,
            (Text, Value::String(s)) => s.len() <= 16 * 1024,
            (Int | Counter, Value::Number(n)) => n.is_i64(),
            (Real, Value::Number(_)) => true,
            (Bool, Value::Bool(_)) => true,
            (Json, _) => true,
            _ => false,
        },
        FieldRef::Spec(_) => match v {
            Value::Null | Value::Bool(_) => true,
            Value::Number(n) => n.as_f64().is_some_and(f64::is_finite),
            Value::String(s) => s.len() <= 512,
            _ => false,
        },
    };
    if ok {
        Ok(())
    } else {
        Err(CoreError::BadValue {
            entity: def.name.into(),
            field: field.into(),
            reason: format!("unexpected value {v}"),
        })
    }
}

/// Whether a device (not the server) may write this field.
pub fn client_may_write(def: &EntityDef, field: &str) -> bool {
    !def.server_owned || def.client_fields.contains(&field)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The registry and the SQL files must describe the same tables: this is what keeps
    /// "one schema" honest until codegen replaces the hand-written registry.
    #[test]
    fn registry_matches_sql_schema() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_client(&conn).unwrap();
        for def in ENTITIES {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({})", def.table)).unwrap();
            let cols: Vec<String> = stmt.query_map([], |r| r.get(1)).unwrap().map(|r| r.unwrap()).collect();
            assert!(!cols.is_empty(), "table {} missing", def.table);
            for (f, _) in def.fields {
                assert!(cols.iter().any(|c| c == f), "{}.{f} missing in SQL", def.table);
            }
            for c in &cols {
                assert!(c == "id" || def.fields.iter().any(|(f, _)| f == c), "{}.{c} missing in registry", def.table);
            }
        }
    }
}
