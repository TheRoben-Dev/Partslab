use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use partslab_core::{client::Replica, op::*, server::ServerCore, system_wall_clock};
use partslab_server::{AppState, PairResponse, auth, router};
use rusqlite::Connection;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

fn app() -> (Router, Arc<AppState>, tempdir::Dir) {
    let dir = tempdir::Dir::new();
    let core = ServerCore::open(Connection::open_in_memory().unwrap(), system_wall_clock()).unwrap();
    let state = Arc::new(AppState {
        core: Mutex::new(core),
        update_status: dir.0.join("update.json"),
        data_dir: dir.0.clone(),
    });
    (router(state.clone(), None), state, dir)
}

mod tempdir {
    pub struct Dir(pub std::path::PathBuf);
    impl Dir {
        pub fn new() -> Dir {
            let p = std::env::temp_dir().join(format!("partslab-test-{}", partslab_core::new_id()));
            std::fs::create_dir_all(&p).unwrap();
            Dir(p)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

async fn call(
    app: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Vec<u8>>,
    json_body: bool,
) -> (StatusCode, Vec<u8>) {
    let mut req = Request::builder().method(method).uri(uri);
    if let Some(t) = token {
        req = req.header("authorization", format!("Bearer {t}"));
    }
    if json_body {
        req = req.header("content-type", "application/json");
    }
    let resp = app.clone().oneshot(req.body(body.map(Body::from).unwrap_or_else(Body::empty)).unwrap()).await.unwrap();
    let status = resp.status();
    (status, resp.into_body().collect().await.unwrap().to_bytes().to_vec())
}

async fn pair(app: &Router, state: &AppState, name: &str) -> PairResponse {
    let code = {
        let core = state.core.lock().unwrap();
        let uid = auth::ensure_owner(&core.conn, "owner").unwrap();
        auth::create_pairing_code(&core.conn, &uid).unwrap()
    };
    let body = serde_json::to_vec(&json!({ "code": code.to_lowercase(), "device_name": name })).unwrap();
    let (s, b) = call(app, "POST", "/api/v1/pair", None, Some(body.clone()), true).await;
    assert_eq!(s, StatusCode::OK);
    let (s2, _) = call(app, "POST", "/api/v1/pair", None, Some(body), true).await;
    assert_eq!(s2, StatusCode::UNAUTHORIZED, "pairing codes are single use");
    serde_json::from_slice(&b).unwrap()
}

#[tokio::test]
async fn pair_push_pull_roundtrip_between_two_devices() {
    let (app, state, _dir) = app();
    let phone = pair(&app, &state, "Phone").await;
    let desk = pair(&app, &state, "Desktop").await;

    let mut r = Replica::open(Connection::open_in_memory().unwrap(), &phone.device_id, system_wall_clock()).unwrap();
    let id = r.create("item", &[("name", json!("RTX 3070")), ("spec.vram_gb", json!(8))]).unwrap();
    r.delta("item", &id, "qty", 1).unwrap();
    let push = serde_json::to_vec(&PushRequest { ops: r.pending(100).unwrap() }).unwrap();

    let (s, _) = call(&app, "POST", "/api/v1/sync/push", None, Some(push.clone()), true).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    // The desktop's token cannot push the phone's ops.
    let (s, b) = call(&app, "POST", "/api/v1/sync/push", Some(&desk.token), Some(push.clone()), true).await;
    assert_eq!(s, StatusCode::OK);
    let resp: PushResponse = serde_json::from_slice(&b).unwrap();
    assert!(resp.results.iter().all(|r| matches!(r.status, OpStatus::Rejected { .. })));
    let (s, b) = call(&app, "POST", "/api/v1/sync/push", Some(&phone.token), Some(push), true).await;
    assert_eq!(s, StatusCode::OK);
    let resp: PushResponse = serde_json::from_slice(&b).unwrap();
    assert!(resp.results.iter().all(|r| matches!(r.status, OpStatus::Accepted { .. })), "{b:?}");

    let (s, b) = call(&app, "GET", "/api/v1/sync/pull?after=0", Some(&desk.token), None, false).await;
    assert_eq!(s, StatusCode::OK);
    let pulled: PullResponse = serde_json::from_slice(&b).unwrap();
    assert_eq!(pulled.ops.len(), 3);
    let mut d = Replica::open(Connection::open_in_memory().unwrap(), &desk.device_id, system_wall_clock()).unwrap();
    d.apply_remote(&pulled).unwrap();
    let (name, qty): (String, i64) =
        d.conn.query_row("SELECT name, qty FROM items WHERE id = ?1", [&id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((name.as_str(), qty), ("RTX 3070", 1));
}

#[tokio::test]
async fn pairing_binds_a_client_generated_device_id() {
    let (app, state, _dir) = app();
    let code = {
        let core = state.core.lock().unwrap();
        let uid = auth::ensure_owner(&core.conn, "owner").unwrap();
        auth::create_pairing_code(&core.conn, &uid).unwrap()
    };
    let my_id = partslab_core::new_id();
    let body = |code: &str, id: &str| {
        serde_json::to_vec(&json!({ "code": code, "device_name": "PWA", "device_id": id })).unwrap()
    };
    let (s, _) = call(&app, "POST", "/api/v1/pair", None, Some(body(&code, "not-a-uuid")), true).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, b) = call(&app, "POST", "/api/v1/pair", None, Some(body(&code, &my_id)), true).await;
    assert_eq!(s, StatusCode::OK);
    let resp: PairResponse = serde_json::from_slice(&b).unwrap();
    assert_eq!(resp.device_id, my_id);
    let code2 = {
        let core = state.core.lock().unwrap();
        auth::create_pairing_code(&core.conn, &resp.user_id).unwrap()
    };
    let (s, _) = call(&app, "POST", "/api/v1/pair", None, Some(body(&code2, &my_id)), true).await;
    assert_eq!(s, StatusCode::CONFLICT, "cannot hijack an existing device id");
}

#[tokio::test]
async fn blobs_are_content_addressed_and_authenticated() {
    let (app, state, _dir) = app();
    let dev = pair(&app, &state, "Phone").await;
    let data = b"fake jpeg bytes".to_vec();
    let sha = auth::sha256_hex(&data);
    let uri = format!("/api/v1/blobs/{sha}");
    assert_eq!(call(&app, "PUT", &uri, None, Some(data.clone()), false).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        call(&app, "PUT", &uri, Some(&dev.token), Some(b"tampered".to_vec()), false).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(call(&app, "PUT", &uri, Some(&dev.token), Some(data.clone()), false).await.0, StatusCode::CREATED);
    assert_eq!(call(&app, "PUT", &uri, Some(&dev.token), Some(data.clone()), false).await.0, StatusCode::OK);
    let (s, got) = call(&app, "GET", &uri, Some(&dev.token), None, false).await;
    assert_eq!((s, got), (StatusCode::OK, data));
    assert_eq!(
        call(&app, "GET", "/api/v1/blobs/..%2F..%2Fetc%2Fpasswd", Some(&dev.token), None, false).await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn backup_produces_restorable_copy() {
    let (app, state, dir) = app();
    let dev = pair(&app, &state, "Phone").await;
    let data = b"receipt.pdf".to_vec();
    let sha = auth::sha256_hex(&data);
    call(&app, "PUT", &format!("/api/v1/blobs/{sha}"), Some(&dev.token), Some(data), false).await;
    let out = dir.0.join("backup");
    let core = state.core.lock().unwrap();
    let stats = partslab_server::backup::run(&core.conn, &dir.0, &out).unwrap();
    assert_eq!(stats.blobs_copied, 1);
    let restored = Connection::open(out.join("partslab.db")).unwrap();
    let n: i64 = restored.query_row("SELECT count(*) FROM devices", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    assert!(out.join("blobs").join(&sha[..2]).join(&sha).exists());
}
