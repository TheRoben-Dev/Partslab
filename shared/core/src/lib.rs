//! Partslab core: the single source of truth for the data model, hybrid logical clocks,
//! the op format and the merge engine. Compiled natively into the server and the Tauri
//! app, and to wasm for the PWA, so every replica merges with exactly the same code.

pub mod client;
pub mod db;
pub mod error;
pub mod hlc;
pub mod op;
pub mod schema;
pub mod server;
pub mod store;
pub mod sync;

pub use error::{CoreError, Result};
pub use hlc::{Clock, Hlc};
pub use op::{Op, OpKind};

/// A wall-clock source in Unix milliseconds. Injected so tests can simulate skew.
pub type WallClock = Box<dyn Fn() -> u64 + Send>;

pub fn system_wall_clock() -> WallClock {
    Box::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    })
}

pub fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}
