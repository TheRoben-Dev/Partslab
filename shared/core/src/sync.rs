//! Transport-agnostic sync loop used by the Tauri app, the wasm PWA and the tests.

use crate::client::Replica;
use crate::error::Result;
use crate::op::*;

pub const PUSH_BATCH: usize = 500;
pub const PULL_PAGE: usize = 1000;

pub trait Transport {
    fn push(&mut self, req: &PushRequest) -> Result<PushResponse>;
    fn pull(&mut self, after: i64, limit: usize) -> Result<PullResponse>;
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SyncStats {
    pub pushed: usize,
    pub rejected: usize,
    pub pulled: usize,
    pub applied: usize,
}

/// Push everything pending, then pull to the head. Safe to interrupt at any point:
/// pushes are idempotent by op_id and the cursor only moves with a committed page.
pub fn sync_once<T: Transport>(replica: &mut Replica, transport: &mut T) -> Result<SyncStats> {
    let mut stats = SyncStats::default();
    loop {
        let ops = replica.pending(PUSH_BATCH)?;
        if ops.is_empty() {
            break;
        }
        let n = ops.len();
        let resp = transport.push(&PushRequest { ops })?;
        stats.rejected += replica.ack(&resp)?;
        stats.pushed += n;
        if replica.pending_count()? as usize >= n
            && resp.results.iter().all(|r| matches!(r.status, OpStatus::Rejected { .. }))
        {
            break; // everything left is clock-skewed; retry on the next sync
        }
    }
    loop {
        let resp = transport.pull(replica.cursor()?, PULL_PAGE)?;
        stats.pulled += resp.ops.len();
        stats.applied += replica.apply_remote(&resp)?;
        if !resp.has_more {
            break;
        }
    }
    Ok(stats)
}
