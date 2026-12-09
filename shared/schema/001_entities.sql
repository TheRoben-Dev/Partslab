-- Partslab schema, part 1: synced entities + sync bookkeeping.
-- Shared verbatim by the server and every client (SQLite native, SQLite-wasm in the PWA, Tauri).
--
-- Rules for synced tables (enforced by shared/core, not by SQLite):
--  * Primary keys are UUIDv7 text generated on the device that creates the row.
--  * Every column except `id` is nullable: fields arrive independently (field-level LWW),
--    so a row can exist briefly with only some fields set. Validation lives in the app layer.
--  * Deletes are tombstones: `deleted = 1` is an ordinary LWW field, so restore = set it back to 0.
--  * Never write these tables directly: go through ops (shared/core store::apply).
--  * Foreign keys are logical, not declared: a child may sync before its parent.

PRAGMA journal_mode = WAL;  -- ignored by in-memory / wasm OPFS VFS where unsupported
PRAGMA foreign_keys = OFF;

-- Nested locations: room > shelf > bin (any depth, `kind` is a hint for UI + labels).
CREATE TABLE IF NOT EXISTS locations (
  id          TEXT PRIMARY KEY,
  parent_id   TEXT,
  name        TEXT,
  kind        TEXT,            -- 'site' | 'room' | 'furniture' | 'shelf' | 'bin' | 'other'
  code        TEXT,            -- short human label code printed under the QR, e.g. 'B-0042'
  notes       TEXT,
  sort        INTEGER,
  deleted     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS locations_parent ON locations(parent_id) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS locations_code   ON locations(code);

-- Categories form a tree (e.g. PC Parts > Memory > DDR4) and carry typed spec fields.
CREATE TABLE IF NOT EXISTS categories (
  id          TEXT PRIMARY KEY,
  parent_id   TEXT,
  name        TEXT,
  icon        TEXT,
  sort        INTEGER,
  deleted     INTEGER NOT NULL DEFAULT 0
);

-- Spec field definitions. A category inherits fields from its ancestors.
CREATE TABLE IF NOT EXISTS spec_fields (
  id           TEXT PRIMARY KEY,
  category_id  TEXT,
  key          TEXT,           -- [a-z0-9_]{1,40}, stored on items as field 'spec.<key>'
  label        TEXT,
  type         TEXT,           -- 'number' | 'enum' | 'text' | 'bool'
  unit         TEXT,           -- canonical unit for numbers: 'GB', 'MHz', 'W', 'mm', ...
  options      TEXT,           -- JSON array of allowed values for enums
  sort         INTEGER,
  deleted      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS spec_fields_cat ON spec_fields(category_id);

-- Items: either a single tracked unit (serial) or counted stock (qty + threshold).
CREATE TABLE IF NOT EXISTS items (
  id                   TEXT PRIMARY KEY,
  name                 TEXT,
  category_id          TEXT,
  location_id          TEXT,
  tracking             TEXT,   -- 'unit' | 'stock'
  serial               TEXT,
  barcode              TEXT,   -- EAN/UPC/manufacturer barcode as scanned
  manufacturer         TEXT,
  model                TEXT,
  condition            TEXT,   -- 'new' | 'used' | 'faulty' | 'rma' | 'retired'
  qty                  INTEGER,-- materialized: base (LWW recount) + deltas newer than base
  low_stock_threshold  INTEGER,
  label_code           TEXT,   -- short code printed on the item label, e.g. 'I-01HX3K'
  notes                TEXT,
  deleted              INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS items_location ON items(location_id) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS items_category ON items(category_id) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS items_barcode  ON items(barcode);
CREATE INDEX IF NOT EXISTS items_serial   ON items(serial);
CREATE INDEX IF NOT EXISTS items_label    ON items(label_code);

-- Materialized spec values (from item fields 'spec.<key>'), indexed for numeric/enum filters.
CREATE TABLE IF NOT EXISTS item_specs (
  item_id     TEXT NOT NULL,
  key         TEXT NOT NULL,
  num_value   REAL,            -- set when the value is numeric (canonical unit of the field)
  text_value  TEXT,            -- set for enum/text/bool (lower-cased for matching)
  PRIMARY KEY (item_id, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS item_specs_num  ON item_specs(key, num_value);
CREATE INDEX IF NOT EXISTS item_specs_text ON item_specs(key, text_value);

CREATE TABLE IF NOT EXISTS purchases (
  id              TEXT PRIMARY KEY,
  item_id         TEXT,
  price_cents     INTEGER,
  currency        TEXT,        -- ISO 4217, e.g. 'SEK', 'EUR'
  store           TEXT,
  order_ref       TEXT,
  purchased_on    TEXT,        -- ISO date
  warranty_until  TEXT,        -- ISO date
  receipt_id      TEXT,        -- attachments.id
  notes           TEXT,
  deleted         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS purchases_item ON purchases(item_id);
CREATE INDEX IF NOT EXISTS purchases_warranty ON purchases(warranty_until) WHERE deleted = 0;

-- RMA cases (v1.0) are modeled now so the schema does not churn later.
CREATE TABLE IF NOT EXISTS rmas (
  id           TEXT PRIMARY KEY,
  item_id      TEXT,
  vendor       TEXT,
  rma_number   TEXT,
  status       TEXT,           -- 'open' | 'shipped' | 'replaced' | 'refunded' | 'denied' | 'closed'
  opened_on    TEXT,
  closed_on    TEXT,
  notes        TEXT,
  deleted      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS loans (
  id           TEXT PRIMARY KEY,
  item_id      TEXT,
  borrower     TEXT,
  qty          INTEGER,
  lent_on      TEXT,
  due_on       TEXT,
  remind_at    TEXT,           -- ISO datetime
  returned_on  TEXT,
  notes        TEXT,
  deleted      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS loans_open ON loans(due_on) WHERE returned_on IS NULL AND deleted = 0;

-- Attachment metadata syncs as ops; bytes are content-addressed blobs moved separately.
CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,
  owner_type   TEXT,           -- 'item' | 'location' | 'purchase' | 'rma'
  owner_id     TEXT,
  kind         TEXT,           -- 'photo' | 'receipt' | 'manual' | 'document'
  sha256       TEXT,           -- blob key: /api/v1/blobs/<sha256>
  mime         TEXT,
  size         INTEGER,
  filename     TEXT,
  sort         INTEGER,
  deleted      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS attachments_owner ON attachments(owner_type, owner_id);

-- True conflicts (same field edited concurrently). Created by the server as ops, so every
-- device sees the same list; resolving one is an ordinary op on `status`.
CREATE TABLE IF NOT EXISTS conflicts (
  id            TEXT PRIMARY KEY,
  entity        TEXT,
  entity_id     TEXT,
  field         TEXT,
  winner_op     TEXT,
  winner_value  TEXT,          -- JSON
  winner_device TEXT,
  loser_op      TEXT,
  loser_value   TEXT,          -- JSON
  loser_device  TEXT,
  status        TEXT,          -- 'open' | 'kept' | 'replaced' | 'dismissed'
  deleted       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS conflicts_open ON conflicts(status);

-- ---------------------------------------------------------------------------------------
-- Sync bookkeeping (identical on server and clients)
-- ---------------------------------------------------------------------------------------

-- Winning version of every field: drives LWW, conflict detection and op `prev`.
CREATE TABLE IF NOT EXISTS field_clock (
  entity     TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  field      TEXT NOT NULL,
  hlc        TEXT NOT NULL,
  op_id      TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  value      TEXT,             -- JSON of the winning value (counter fields: the base)
  PRIMARY KEY (entity, entity_id, field)
) WITHOUT ROWID;

-- Counter deltas (qty). Op id is the PK so re-delivery is idempotent.
CREATE TABLE IF NOT EXISTS counter_deltas (
  op_id      TEXT PRIMARY KEY,
  entity     TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  field      TEXT NOT NULL,
  hlc        TEXT NOT NULL,
  amount     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS counter_deltas_target ON counter_deltas(entity, entity_id, field, hlc);

-- Local full-text index for search (<100 ms target). Maintained by shared/core after applies.
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  item_id UNINDEXED, name, body, tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT
);
