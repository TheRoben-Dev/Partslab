# Partslab architecture

Offline-first home inventory. Every device holds a full local copy and works with no network;
changes sync through one small self-hosted server on the LAN / tailnet. No cloud services.

## Assumptions (defaults, change any of them)

The "My setup" section was left blank, so these defaults are baked in:

| Topic | Assumed | What changes if different |
|---|---|---|
| Server | Ubuntu 24.04, **amd64** (arm64 also built) | nothing, both arches are first-class |
| Users | **single user**, schema ready for household logins with roles (`owner`/`editor`/`viewer`) | v1.0 adds a user admin screen; data model already has `users`, `devices.user_id`, `ops.user_id` |
| Mobile | **PWA first** (iOS Safari + Android Chrome) | native wrappers later via Tauri mobile if the PWA hits limits |
| Labels | **A4 sticker sheets + QR** (Avery-style presets) | thermal printer = different PDF page size; Gridfinity = STL/3MF export later |

## Components

```
           ┌─────────────── tailnet / LAN only ────────────────┐
 Phone PWA │  HTTPS (tailscale serve)      ┌──────────────────┐ │
 Desktop   ├──────────────────────────────▶│ partslabd (Rust) │ │
 (Tauri)   │  /api/v1/sync/push|pull       │  axum + SQLite   │ │
 Steam Deck│  /api/v1/blobs/<sha256>       │  WAL, one binary │ │
           │  /  (serves the PWA build)    └───────┬──────────┘ │
           └───────────────────────────────────────┼────────────┘
                                                   ▼
                       /var/lib/partslab/{partslab.db, blobs/}
                       nightly → /var/lib/partslab-backup  ← restic picks it up
```

* **`shared/core`** (Rust crate `partslab-core`): the only place the data model and merge rules
  live. HLC, op wire format, entity registry, merge engine (`store::apply`), server log
  (`server::ServerCore`), client replica (`client::Replica`) and the sync loop (`sync::sync_once`).
  The server and the Tauri app link it natively.
* **`shared/schema/*.sql`**: the SQL schema, identical on server and clients
  (`001_entities.sql`), plus server-only (`002_server.sql`) and client-only (`002_client.sql`)
  tables. A unit test fails if the Rust registry and the SQL drift apart.
* **`server`** (`partslabd`): thin HTTP layer: pairing, push/pull, blobs, backups, serves the PWA.
  Binds to `127.0.0.1:8787`; `tailscale serve` terminates HTTPS (needed for camera scanning).
* **`web`** (Svelte 5 PWA): SQLite-wasm on OPFS (SAH-pool VFS, no COOP/COEP needed) in a
  dedicated worker; the UI talks to it over a small RPC. The merge engine is a TypeScript port of
  `store.rs`/`client.rs`, kept honest by **conformance fixtures**: the Rust tests export op logs +
  expected table snapshots to `shared/fixtures/*.json` and the TS suite must reproduce them
  exactly, in log order, reversed, and shuffled with duplicates. Wire types (`shared/types/*.ts`)
  and the entity registry (`shared/types/schema.json`) are generated from Rust
  (`cargo run -p partslab-core --example codegen --features ts`); CI fails if they drift.
  The service worker precaches the app shell and `sqlite3.wasm`, so the app starts with no
  network. `partslabd` serves the built app on the same origin.
* **`desktop`** (Tauri 2): reuses the Svelte UI; local store and sync run in Rust through
  `partslab-core` directly (no TS port needed). Builds for Windows, macOS, Linux (AppImage for
  Steam Deck / ROG Ally on SteamOS or Bazzite; plain Windows build for a stock Ally).

### Why SQLite-wasm instead of IndexedDB
One schema everywhere, real indexes and FTS5 for the <100 ms search target, and the same search
SQL on every platform. OPFS is supported in current Safari, Chrome and Firefox. The device token
lives in the same OPFS database (`sync_state`): OPFS is origin-private, so this is the same
protection IndexedDB would give. If OPFS is unavailable the app runs on a temporary in-memory DB
and says so on the Sync screen.

## Data model

All synced tables use UUIDv7 text ids created on the device, nullable columns (fields arrive
independently) and a `deleted` tombstone flag. See `shared/schema/001_entities.sql`.

* **locations**: tree via `parent_id` (site > room > furniture > shelf > bin), `code` printed on labels.
* **categories**: tree; **spec_fields** define typed specs per category (number with canonical
  unit, enum with options, text, bool); children inherit ancestors' fields.
* **items**: `tracking = 'unit'` (serial, condition) or `'stock'` (`qty` counter +
  `low_stock_threshold`). Specs are fields named `spec.<key>` and are materialized into
  `item_specs(num_value | text_value)` with indexes for range and enum filters.
* **purchases** (price in minor units + currency, store, order ref, warranty end, receipt),
  **rmas**, **loans** (borrower, due, reminder, returned), **attachments** (content-addressed
  blobs: photo, receipt, manual).
* **conflicts**: created by the server, synced like any entity, resolved by an op on `status`.
* **History / audit**: the server's `ops` table is the audit log (who, which device, which
  field, old → new via `field_clock` replay). No separate history table to keep in sync.

## Search (local, <100 ms)

Query string → small parser → one SQL statement against the local DB:

* free text → `items_fts MATCH` (name, manufacturer, model, serial, barcode, notes, spec values)
* `DDR4`, `SATA` → also matches enum spec values and category names (case-insensitive)
* `>= 16GB`, `<2TB`, `3200MHz` → numeric filter on the spec field whose unit matches,
  with unit normalization (TB→GB, GHz→MHz)
* `in garage` → recursive CTE over the location subtree whose name matches
* `is:low`, `is:lent`, `is:rma`, `is:warranty` (still covered), `is:expired` → state filters,
  combinable with everything above (`is:lent in garage`)

Measured in the web test suite (SQLite-wasm, Node, 20k synthetic items): median 2 to 44 ms per
query, worst case a broad prefix like `part 1999` that matches every row. Phones are slower than
the CI box, so that worst case is the one to watch; narrowing FTS by rank before sorting is the
planned fix if it shows up.

## Scanning and labels

* Scanning: `BarcodeDetector` where available (Chrome/Android), self-hosted `zxing-wasm`
  fallback (iOS Safari). Needs HTTPS, hence `tailscale serve`.
* QR payload: `https://<host>/#/l/<code>`. Codes are short Crockford base32 (`L-7KQ2MX` for
  places, `I-0F3K9A` for items) derived from the UUID, assigned when a label is first printed,
  and typeable if a QR is damaged. zxing's wasm is bundled and served by `partslabd` (its
  default jsDelivr download is overridden); the e2e test fails on any off-origin request. Scanning a bin opens the bin's contents; scanning
  an unknown manufacturer barcode offers "add item with this barcode".
* Labels: PDF generated **on the device** (works offline, pdf-lib, vector QR) with presets for
  A4 sheets L7651 (65-up 38.1×21.2), L7159 (24-up 63.5×33.9), L7160 (21-up 63.5×38.1) and
  L7163 (14-up 99.1×38.1), a start offset for partly used sheets and an x/y nudge for printers.
* Photos: downscaled on the device (long edge 2048 px, JPEG), stored as content-addressed blobs
  in OPFS (`blobs/<sha256>`), uploaded before the op that references them, and downloaded by
  every device on sync (full local copy).

## Alerts, loans, warranty (v1.0)

* Alerts are **computed on each device** from its replica (`web/src/engine/alerts.ts`), so
  they work offline and need no server job: loans overdue / due within 3 days / reminder time
  passed, warranties ending within 30 days (or ended in the last 30), stock at or below its
  threshold, RMAs not yet closed. Each alert has a stable key.
* Notifications use the local Notification API (through the service worker where available, so
  Android works and a tap opens the item). Each key notifies once per device; a burst of more
  than 3 becomes one summary. No Web Push: it would route through a browser vendor's push
  service, which is a cloud dependency. They fire while the app is open; a server-side
  notifier (e.g. ntfy/SMTP you host) is the option if that is not enough.
* Lending counted stock writes a `qty` delta of −n with the loan and +n on return, so it merges
  with concurrent use on other devices. Known edge: two devices that both mark the same loan
  returned while offline add the stock back twice (the `returned_on` field converges, the
  deltas do not); a recount fixes it.

## Moving, import, export (v1.0)

* A place's contents follow its `parent_id`, so moving a bin with everything in it is one op.
  The UI refuses moves into the place's own subtree. Two devices can still create a cycle
  offline (A into B here, B into A there); every path/tree query is cycle-safe and shows such
  places at the top level, where moving one fixes it.
* CSV import runs in two steps in the worker: `planImport` (parse, map, validate, resolve
  places/categories, find existing items by serial or by barcode for counted stock; writes
  nothing) and `applyImport` (one transaction of ordinary ops). Rows without a serial/barcode
  are always created, so re-importing such a sheet duplicates them; the preview shows it.
* Insurance export: latest purchase per item, CSV with formula-injection defused, PDF built
  on the device with pdf-lib (Helvetica/WinAnsi, so non-Latin text shows as `?`).

## Users, roles and the REST API (v1.0)

* Roles live on the server (`users.role`): **owner** (everything, incl. people/devices/tokens),
  **editor** (change data), **viewer** (read only). Every device and API token belongs to a
  user; disabling the user or revoking the device cuts it off on its next request. The server
  enforces roles (push and REST writes return 403 for viewers); the app also learns its role
  from `/api/v1/me` each sync and refuses local edits, so a viewer never queues ops that can
  never sync. The last active owner cannot be demoted or disabled.
* All users share one inventory (a household). Per-place permissions are not modelled.
* REST reads use the server's materialized tables. REST writes are converted into ordinary ops
  for the token's device (own HLC node, `prev` from `field_clock`) and pushed through
  `ServerCore::push`, so they get the same validation, conflict detection and audit trail
  (`ops.user_id`), and reach every device on its next pull. Fields are validated before any op
  is written, so a bad request never leaves half an item.
* The OpenAPI 3.1 document is generated from the schema registry (`rest::openapi()`), and a test
  checks every route is in it and every `$ref` resolves. `/api/docs` is a small self-contained
  page (no CDN) that renders it.

## Desktop app (Tauri 2)

* The desktop app runs the same Svelte UI and the same TS engine as the PWA (conformance-tested
  against the Rust core), so phones and desktops cannot drift apart. The original plan was to
  call the Rust core natively; reusing the worker keeps one UI code path and one engine per
  platform family, and still gets the native wins below.
* Storage: OPFS is not available in every desktop webview (WebKitGTK on Linux/SteamOS has
  none), so on desktop the worker opens the database in memory from a plain file and writes it
  back through the app's `partslab:` protocol after every change, **before** the change is
  acknowledged to the UI (temp file + fsync + rename, so a crash leaves the old or new file,
  never half of one). Photos are files under `blobs/`, hash-checked on write. Saves run strictly
  one after another. At household scale (a few MB) a full write per edit costs milliseconds.
* The app talks to `partslabd` cross-origin; the server allows any origin because auth is a
  bearer token, never a cookie. One instance at a time (single-instance plugin). CSP limits
  scripts to the app itself; the only native capability exposed is window state + opening links.
* Tested end to end in CI: the real binary under Xvfb pairs with a real server by pasted link,
  creates an item, syncs it (checked through the REST API), restarts and still has it.
* Not yet: code signing (Windows/macOS will warn on first launch), auto-update, native
  notifications/tray, camera scanning on Linux (WebKitGTK has no getUserMedia here; scanning a
  photo of a label still works).

## Security

* Server listens on loopback only; exposure is via Tailscale (`tailscale serve`), never the
  public internet. No accounts in any cloud.
* Pairing: `partslabd pair` prints a QR with a one-time, 10-minute code. The device redeems it
  for a 256-bit token; the server stores only its SHA-256. Revoke = `devices.revoked = 1`.
* Every pushed op must carry the authenticated device's id and HLC node; server-owned fields
  (conflict records) cannot be written by devices.
* systemd unit: `DynamicUser`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`,
  `NoNewPrivileges`, empty capability set, syscall filter, `StateDirectory` for data.

## Backups

`partslabd serve --backup-dir …` runs an SQLite online backup (integrity-checked before it
replaces the previous copy) and mirrors new blobs, every 24 h, tracked in the DB so restarts do
not skip or double runs. File names are stable so restic deduplicates. `partslabd backup --out`
runs one on demand. Restore = stop service, copy `partslab.db` + `blobs/` back, start.

## Server updates

`partslabd` cannot replace itself: it runs as an unprivileged dynamic user with a read-only
system. A separate root job does it (`partslab-update`, started by `partslab-autoupdate.timer`), and
the server only reads the job's `status.json` to show it in the app (`GET /api/v1/server`).

* Channel: GitHub Releases, or any HTTPS mirror with the same paths. Plain files, no API.
  `latest/download/SHA256SUMS` names the newest package; only a higher version is installed.
* Order: download and verify the new package, make sure the current one is on disk too, stop the
  server, copy the database, install, wait until `/healthz` answers and stays up. On failure:
  database copy back, then the old package. `/etc/default/partslab` is always kept.
* A power cut leaves a `pending` marker. The next run (soon after boot) keeps whichever version is
  running, since devices may have synced with it, and undoes the update only if nothing runs.
* Checksums come from the same place as the packages, so they catch damage, not a compromised
  GitHub account. Separate package signing would need a key kept outside GitHub.

## Known limits / decisions to revisit

* **Edit vs. delete** is not flagged as a conflict: the tombstone wins, but the concurrent edit
  is kept on the row, so restoring the item brings it back with the edit applied.
* The op log grows forever. At household scale (say 100k ops/year, ~20 MB) that is fine; a
  snapshot bootstrap for new devices and tombstone compaction (using `devices.last_cursor`) are
  planned for after v1.0.
* CI (GitHub Actions): fmt, clippy, tests; `.deb` and Docker image built **natively** on amd64
  and arm64 runners, each installed/started and smoke-tested. Artifacts are attached to the run;
  nothing is pushed to a registry (GHCR would be a cloud dependency, so it is opt-in).
