//! partslabd: HTTP layer over partslab-core. Single binary, SQLite (WAL), no cloud deps.

pub mod auth;
pub mod backup;
pub mod rest;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use partslab_core::op::{PullResponse, PushRequest, PushResponse};
use partslab_core::server::ServerCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub struct AppState {
    pub core: Mutex<ServerCore>,
    pub data_dir: PathBuf,
    /// Written by `partslab-update` (.deb installs); absent elsewhere.
    pub update_status: PathBuf,
}

pub type Shared = Arc<AppState>;

pub const MAX_BLOB_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug)]
pub struct ApiError(pub StatusCode, pub String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<partslab_core::CoreError> for ApiError {
    fn from(e: partslab_core::CoreError) -> Self {
        tracing::error!("core error: {e}");
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, "internal error".into())
    }
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

/// Run blocking SQLite work off the async runtime.
pub(crate) async fn blocking<T: Send + 'static>(
    state: &Shared,
    f: impl FnOnce(&mut ServerCore) -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let mut core = state.core.lock().map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "poisoned".into()))?;
        f(&mut core)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

pub fn router(state: Shared, web_dir: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/api/v1/pair", post(pair))
        .route("/api/v1/sync/push", post(push))
        .route("/api/v1/sync/pull", get(pull))
        .route("/api/v1/blobs/{sha256}", put(put_blob).get(get_blob))
        .merge(rest::routes())
        .layer(DefaultBodyLimit::max(MAX_BLOB_BYTES))
        // The desktop app (and scripts in a browser) call from another origin. Auth is a bearer
        // token, never a cookie, so allowing any origin exposes nothing a page could ride on.
        .layer(
            tower_http::cors::CorsLayer::new()
                .allow_origin(tower_http::cors::Any)
                .allow_methods(tower_http::cors::Any)
                .allow_headers([axum::http::header::AUTHORIZATION, axum::http::header::CONTENT_TYPE])
                .max_age(std::time::Duration::from_secs(3600)),
        )
        .layer(tower_http::trace::TraceLayer::new_for_http())
        .with_state(state);
    match web_dir {
        // Serve the built PWA from the same origin (tailscale serve fronts it with HTTPS).
        Some(dir) if dir.is_dir() => api.fallback_service(
            tower_http::services::ServeDir::new(&dir)
                .fallback(tower_http::services::ServeFile::new(dir.join("index.html"))),
        ),
        _ => api,
    }
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    device_name: String,
    /// Offline-first devices create their id (UUID) on first launch and may already have
    /// queued ops stamped with it; pairing binds the token to that id.
    #[serde(default)]
    device_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct PairResponse {
    pub device_id: String,
    pub user_id: String,
    pub token: String,
}

async fn pair(State(state): State<Shared>, Json(req): Json<PairRequest>) -> ApiResult<Json<PairResponse>> {
    blocking(&state, move |core| {
        let name = req.device_name.trim();
        if name.is_empty() || name.len() > 100 {
            return Err(ApiError(StatusCode::BAD_REQUEST, "device_name required".into()));
        }
        if let Some(id) = &req.device_id {
            let valid = uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == *id);
            if !valid {
                return Err(ApiError(StatusCode::BAD_REQUEST, "device_id must be a lowercase hyphenated UUID".into()));
            }
            if auth::device_exists(&core.conn, id)? {
                return Err(ApiError(StatusCode::CONFLICT, "device_id already paired".into()));
            }
        }
        auth::redeem_pairing_code(&core.conn, &req.code, name, req.device_id.as_deref())?
            .map(Json)
            .ok_or(ApiError(StatusCode::UNAUTHORIZED, "invalid or expired pairing code".into()))
    })
    .await
}

async fn push(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(req): Json<PushRequest>,
) -> ApiResult<Json<PushResponse>> {
    let token = auth::bearer(&headers)?;
    if req.ops.len() > 5000 {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "max 5000 ops per push".into()));
    }
    blocking(&state, move |core| {
        let dev = auth::authenticate(&core.conn, &token)?;
        if !dev.can_write() {
            return Err(ApiError(StatusCode::FORBIDDEN, "read-only user".into()));
        }
        Ok(Json(core.push(&dev.device_id, Some(&dev.user_id), &req.ops)?))
    })
    .await
}

#[derive(Deserialize)]
struct PullQuery {
    #[serde(default)]
    after: i64,
    limit: Option<usize>,
}

async fn pull(
    State(state): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<PullQuery>,
) -> ApiResult<Json<PullResponse>> {
    let token = auth::bearer(&headers)?;
    blocking(&state, move |core| {
        let dev = auth::authenticate(&core.conn, &token)?;
        let resp = core.pull(q.after, q.limit.unwrap_or(1000))?;
        core.conn
            .execute("UPDATE devices SET last_cursor = ?1 WHERE id = ?2", rusqlite::params![q.after, dev.device_id])
            .map_err(partslab_core::CoreError::from)?;
        Ok(Json(resp))
    })
    .await
}

fn blob_path(state: &AppState, sha: &str) -> ApiResult<PathBuf> {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "blob key must be lowercase sha256 hex".into()));
    }
    Ok(state.data_dir.join("blobs").join(&sha[..2]).join(sha))
}

async fn put_blob(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(sha): Path<String>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let token = auth::bearer(&headers)?;
    blocking(&state, move |core| auth::authenticate(&core.conn, &token).map(|_| ())).await?;
    let path = blob_path(&state, &sha)?;
    if auth::sha256_hex(&body) != sha {
        return Err(ApiError(StatusCode::BAD_REQUEST, "sha256 mismatch".into()));
    }
    if tokio::fs::try_exists(&path).await.unwrap_or(false) {
        return Ok(StatusCode::OK);
    }
    let io = |e: std::io::Error| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    tokio::fs::create_dir_all(path.parent().unwrap()).await.map_err(io)?;
    let tmp = path.with_extension("part");
    tokio::fs::write(&tmp, &body).await.map_err(io)?;
    tokio::fs::rename(&tmp, &path).await.map_err(io)?;
    Ok(StatusCode::CREATED)
}

async fn get_blob(State(state): State<Shared>, headers: HeaderMap, Path(sha): Path<String>) -> ApiResult<Response> {
    let token = auth::bearer(&headers)?;
    blocking(&state, move |core| auth::authenticate(&core.conn, &token).map(|_| ())).await?;
    let path = blob_path(&state, &sha)?;
    match tokio::fs::read(&path).await {
        Ok(bytes) => Ok(([("cache-control", "private, max-age=31536000, immutable")], bytes).into_response()),
        Err(_) => Err(ApiError(StatusCode::NOT_FOUND, "no such blob".into())),
    }
}
