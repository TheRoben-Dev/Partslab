//! Writes the generated artifacts the web app consumes into shared/types/:
//!  * TypeScript wire types (ts-rs) for ops, push and pull
//!  * schema.json: the entity/field registry (single source of truth for field kinds)
//! CI runs this and fails if the committed files differ.

use partslab_core::op::*;
use partslab_core::schema::{ENTITIES, FieldKind};
use serde_json::json;
use std::path::PathBuf;
use ts_rs::TS;

fn main() {
    let out = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../types");
    std::fs::create_dir_all(&out).unwrap();
    let cfg = ts_rs::Config::new().with_out_dir(&out);
    PushRequest::export_all(&cfg).unwrap();
    PushResponse::export_all(&cfg).unwrap();
    PullResponse::export_all(&cfg).unwrap();

    let entities: Vec<_> = ENTITIES
        .iter()
        .map(|e| {
            json!({
                "name": e.name,
                "table": e.table,
                "has_specs": e.has_specs,
                "server_owned": e.server_owned,
                "client_fields": e.client_fields,
                "fields": e.fields.iter().map(|(n, k)| json!([n, match k {
                    FieldKind::Text => "text", FieldKind::Int => "int", FieldKind::Real => "real",
                    FieldKind::Bool => "bool", FieldKind::Json => "json", FieldKind::Counter => "counter",
                }])).collect::<Vec<_>>(),
            })
        })
        .collect();
    let doc = json!({ "version": partslab_core::db::SCHEMA_VERSION, "entities": entities });
    std::fs::write(out.join("schema.json"), serde_json::to_string_pretty(&doc).unwrap() + "\n").unwrap();
    println!("wrote {}", out.canonicalize().unwrap().display());
}
