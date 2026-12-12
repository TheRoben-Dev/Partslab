//! The `partslab:` app protocol: the UI worker's database file and photo blobs on disk.
//!
//!   GET/PUT /db             the SQLite database (written atomically: temp file, fsync, rename)
//!   GET     /blobs          newline-separated sha256 list
//!   GET/PUT /blob/<sha256>  one blob (content-addressed; the hash is checked on write)
//!
//! Files live in the OS app data folder, e.g. ~/.local/share/dev.partslab.desktop on Linux,
//! %APPDATA%\dev.partslab.desktop on Windows, ~/Library/Application Support/… on macOS.

use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::http::{Request, Response, StatusCode, header};

pub const DB_FILE: &str = "partslab.db";
const MAX_BODY: usize = 512 * 1024 * 1024;

fn reply(status: StatusCode, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        // The page origin (tauri://localhost) differs from partslab://localhost.
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, PUT, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "content-type")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(body)
        .expect("valid response")
}

fn text(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    reply(status, msg.as_bytes().to_vec())
}

fn valid_sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Replace `path` atomically, so a crash or power cut leaves either the old or the new file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp{}-{n}", std::process::id()));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

pub fn handle(dir: &Path, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    match serve(dir, req) {
        Ok(r) => r,
        Err(e) => text(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

fn serve(dir: &Path, req: &Request<Vec<u8>>) -> std::io::Result<Response<Vec<u8>>> {
    let method = req.method().as_str();
    if method == "OPTIONS" {
        return Ok(reply(StatusCode::NO_CONTENT, vec![]));
    }
    let path = req.uri().path().trim_start_matches('/');
    let blobs: PathBuf = dir.join("blobs");
    Ok(match (method, path) {
        ("GET", "db") => match fs::read(dir.join(DB_FILE)) {
            Ok(b) => reply(StatusCode::OK, b),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => text(StatusCode::NOT_FOUND, "no database yet"),
            Err(e) => return Err(e),
        },
        ("PUT", "db") => {
            let body = req.body();
            // An SQLite file always starts with this header; refuse anything else.
            if body.len() > MAX_BODY || !body.starts_with(b"SQLite format 3\0") {
                return Ok(text(StatusCode::BAD_REQUEST, "not an SQLite database"));
            }
            fs::create_dir_all(dir)?;
            write_atomic(&dir.join(DB_FILE), body)?;
            text(StatusCode::OK, "saved")
        }
        ("GET", "blobs") => {
            let mut names = Vec::new();
            if let Ok(rd) = fs::read_dir(&blobs) {
                for e in rd.flatten() {
                    if let Some(n) = e.file_name().to_str().filter(|n| valid_sha(n)) {
                        names.push(n.to_string());
                    }
                }
            }
            reply(StatusCode::OK, names.join("\n").into_bytes())
        }
        (m, p) if p.starts_with("blob/") => {
            let sha = &p[5..];
            if !valid_sha(sha) {
                return Ok(text(StatusCode::BAD_REQUEST, "bad blob id"));
            }
            match m {
                "GET" => match fs::read(blobs.join(sha)) {
                    Ok(b) => reply(StatusCode::OK, b),
                    Err(_) => text(StatusCode::NOT_FOUND, "no such blob"),
                },
                "PUT" => {
                    let body = req.body();
                    let hex: String = Sha256::digest(body).iter().map(|b| format!("{b:02x}")).collect();
                    if hex != sha {
                        return Ok(text(StatusCode::BAD_REQUEST, "sha256 mismatch"));
                    }
                    fs::create_dir_all(&blobs)?;
                    write_atomic(&blobs.join(sha), body)?;
                    text(StatusCode::OK, "saved")
                }
                _ => text(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"),
            }
        }
        _ => text(StatusCode::NOT_FOUND, "not found"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(method: &str, uri: &str, body: &[u8]) -> Request<Vec<u8>> {
        Request::builder().method(method).uri(uri).body(body.to_vec()).unwrap()
    }

    #[test]
    fn db_and_blobs_round_trip() {
        let dir = std::env::temp_dir().join(format!("partslab-desktop-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(handle(&dir, &req("GET", "partslab://localhost/db", b"")).status(), StatusCode::NOT_FOUND);
        assert_eq!(handle(&dir, &req("PUT", "partslab://localhost/db", b"junk")).status(), StatusCode::BAD_REQUEST);
        let db = b"SQLite format 3\0rest-of-file";
        assert_eq!(handle(&dir, &req("PUT", "partslab://localhost/db", db)).status(), StatusCode::OK);
        assert_eq!(handle(&dir, &req("GET", "partslab://localhost/db", b"")).body(), db);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "no temp files left behind");

        let bytes = b"photo";
        let sha: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
        let bad = "0".repeat(64);
        assert_eq!(
            handle(&dir, &req("PUT", &format!("partslab://localhost/blob/{bad}"), bytes)).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            handle(&dir, &req("PUT", "partslab://localhost/blob/../../etc", bytes)).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            handle(&dir, &req("PUT", &format!("partslab://localhost/blob/{sha}"), bytes)).status(),
            StatusCode::OK
        );
        assert_eq!(handle(&dir, &req("GET", &format!("http://partslab.localhost/blob/{sha}"), b"")).body(), bytes);
        assert_eq!(handle(&dir, &req("GET", "partslab://localhost/blobs", b"")).body(), sha.as_bytes());
        let pre = handle(&dir, &req("OPTIONS", "partslab://localhost/db", b""));
        assert_eq!(pre.headers()["access-control-allow-origin"], "*");
        let _ = fs::remove_dir_all(&dir);
    }
}
