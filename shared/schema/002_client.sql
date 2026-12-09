-- Partslab schema, part 2: client-only tables (PWA via SQLite-wasm on OPFS, Tauri via native SQLite).

-- Local edits not yet acknowledged by the server, in creation order.
CREATE TABLE IF NOT EXISTS outbox (
  local_seq  INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id      TEXT NOT NULL UNIQUE,
  op         TEXT NOT NULL              -- full op as JSON, exactly what gets pushed
);

-- Key/value sync state: 'device_id', 'server_url', 'cursor', 'hlc', 'last_sync_at', 'last_error'.
-- The device token is NOT stored here: it goes in the OS keychain (Tauri) or a
-- non-exportable IndexedDB entry (PWA).
CREATE TABLE IF NOT EXISTS sync_state (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

-- Blobs (photos, receipts) waiting to upload / not yet downloaded.
CREATE TABLE IF NOT EXISTS blob_queue (
  sha256     TEXT PRIMARY KEY,
  direction  TEXT NOT NULL,             -- 'up' | 'down'
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
