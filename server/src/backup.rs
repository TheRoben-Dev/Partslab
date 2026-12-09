//! Nightly backup: SQLite online backup + blob mirror into a folder restic can snapshot.
//! File names are stable (overwritten in place) so restic dedups instead of piling up copies.

use anyhow::{Context, Result};
use rusqlite::{Connection, MAIN_DB};
use std::path::Path;

pub fn run(conn: &Connection, data_dir: &Path, out_dir: &Path) -> Result<BackupStats> {
    std::fs::create_dir_all(out_dir).with_context(|| format!("create {}", out_dir.display()))?;
    let tmp = out_dir.join("partslab.db.tmp");
    let _ = std::fs::remove_file(&tmp);
    conn.backup(MAIN_DB, &tmp, None::<fn(rusqlite::backup::Progress)>).context("sqlite online backup")?;
    // Verify before replacing the previous good copy.
    let check: String = Connection::open(&tmp)?.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    anyhow::ensure!(check == "ok", "backup integrity_check failed: {check}");
    std::fs::rename(&tmp, out_dir.join("partslab.db"))?;

    let mut stats = BackupStats::default();
    let src = data_dir.join("blobs");
    if src.is_dir() {
        for shard in std::fs::read_dir(&src)? {
            let shard = shard?;
            if !shard.file_type()?.is_dir() {
                continue;
            }
            let dst_shard = out_dir.join("blobs").join(shard.file_name());
            std::fs::create_dir_all(&dst_shard)?;
            for f in std::fs::read_dir(shard.path())? {
                let f = f?;
                let name = f.file_name();
                if name.to_string_lossy().ends_with(".part") {
                    continue;
                }
                let dst = dst_shard.join(&name);
                if !dst.exists() {
                    // Blobs are immutable and content-addressed: copy once, never again.
                    std::fs::copy(f.path(), &dst)?;
                    stats.blobs_copied += 1;
                }
            }
        }
    }
    Ok(stats)
}

#[derive(Debug, Default)]
pub struct BackupStats {
    pub blobs_copied: usize,
}
