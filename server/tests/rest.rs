//! REST API + roles: CRUD through the API becomes ordinary synced ops; viewers are read-only;
//! only owners manage users; the OpenAPI document covers every route.
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use partslab_core::op::{PullResponse, PushRequest, PushResponse};
use partslab_core::{client::Replica, server::ServerCore, sync, system_wall_clock};
use partslab_server::{AppState, auth, rest, router};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

fn app() -> (Router, Arc<AppState>) {
    let core = ServerCore::open(Connection::open_in_memory().unwrap(), system_wall_clock()).unwrap();
    let dir = std::env::temp_dir().join(format!("partslab-rest-{}", partslab_core::new_id()));
    let state = Arc::new(AppState { core: Mutex::new(core), update_status: dir.join("update.json"), data_dir: dir });
    (router(state.clone(), None), state)
}

async fn call(app: &Router, method: &str, uri: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(uri).header("authorization", format!("Bearer {token}"));
    if body.is_some() {
        req = req.header("content-type", "application/json");
    }
    let body = body.map(|b| Body::from(b.to_string())).unwrap_or_else(Body::empty);
    let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Owner token (API token for the first owner).
fn owner_token(state: &AppState) -> String {
    let core = state.core.lock().unwrap();
    let uid = auth::ensure_owner(&core.conn, "Roben").unwrap();
    auth::create_api_token(&core.conn, &uid, "test").unwrap().token
}

#[tokio::test]
async fn crud_through_the_api_syncs_to_devices() {
    let (app, state) = app();
    let t = owner_token(&state);

    let (s, garage) =
        call(&app, "POST", "/api/v1/locations", &t, Some(json!({ "name": "Garage", "kind": "room" }))).await;
    assert_eq!(s, StatusCode::CREATED, "{garage}");
    let gid = garage["id"].as_str().unwrap().to_string();
    let (s, item) = call(
        &app,
        "POST",
        "/api/v1/items",
        &t,
        Some(json!({ "name": "M3 screws", "tracking": "stock", "qty": 20, "location_id": gid, "specs": { "length_mm": 8 } })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{item}");
    let id = item["id"].as_str().unwrap().to_string();
    assert_eq!(item["qty"], 20);
    assert_eq!(item["specs"]["length_mm"], 8);
    assert_eq!(item["location_path"], json!(["Garage"]));

    let (s, after) = call(&app, "POST", &format!("/api/v1/items/{id}/adjust"), &t, Some(json!({ "delta": -3 }))).await;
    assert_eq!((s, after["qty"].clone()), (StatusCode::OK, json!(17)));
    let (s, after) = call(
        &app,
        "PATCH",
        &format!("/api/v1/items/{id}"),
        &t,
        Some(json!({ "notes": "box 2", "specs": { "length_mm": null } })),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(after["notes"], "box 2");
    assert_eq!(after["specs"], json!({}));

    let (_, page) = call(&app, "GET", "/api/v1/items?q=scre", &t, None).await;
    assert_eq!(page["total"], 1);
    let (_, page) = call(&app, "GET", &format!("/api/v1/items?location_id={gid}&tracking=stock"), &t, None).await;
    assert_eq!(page["total"], 1);
    let (s, _) = call(&app, "GET", "/api/v1/items?evil=1", &t, None).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // A phone replica pulls the API's changes like any other device's.
    struct Direct<'a>(&'a mut ServerCore);
    impl sync::Transport for Direct<'_> {
        fn push(&mut self, req: &PushRequest) -> partslab_core::Result<PushResponse> {
            self.0.push("phone", None, &req.ops)
        }
        fn pull(&mut self, after: i64, limit: usize) -> partslab_core::Result<PullResponse> {
            self.0.pull(after, limit)
        }
    }
    let mut phone = Replica::open(Connection::open_in_memory().unwrap(), "phone", system_wall_clock()).unwrap();
    {
        let mut core = state.core.lock().unwrap();
        sync::sync_once(&mut phone, &mut Direct(&mut core)).unwrap();
    }
    let (qty, notes): (i64, String) = phone
        .conn
        .query_row("SELECT qty, notes FROM items WHERE id = ?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!((qty, notes.as_str()), (17, "box 2"));

    let (s, _) = call(&app, "DELETE", &format!("/api/v1/items/{id}"), &t, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (_, page) = call(&app, "GET", "/api/v1/items", &t, None).await;
    assert_eq!(page["total"], 0);
    let (_, page) = call(&app, "GET", "/api/v1/items?include_deleted=true", &t, None).await;
    assert_eq!(page["total"], 1);

    // Validation happens before anything is written.
    let (s, e) = call(&app, "POST", "/api/v1/items", &t, Some(json!({ "name": "x", "qty": "lots" }))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{e}");
    let (s, _) = call(&app, "POST", "/api/v1/items", &t, Some(json!({ "name": "x", "bogus": 1 }))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call(&app, "POST", "/api/v1/conflicts", &t, Some(json!({ "field": "x" }))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call(&app, "GET", "/api/v1/nope", &t, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, page) = call(&app, "GET", "/api/v1/items?include_deleted=true", &t, None).await;
    assert_eq!(page["total"], 1, "rejected creates must not leave partial rows");
}

#[tokio::test]
async fn roles_users_and_tokens() {
    let (app, state) = app();
    let owner = owner_token(&state);

    let (s, kim) = call(&app, "POST", "/api/v1/users", &owner, Some(json!({ "name": "Kim", "role": "viewer" }))).await;
    assert_eq!(s, StatusCode::CREATED);
    let kim_id = kim["id"].as_str().unwrap().to_string();
    let (s, _) = call(&app, "POST", "/api/v1/users", &owner, Some(json!({ "name": "kim" }))).await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, tok) =
        call(&app, "POST", "/api/v1/tokens", &owner, Some(json!({ "user_id": kim_id, "name": "Kim's script" }))).await;
    assert_eq!(s, StatusCode::CREATED);
    let viewer = tok["token"].as_str().unwrap().to_string();

    let (_, me) = call(&app, "GET", "/api/v1/me", &viewer, None).await;
    assert_eq!((me["user_name"].as_str(), me["role"].as_str()), (Some("Kim"), Some("viewer")));
    let (s, _) = call(&app, "GET", "/api/v1/items", &viewer, None).await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = call(&app, "POST", "/api/v1/items", &viewer, Some(json!({ "name": "nope" }))).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = call(&app, "GET", "/api/v1/users", &viewer, None).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Promote to editor: can write, still can't manage users.
    let (s, _) =
        call(&app, "PATCH", &format!("/api/v1/users/{kim_id}"), &owner, Some(json!({ "role": "editor" }))).await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = call(&app, "POST", "/api/v1/items", &viewer, Some(json!({ "name": "Kim's drill" }))).await;
    assert_eq!(s, StatusCode::CREATED);
    let (s, _) = call(&app, "POST", "/api/v1/pairing-codes", &viewer, Some(json!({}))).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, code) = call(&app, "POST", "/api/v1/pairing-codes", &owner, Some(json!({ "user_id": kim_id }))).await;
    assert_eq!(s, StatusCode::CREATED);
    assert!(code["code"].as_str().unwrap().len() >= 10);

    // The last owner can't lock everyone out.
    let (_, users) = call(&app, "GET", "/api/v1/users", &owner, None).await;
    let owner_id = users["data"].as_array().unwrap().iter().find(|u| u["role"] == "owner").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (s, _) =
        call(&app, "PATCH", &format!("/api/v1/users/{owner_id}"), &owner, Some(json!({ "role": "editor" }))).await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, _) =
        call(&app, "PATCH", &format!("/api/v1/users/{owner_id}"), &owner, Some(json!({ "disabled": true }))).await;
    assert_eq!(s, StatusCode::CONFLICT);

    // Disabling a user or revoking a device cuts its tokens off immediately.
    let (_, devs) = call(&app, "GET", "/api/v1/devices", &owner, None).await;
    let kim_dev = devs["data"].as_array().unwrap().iter().find(|d| d["user_name"] == "Kim").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (s, _) = call(&app, "POST", &format!("/api/v1/devices/{kim_dev}/revoke"), &owner, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = call(&app, "GET", "/api/v1/items", &viewer, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn server_info_reports_the_version_and_last_update_check() {
    let (app, state) = app();
    let t = owner_token(&state);
    let (s, _) = call(&app, "GET", "/api/v1/server", "nope", None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    // Docker, or a .deb before its first check: no status file.
    let (s, v) = call(&app, "GET", "/api/v1/server", &t, None).await;
    assert_eq!((s, v), (StatusCode::OK, json!({ "version": env!("CARGO_PKG_VERSION"), "update": null })));
    std::fs::create_dir_all(&state.data_dir).unwrap();
    std::fs::write(&state.update_status, r#"{"result":"available","available":"9.0.0-1"}"#).unwrap();
    let (_, v) = call(&app, "GET", "/api/v1/server", &t, None).await;
    assert_eq!(v["update"]["available"], "9.0.0-1");
    std::fs::remove_dir_all(&state.data_dir).unwrap();
}

#[tokio::test]
async fn openapi_covers_every_route_and_docs_are_served() {
    let (app, state) = app();
    let t = owner_token(&state);
    let spec = rest::openapi();
    assert_eq!(spec["openapi"], "3.1.0");
    let paths = spec["paths"].as_object().unwrap();
    for (coll, _) in rest::COLLECTIONS {
        assert!(paths.contains_key(&format!("/api/v1/{coll}")), "{coll}");
        assert!(paths.contains_key(&format!("/api/v1/{coll}/{{id}}")), "{coll}");
    }
    for p in [
        "/api/v1/me",
        "/api/v1/server",
        "/api/v1/users",
        "/api/v1/users/{id}",
        "/api/v1/devices",
        "/api/v1/devices/{id}/revoke",
        "/api/v1/pairing-codes",
        "/api/v1/tokens",
        "/api/v1/items/{id}/adjust",
        "/api/v1/sync/push",
        "/api/v1/sync/pull",
        "/api/v1/blobs/{sha256}",
    ] {
        assert!(paths.contains_key(p), "{p} missing from OpenAPI");
    }
    // Every $ref resolves.
    let text = spec.to_string();
    for r in text.split("\"#/components/").skip(1) {
        let r = r.split('"').next().unwrap();
        let mut parts = r.split('/');
        let (kind, name) = (parts.next().unwrap(), parts.next().unwrap());
        assert!(spec["components"][kind][name].is_object(), "dangling $ref {r}");
    }
    let (s, served) = call(&app, "GET", "/api/v1/openapi.json", &t, None).await;
    assert_eq!((s, served), (StatusCode::OK, spec));
    let resp = app.clone().oneshot(Request::get("/api/docs").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn cors_preflight_for_the_desktop_app() {
    let (app, _) = app();
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/api/v1/sync/pull")
        .header("origin", "tauri://localhost")
        .header("access-control-request-method", "GET")
        .header("access-control-request-headers", "authorization")
        .body(Body::empty())
        .unwrap();
    let resp = app.oneshot(req).await.unwrap();
    assert!(resp.status().is_success());
    assert_eq!(resp.headers()["access-control-allow-origin"], "*");
    assert!(resp.headers()["access-control-allow-headers"].to_str().unwrap().contains("authorization"));
}
