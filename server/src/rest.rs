//! REST API for scripts and integrations (Home Assistant, shell, spreadsheets).
//!
//! Reads come from the server's materialized tables. Writes are turned into ordinary sync ops
//! for the calling token's device and go through `ServerCore::push`, so they get the same
//! validation and conflict detection as app edits and reach every device on its next pull.
//! The OpenAPI document is generated from the schema registry, so it cannot drift from it.

use crate::auth::{self, AdminError, Device};
use crate::{ApiError, ApiResult, Shared, blocking};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, patch, post},
};
use partslab_core::hlc::Clock;
use partslab_core::op::{Op, OpKind, OpStatus};
use partslab_core::schema::{self, EntityDef, FieldKind, FieldRef};
use partslab_core::server::ServerCore;
use partslab_core::{CoreError, new_id, store};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// URL collection name → entity name.
pub const COLLECTIONS: &[(&str, &str)] = &[
    ("items", "item"),
    ("locations", "location"),
    ("categories", "category"),
    ("spec-fields", "spec_field"),
    ("purchases", "purchase"),
    ("loans", "loan"),
    ("rmas", "rma"),
    ("attachments", "attachment"),
    ("conflicts", "conflict"),
];

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/docs", get(|| async { Html(include_str!("api-docs.html")) }))
        .route("/api/v1/openapi.json", get(|| async { Json(openapi()) }))
        .route("/api/v1/me", get(me))
        .route("/api/v1/server", get(server_info))
        .route("/api/v1/users", get(list_users).post(create_user))
        .route("/api/v1/users/{id}", patch(update_user))
        .route("/api/v1/devices", get(list_devices))
        .route("/api/v1/devices/{id}/revoke", post(revoke_device))
        .route("/api/v1/pairing-codes", post(pairing_code))
        .route("/api/v1/tokens", post(create_token))
        .route("/api/v1/items/{id}/adjust", post(adjust))
        .route("/api/v1/{collection}", get(list).post(create))
        .route("/api/v1/{collection}/{id}", get(read).patch(update).delete(remove))
}

fn err(code: StatusCode, msg: impl Into<String>) -> ApiError {
    ApiError(code, msg.into())
}

/// Validation errors are the caller's fault (400); everything else is ours (500).
fn core(e: CoreError) -> ApiError {
    match e {
        CoreError::UnknownField { .. }
        | CoreError::BadValue { .. }
        | CoreError::InvalidOp(_)
        | CoreError::UnknownEntity(_) => err(StatusCode::BAD_REQUEST, e.to_string()),
        e => e.into(),
    }
}

fn collection(name: &str) -> ApiResult<&'static EntityDef> {
    COLLECTIONS
        .iter()
        .find(|(c, _)| *c == name)
        .map(|(_, e)| schema::entity(e).expect("registry"))
        .ok_or_else(|| err(StatusCode::NOT_FOUND, format!("no such collection: {name}")))
}

async fn authed(state: &Shared, headers: &HeaderMap) -> ApiResult<Device> {
    let token = auth::bearer(headers)?;
    blocking(state, move |c| auth::authenticate(&c.conn, &token)).await
}

fn owner_only(dev: &Device) -> ApiResult<()> {
    if dev.is_owner() { Ok(()) } else { Err(err(StatusCode::FORBIDDEN, "only an owner can manage users and devices")) }
}

fn writer(dev: &Device) -> ApiResult<()> {
    if dev.can_write() { Ok(()) } else { Err(err(StatusCode::FORBIDDEN, "read-only user")) }
}

fn admin(e: AdminError) -> ApiError {
    let code = match e {
        AdminError::NotFound => StatusCode::NOT_FOUND,
        AdminError::NameTaken | AdminError::LastOwner => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    err(code, e.message())
}

// ---------- reads ----------

fn cell(v: ValueRef, kind: FieldKind) -> Value {
    match (v, kind) {
        (ValueRef::Null, _) => Value::Null,
        (ValueRef::Integer(i), FieldKind::Bool) => Value::Bool(i != 0),
        (ValueRef::Integer(i), _) => json!(i),
        (ValueRef::Real(f), _) => json!(f),
        (ValueRef::Text(t), FieldKind::Json) => serde_json::from_slice(t).unwrap_or(Value::Null),
        (ValueRef::Text(t), _) => Value::String(String::from_utf8_lossy(t).into_owned()),
        (ValueRef::Blob(_), _) => Value::Null,
    }
}

fn select_sql(def: &EntityDef) -> String {
    let cols: Vec<&str> = def.fields.iter().map(|(n, _)| *n).collect();
    format!("SELECT id, {} FROM {}", cols.join(", "), def.table)
}

fn to_json(def: &EntityDef, r: &rusqlite::Row) -> rusqlite::Result<Map<String, Value>> {
    let mut m = Map::new();
    m.insert("id".into(), Value::String(r.get(0)?));
    for (i, (name, kind)) in def.fields.iter().enumerate() {
        m.insert((*name).into(), cell(r.get_ref(i + 1)?, *kind));
    }
    Ok(m)
}

/// Items carry their spec values (as written, not unit-normalized) and their place path.
fn enrich(conn: &Connection, def: &EntityDef, m: &mut Map<String, Value>) -> Result<(), CoreError> {
    if def.name != "item" {
        return Ok(());
    }
    let id = m["id"].as_str().unwrap_or_default().to_string();
    let mut specs = Map::new();
    let mut st = conn.prepare_cached(
        "SELECT substr(field, 6), value FROM field_clock
          WHERE entity = 'item' AND entity_id = ?1 AND field LIKE 'spec.%' AND value IS NOT NULL AND value != 'null'
          ORDER BY field",
    )?;
    for row in st.query_map([&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (k, v) = row?;
        specs.insert(k, serde_json::from_str(&v)?);
    }
    m.insert("specs".into(), Value::Object(specs));
    let mut path = Vec::new();
    let mut cur: Option<String> = m.get("location_id").and_then(|v| v.as_str()).map(str::to_string);
    while let Some(lid) = cur.take() {
        if path.len() >= 32 {
            break;
        }
        let row: Option<(Option<String>, Option<String>)> = conn
            .query_row("SELECT name, parent_id FROM locations WHERE id = ?1", [&lid], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((name, parent)) = row else { break };
        if path.iter().any(|p: &(String, String)| p.0 == lid) {
            break; // cycle from concurrent offline moves
        }
        path.push((lid, name.unwrap_or_default()));
        cur = parent;
    }
    path.reverse();
    m.insert("location_path".into(), json!(path.into_iter().map(|(_, n)| n).collect::<Vec<_>>()));
    Ok(())
}

fn get_row(conn: &Connection, def: &EntityDef, id: &str) -> Result<Option<Value>, CoreError> {
    let row = conn.query_row(&format!("{} WHERE id = ?1", select_sql(def)), [id], |r| to_json(def, r)).optional()?;
    row.map(|mut m| {
        enrich(conn, def, &mut m)?;
        Ok(Value::Object(m))
    })
    .transpose()
}

/// FTS5 query: every word as a quoted prefix term (no operators from user input).
fn fts_query(q: &str) -> Option<String> {
    let terms: Vec<String> = q
        .split_whitespace()
        .map(|t| t.replace('"', ""))
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\"*"))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

async fn list(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let def = collection(&name)?;
    authed(&state, &headers).await?;
    blocking(&state, move |c| {
        let limit: i64 = q.get("limit").and_then(|v| v.parse().ok()).unwrap_or(100).clamp(1, 1000);
        let offset: i64 = q.get("offset").and_then(|v| v.parse().ok()).unwrap_or(0).max(0);
        let mut wh: Vec<String> = Vec::new();
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        if q.get("include_deleted").map(String::as_str) != Some("true") {
            wh.push("deleted = 0".into());
        }
        for (k, v) in &q {
            if ["limit", "offset", "include_deleted", "q"].contains(&k.as_str()) {
                continue;
            }
            // Column names only ever come from the registry, never from the request.
            let Some((col, _)) = def.fields.iter().find(|(n, _)| n == k) else {
                return Err(err(StatusCode::BAD_REQUEST, format!("unknown filter {k} (filters are field=value)")));
            };
            if v == "null" {
                wh.push(format!("{col} IS NULL"));
            } else {
                args.push(v.clone().into());
                wh.push(format!("CAST({col} AS TEXT) = ?{}", args.len()));
            }
        }
        if let Some(text) = q.get("q") {
            if def.name != "item" {
                return Err(err(StatusCode::BAD_REQUEST, "q is supported on items only"));
            }
            if let Some(f) = fts_query(text) {
                args.push(f.into());
                wh.push(format!("id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ?{})", args.len()));
            }
        }
        let filter = if wh.is_empty() { String::new() } else { format!(" WHERE {}", wh.join(" AND ")) };
        let total: i64 = c
            .conn
            .query_row(&format!("SELECT count(*) FROM {}{filter}", def.table), params_from_iter(args.iter()), |r| {
                r.get(0)
            })
            .map_err(CoreError::from)?;
        let order = if def.fields.iter().any(|(n, _)| *n == "name") { "name COLLATE NOCASE, id" } else { "id" };
        let mut st = c
            .conn
            .prepare(&format!("{}{filter} ORDER BY {order} LIMIT {limit} OFFSET {offset}", select_sql(def)))
            .map_err(CoreError::from)?;
        let mut rows: Vec<Map<String, Value>> = st
            .query_map(params_from_iter(args.iter()), |r| to_json(def, r))
            .map_err(CoreError::from)?
            .collect::<rusqlite::Result<_>>()
            .map_err(CoreError::from)?;
        for m in &mut rows {
            enrich(&c.conn, def, m)?;
        }
        Ok(Json(json!({ "data": rows, "total": total, "limit": limit, "offset": offset })))
    })
    .await
}

async fn read(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path((name, id)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    let def = collection(&name)?;
    authed(&state, &headers).await?;
    blocking(&state, move |c| {
        get_row(&c.conn, def, &id)?.map(Json).ok_or_else(|| err(StatusCode::NOT_FOUND, "not found"))
    })
    .await
}

// ---------- writes ----------

enum Change {
    Set(String, Value),
    Delta(i64),
}

/// Turn field changes into ops stamped by the caller's device and push them like a client would.
fn write(core: &mut ServerCore, dev: &Device, def: &EntityDef, id: &str, changes: Vec<Change>) -> ApiResult<()> {
    if changes.is_empty() {
        return Ok(());
    }
    // Validate everything first, so a bad field never leaves half a write behind.
    for ch in &changes {
        if let Change::Set(field, value) = ch {
            if field == "id" {
                continue;
            }
            let fref = schema::resolve(def, field).map_err(core_err)?;
            schema::check_value(def, field, &fref, value).map_err(core_err)?;
            if !schema::client_may_write(def, field) {
                return Err(err(StatusCode::BAD_REQUEST, format!("{}.{field} is server-owned", def.name)));
            }
            if matches!(fref, FieldRef::Column(_, FieldKind::Counter)) && !value.is_i64() && !value.is_null() {
                return Err(err(StatusCode::BAD_REQUEST, format!("{field} must be an integer")));
            }
        }
    }
    let last: Option<String> = core
        .conn
        .query_row("SELECT max(hlc) FROM ops WHERE device_id = ?1", [&dev.device_id], |r| r.get(0))
        .map_err(CoreError::from)?;
    let last = last.map(|s| partslab_core::Hlc::parse(&s)).transpose()?;
    let mut clock = Clock::resume(&dev.device_id, last.as_ref());
    let now = auth::now_ms() as u64;
    clock.observe(&core.now_hlc(), now);
    let mut ops = Vec::new();
    for ch in changes {
        let (field, kind) = match ch {
            Change::Set(field, _) if field == "id" => continue,
            Change::Set(field, value) => {
                let prev = store::field_version(&core.conn, def.name, id, &field)?.map(|v| v.hlc);
                (field, OpKind::Set { value, prev })
            }
            Change::Delta(amount) => ("qty".to_string(), OpKind::Delta { amount }),
        };
        ops.push(Op {
            op_id: new_id(),
            device_id: dev.device_id.clone(),
            hlc: clock.tick(now),
            entity: def.name.into(),
            entity_id: id.into(),
            field,
            kind,
        });
    }
    let res = core.push(&dev.device_id, Some(&dev.user_id), &ops).map_err(core_err)?;
    for r in res.results {
        if let OpStatus::Rejected { reason } = r.status {
            return Err(err(StatusCode::BAD_REQUEST, reason));
        }
    }
    Ok(())
}

fn core_err(e: CoreError) -> ApiError {
    core(e)
}

fn exists(conn: &Connection, def: &EntityDef, id: &str) -> Result<bool, CoreError> {
    Ok(conn.query_row(&format!("SELECT 1 FROM {} WHERE id = ?1", def.table), [id], |_| Ok(())).optional()?.is_some())
}

fn body_fields(body: Value) -> ApiResult<Map<String, Value>> {
    match body {
        Value::Object(m) => Ok(m),
        _ => Err(err(StatusCode::BAD_REQUEST, "body must be a JSON object of field: value")),
    }
}

/// `specs: {k: v}` is accepted as shorthand for `"spec.k": v` on items.
fn changes_from(def: &EntityDef, fields: Map<String, Value>, skip_null: bool) -> ApiResult<Vec<Change>> {
    let mut out = Vec::new();
    for (k, v) in fields {
        if k == "specs" && def.has_specs {
            let Value::Object(specs) = v else { return Err(err(StatusCode::BAD_REQUEST, "specs must be an object")) };
            for (sk, sv) in specs {
                if !(skip_null && sv.is_null()) {
                    out.push(Change::Set(format!("{}{sk}", schema::SPEC_PREFIX), sv));
                }
            }
        } else if ["location_path", "specs"].contains(&k.as_str()) {
            continue; // read-only extras echoed back from a GET
        } else if !(skip_null && v.is_null()) {
            out.push(Change::Set(k, v));
        }
    }
    Ok(out)
}

async fn create(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Response> {
    let def = collection(&name)?;
    let dev = authed(&state, &headers).await?;
    writer(&dev)?;
    let fields = body_fields(body)?;
    blocking(&state, move |c| {
        // A caller-chosen id makes creation idempotent for scripts that retry.
        let id = match fields.get("id") {
            Some(Value::String(s)) if uuid::Uuid::parse_str(s).is_ok() => s.to_lowercase(),
            Some(_) => return Err(err(StatusCode::BAD_REQUEST, "id must be a UUID")),
            None => new_id(),
        };
        if exists(&c.conn, def, &id)? {
            return Err(err(StatusCode::CONFLICT, "already exists"));
        }
        let changes = changes_from(def, fields, true)?;
        if changes.iter().all(|ch| matches!(ch, Change::Set(f, _) if f == "id")) {
            return Err(err(StatusCode::BAD_REQUEST, "no fields given"));
        }
        write(c, &dev, def, &id, changes)?;
        let row = get_row(&c.conn, def, &id)?.unwrap_or(Value::Null);
        Ok((StatusCode::CREATED, Json(row)).into_response())
    })
    .await
}

async fn update(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path((name, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let def = collection(&name)?;
    let dev = authed(&state, &headers).await?;
    writer(&dev)?;
    let fields = body_fields(body)?;
    blocking(&state, move |c| {
        if !exists(&c.conn, def, &id)? {
            return Err(err(StatusCode::NOT_FOUND, "not found"));
        }
        write(c, &dev, def, &id, changes_from(def, fields, false)?)?;
        Ok(Json(get_row(&c.conn, def, &id)?.unwrap_or(Value::Null)))
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path((name, id)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    let def = collection(&name)?;
    let dev = authed(&state, &headers).await?;
    writer(&dev)?;
    blocking(&state, move |c| {
        if !exists(&c.conn, def, &id)? {
            return Err(err(StatusCode::NOT_FOUND, "not found"));
        }
        write(c, &dev, def, &id, vec![Change::Set("deleted".into(), Value::Bool(true))])?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[derive(Deserialize)]
struct Adjust {
    delta: i64,
}

async fn adjust(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(a): Json<Adjust>,
) -> ApiResult<Json<Value>> {
    let def = schema::entity("item").expect("registry");
    let dev = authed(&state, &headers).await?;
    writer(&dev)?;
    blocking(&state, move |c| {
        if !exists(&c.conn, def, &id)? {
            return Err(err(StatusCode::NOT_FOUND, "not found"));
        }
        write(c, &dev, def, &id, vec![Change::Delta(a.delta)])?;
        Ok(Json(get_row(&c.conn, def, &id)?.unwrap_or(Value::Null)))
    })
    .await
}

// ---------- users, devices, tokens ----------

async fn me(State(state): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let dev = authed(&state, &headers).await?;
    blocking(&state, move |c| Ok(Json(auth::whoami(&c.conn, &dev.device_id)?))).await
}

/// Version, plus what `partslab-update` last reported (null when it never ran, e.g. in Docker).
async fn server_info(State(state): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    authed(&state, &headers).await?;
    let update: Value = match tokio::fs::read(&state.update_status).await {
        Ok(b) => serde_json::from_slice(&b).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };
    Ok(Json(json!({ "version": env!("CARGO_PKG_VERSION"), "update": update })))
}

async fn list_users(State(state): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, |c| Ok(Json(json!({ "data": auth::list_users(&c.conn)? })))).await
}

#[derive(Deserialize)]
struct NewUser {
    name: String,
    #[serde(default = "editor")]
    role: String,
}
fn editor() -> String {
    "editor".into()
}

async fn create_user(State(state): State<Shared>, headers: HeaderMap, Json(u): Json<NewUser>) -> ApiResult<Response> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, move |c| {
        let user = auth::create_user(&c.conn, &u.name, &u.role)?.map_err(admin)?;
        Ok((StatusCode::CREATED, Json(user)).into_response())
    })
    .await
}

#[derive(Deserialize)]
struct UserPatch {
    name: Option<String>,
    role: Option<String>,
    disabled: Option<bool>,
}

async fn update_user(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(p): Json<UserPatch>,
) -> ApiResult<Json<auth::User>> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, move |c| {
        Ok(Json(auth::update_user(&c.conn, &id, p.name.as_deref(), p.role.as_deref(), p.disabled)?.map_err(admin)?))
    })
    .await
}

async fn list_devices(State(state): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, |c| Ok(Json(json!({ "data": auth::list_devices(&c.conn)? })))).await
}

async fn revoke_device(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, move |c| {
        if auth::revoke_device(&c.conn, &id)? { Ok(StatusCode::NO_CONTENT) } else { Err(admin(AdminError::NotFound)) }
    })
    .await
}

#[derive(Deserialize)]
struct ForUser {
    user_id: Option<String>,
    name: Option<String>,
}

async fn pairing_code(State(state): State<Shared>, headers: HeaderMap, Json(f): Json<ForUser>) -> ApiResult<Response> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, move |c| {
        let uid = f.user_id.unwrap_or(dev.user_id);
        let user = auth::get_user(&c.conn, &uid)?.filter(|u| !u.disabled).ok_or(admin(AdminError::NotFound))?;
        let code = auth::create_pairing_code(&c.conn, &user.id)?;
        let body = json!({ "code": code, "user_id": user.id, "expires_at": auth::now_ms() + auth::PAIRING_TTL_MS });
        Ok((StatusCode::CREATED, Json(body)).into_response())
    })
    .await
}

async fn create_token(State(state): State<Shared>, headers: HeaderMap, Json(f): Json<ForUser>) -> ApiResult<Response> {
    let dev = authed(&state, &headers).await?;
    owner_only(&dev)?;
    blocking(&state, move |c| {
        let name = f.name.as_deref().map(str::trim).filter(|n| !n.is_empty() && n.len() <= 100).unwrap_or("API token");
        let uid = f.user_id.unwrap_or(dev.user_id);
        let user = auth::get_user(&c.conn, &uid)?.filter(|u| !u.disabled).ok_or(admin(AdminError::NotFound))?;
        Ok((StatusCode::CREATED, Json(auth::create_api_token(&c.conn, &user.id, name)?)).into_response())
    })
    .await
}

// ---------- OpenAPI ----------

fn field_schema(kind: FieldKind) -> Value {
    match kind {
        FieldKind::Text => json!({ "type": ["string", "null"] }),
        FieldKind::Int | FieldKind::Counter => json!({ "type": ["integer", "null"] }),
        FieldKind::Real => json!({ "type": ["number", "null"] }),
        FieldKind::Bool => json!({ "type": "boolean" }),
        FieldKind::Json => json!({}),
    }
}

/// OpenAPI 3.1 document, built from the schema registry plus the fixed admin routes.
pub fn openapi() -> Value {
    let mut schemas = Map::new();
    let mut paths = Map::new();
    let err_ref = json!({ "$ref": "#/components/responses/Error" });
    for (coll, ent) in COLLECTIONS {
        let def = schema::entity(ent).expect("registry");
        let title = def.name.split('_').map(|w| w[..1].to_uppercase() + &w[1..]).collect::<String>();
        let mut props = Map::new();
        props.insert("id".into(), json!({ "type": "string", "format": "uuid", "readOnly": true }));
        for (n, k) in def.fields {
            let mut s = field_schema(*k);
            if !schema::client_may_write(def, n) {
                s["readOnly"] = json!(true);
            }
            if *k == FieldKind::Counter {
                s["description"] = json!(
                    "Counted stock. Setting it is a recount; use POST /items/{id}/adjust for +/- changes that merge with other devices."
                );
            }
            props.insert((*n).into(), s);
        }
        if def.has_specs {
            props.insert(
                "specs".into(),
                json!({ "type": "object", "description": "Typed spec values by key (e.g. capacity_gb: 32). Keys: a-z, 0-9, _.",
                         "additionalProperties": { "type": ["string", "number", "boolean", "null"] } }),
            );
            props.insert(
                "location_path".into(),
                json!({ "type": "array", "items": { "type": "string" }, "readOnly": true }),
            );
        }
        schemas.insert(title.clone(), json!({ "type": "object", "properties": props }));
        let r = json!({ "$ref": format!("#/components/schemas/{title}") });
        let page = json!({ "type": "object", "properties": {
            "data": { "type": "array", "items": r }, "total": { "type": "integer" },
            "limit": { "type": "integer" }, "offset": { "type": "integer" } } });
        let mut list_params = vec![
            json!({ "name": "limit", "in": "query", "schema": { "type": "integer", "default": 100, "maximum": 1000 } }),
            json!({ "name": "offset", "in": "query", "schema": { "type": "integer", "default": 0 } }),
            json!({ "name": "include_deleted", "in": "query", "schema": { "type": "boolean", "default": false } }),
        ];
        if def.name == "item" {
            list_params.push(json!({ "name": "q", "in": "query", "description": "Full-text prefix search (name, make, model, serial, barcode, notes, specs)", "schema": { "type": "string" } }));
        }
        for (n, _) in def
            .fields
            .iter()
            .filter(|(n, _)| n.ends_with("_id") || ["status", "tracking", "kind", "barcode", "serial"].contains(n))
        {
            list_params.push(json!({ "name": n, "in": "query", "description": "Exact match; `null` matches empty", "schema": { "type": "string" } }));
        }
        let writable = def.fields.iter().any(|(n, _)| schema::client_may_write(def, n) && *n != "deleted");
        let mut col = Map::new();
        col.insert("get".into(), json!({ "tags": [coll], "summary": format!("List {coll}"), "parameters": list_params,
            "responses": { "200": { "description": "A page", "content": { "application/json": { "schema": page } } }, "4XX": err_ref } }));
        let mut one = Map::new();
        one.insert("get".into(), json!({ "tags": [coll], "summary": format!("Get one {}", def.name.replace('_', " ")),
            "responses": { "200": { "description": "OK", "content": { "application/json": { "schema": r } } }, "4XX": err_ref } }));
        if def.server_owned {
            one.insert("patch".into(), json!({ "tags": [coll], "summary": "Resolve (set status)", "requestBody": { "content": { "application/json": { "schema": { "type": "object", "properties": { "status": { "type": "string", "enum": ["open", "resolved"] } } } } } },
                "responses": { "200": { "description": "Updated", "content": { "application/json": { "schema": r } } }, "4XX": err_ref } }));
        } else if writable {
            col.insert("post".into(), json!({ "tags": [coll], "summary": format!("Create a {}", def.name.replace('_', " ")),
                "description": "Fields you leave out stay empty. You may pass your own `id` (UUID) to make retries idempotent.",
                "requestBody": { "required": true, "content": { "application/json": { "schema": r } } },
                "responses": { "201": { "description": "Created", "content": { "application/json": { "schema": r } } }, "4XX": err_ref } }));
            one.insert("patch".into(), json!({ "tags": [coll], "summary": "Change fields (null clears one)",
                "requestBody": { "required": true, "content": { "application/json": { "schema": r } } },
                "responses": { "200": { "description": "Updated", "content": { "application/json": { "schema": r } } }, "4XX": err_ref } }));
            one.insert(
                "delete".into(),
                json!({ "tags": [coll], "summary": "Delete (tombstone; restore with PATCH deleted=false)",
                "responses": { "204": { "description": "Deleted" }, "4XX": err_ref } }),
            );
        }
        let idp = json!([{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }]);
        one.insert("parameters".into(), idp);
        paths.insert(format!("/api/v1/{coll}"), Value::Object(col));
        paths.insert(format!("/api/v1/{coll}/{{id}}"), Value::Object(one));
    }
    let user = json!({ "$ref": "#/components/schemas/User" });
    let item = json!({ "$ref": "#/components/schemas/Item" });
    let owner = "Owner role only.";
    let fixed = json!({
        "/api/v1/items/{id}/adjust": { "post": { "tags": ["items"], "summary": "Add to or take from counted stock",
            "description": "A delta merges with concurrent changes from other devices (two people taking one each = -2).",
            "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
            "requestBody": { "required": true, "content": { "application/json": { "schema": { "type": "object", "required": ["delta"], "properties": { "delta": { "type": "integer", "example": -1 } } } } } },
            "responses": { "200": { "description": "Updated item", "content": { "application/json": { "schema": item } } }, "4XX": err_ref } } },
        "/api/v1/me": { "get": { "tags": ["account"], "summary": "Who this token belongs to",
            "responses": { "200": { "description": "OK", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Me" } } } }, "4XX": err_ref } } },
        "/api/v1/server": { "get": { "tags": ["account"], "summary": "Server version and the last update check",
            "description": "`update` is null when automatic updates have not run (e.g. Docker).",
            "responses": { "200": { "description": "OK", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Server" } } } }, "4XX": err_ref } } },
        "/api/v1/users": {
            "get": { "tags": ["account"], "summary": "List users", "description": owner,
                "responses": { "200": { "description": "OK", "content": { "application/json": { "schema": { "type": "object", "properties": { "data": { "type": "array", "items": user } } } } } }, "4XX": err_ref } },
            "post": { "tags": ["account"], "summary": "Add a user", "description": owner,
                "requestBody": { "required": true, "content": { "application/json": { "schema": { "type": "object", "required": ["name"], "properties": { "name": { "type": "string" }, "role": { "$ref": "#/components/schemas/Role" } } } } } },
                "responses": { "201": { "description": "Created", "content": { "application/json": { "schema": user } } }, "4XX": err_ref } } },
        "/api/v1/users/{id}": { "patch": { "tags": ["account"], "summary": "Rename, change role, disable or enable a user",
            "description": "Owner role only. The last active owner cannot be demoted or disabled.",
            "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
            "requestBody": { "required": true, "content": { "application/json": { "schema": { "type": "object", "properties": { "name": { "type": "string" }, "role": { "$ref": "#/components/schemas/Role" }, "disabled": { "type": "boolean" } } } } } },
            "responses": { "200": { "description": "Updated", "content": { "application/json": { "schema": user } } }, "4XX": err_ref } } },
        "/api/v1/devices": { "get": { "tags": ["account"], "summary": "List paired devices and API tokens", "description": owner,
            "responses": { "200": { "description": "OK", "content": { "application/json": { "schema": { "type": "object", "properties": { "data": { "type": "array", "items": { "$ref": "#/components/schemas/Device" } } } } } } }, "4XX": err_ref } } },
        "/api/v1/devices/{id}/revoke": { "post": { "tags": ["account"], "summary": "Revoke a device or token", "description": owner,
            "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string" } }],
            "responses": { "204": { "description": "Revoked" }, "4XX": err_ref } } },
        "/api/v1/pairing-codes": { "post": { "tags": ["account"], "summary": "One-time pairing code (10 min) for a user's new device", "description": owner,
            "requestBody": { "content": { "application/json": { "schema": { "type": "object", "properties": { "user_id": { "type": "string", "description": "Default: yourself" } } } } } },
            "responses": { "201": { "description": "Created", "content": { "application/json": { "schema": { "type": "object", "properties": { "code": { "type": "string" }, "user_id": { "type": "string" }, "expires_at": { "type": "integer" } } } } } }, "4XX": err_ref } } },
        "/api/v1/tokens": { "post": { "tags": ["account"], "summary": "Create an API token (shown once)", "description": owner,
            "requestBody": { "content": { "application/json": { "schema": { "type": "object", "properties": { "name": { "type": "string", "example": "Home Assistant" }, "user_id": { "type": "string" } } } } } },
            "responses": { "201": { "description": "Created", "content": { "application/json": { "schema": { "type": "object", "properties": { "token": { "type": "string" }, "device_id": { "type": "string" }, "user_id": { "type": "string" } } } } } }, "4XX": err_ref } } },
        "/api/v1/sync/push": { "post": { "tags": ["sync"], "summary": "Push ops (used by the apps; see docs/sync-protocol.md)", "responses": { "200": { "description": "Per-op results" } } } },
        "/api/v1/sync/pull": { "get": { "tags": ["sync"], "summary": "Pull ops after a cursor (used by the apps)", "responses": { "200": { "description": "Ops" } } } },
        "/api/v1/blobs/{sha256}": {
            "parameters": [{ "name": "sha256", "in": "path", "required": true, "schema": { "type": "string", "pattern": "^[0-9a-f]{64}$" } }],
            "get": { "tags": ["files"], "summary": "Download a photo/receipt by content hash (from attachments.sha256)", "responses": { "200": { "description": "Bytes" }, "4XX": err_ref } },
            "put": { "tags": ["files"], "summary": "Upload bytes; the path must be their sha256", "requestBody": { "content": { "application/octet-stream": {} } }, "responses": { "201": { "description": "Stored" }, "200": { "description": "Already stored" }, "4XX": err_ref } } },
    });
    for (k, v) in fixed.as_object().expect("object") {
        paths.insert(k.clone(), v.clone());
    }
    schemas.insert("Role".into(), json!({ "type": "string", "enum": auth::ROLES, "description": "owner: everything incl. users; editor: change data; viewer: read only" }));
    schemas.insert("User".into(), json!({ "type": "object", "properties": { "id": { "type": "string" }, "name": { "type": "string" }, "role": { "$ref": "#/components/schemas/Role" }, "disabled": { "type": "boolean" }, "created_at": { "type": "integer" } } }));
    schemas.insert("Device".into(), json!({ "type": "object", "properties": { "id": { "type": "string" }, "user_id": { "type": "string" }, "user_name": { "type": "string" }, "name": { "type": "string" }, "created_at": { "type": "integer" }, "last_seen_at": { "type": ["integer", "null"] }, "revoked": { "type": "boolean" } } }));
    schemas.insert("Me".into(), json!({ "type": "object", "properties": { "device_id": { "type": "string" }, "device_name": { "type": "string" }, "user_id": { "type": "string" }, "user_name": { "type": "string" }, "role": { "$ref": "#/components/schemas/Role" } } }));
    schemas.insert("Server".into(), json!({ "type": "object", "properties": { "version": { "type": "string" }, "update": { "type": ["object", "null"], "properties": {
        "checked_at": { "type": "integer" }, "mode": { "type": "string", "enum": ["yes", "check", "no"] },
        "result": { "type": "string", "enum": ["current", "available", "updated", "rolled_back", "error"] },
        "available": { "type": ["string", "null"] }, "message": { "type": "string" },
        "last_update": { "type": ["object", "null"], "properties": { "from": { "type": "string" }, "to": { "type": "string" }, "at": { "type": "integer" } } } } } } }));
    schemas.insert("Error".into(), json!({ "type": "object", "properties": { "error": { "type": "string" } } }));
    json!({
        "openapi": "3.1.0",
        "info": { "title": "Partslab API", "version": env!("CARGO_PKG_VERSION"),
            "description": "Self-hosted inventory API. Authenticate with `Authorization: Bearer <token>` (create one with `partslabd token create` or POST /api/v1/tokens). Changes made here sync to every device like app edits." },
        "servers": [{ "url": "/" }],
        "security": [{ "bearer": [] }],
        "paths": paths,
        "components": {
            "securitySchemes": { "bearer": { "type": "http", "scheme": "bearer" } },
            "schemas": schemas,
            "responses": { "Error": { "description": "Error", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Error" } } } } },
        },
    })
}
