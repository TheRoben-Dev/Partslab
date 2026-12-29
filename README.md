# Partslab

Offline-first home inventory for PC parts and everything else in the house. Every device keeps a
full local copy and works without network; changes sync through a small self-hosted server on
your LAN / Tailscale. No cloud services.

[![CI](https://github.com/TheRoben-Dev/partslab/actions/workflows/ci.yml/badge.svg)](https://github.com/TheRoben-Dev/partslab/actions/workflows/ci.yml)

## Status

_Last updated: 2026-12-29. This section is kept current with every PR._

| Phase | State |
|---|---|
| 1. Foundations: schema, sync engine + offline/conflict simulations, `partslabd` server, packaging, CI | ✅ done (PR #1) |
| 2a. Svelte PWA: SQLite-wasm local store, TS merge engine (conformance-tested against Rust), pairing, sync indicator, items/locations/categories, spec search | ✅ done (PR #2) |
| 2b. PWA: barcode/QR scanning, label PDFs (A4 sheets), photos + attachments | ✅ done (PR #3) |
| 3. Tauri desktop app (Windows/macOS/Linux, Steam Deck / ROG Ally) | ✅ done (PR #7) |
| 4a. v1.0: purchases + warranty, RMA cases, loans with due dates + reminders, low-stock alerts, Alerts screen, local notifications, `is:` search filters | ✅ done (PR #4) |
| 4b. v1.0: move a whole bin, CSV import, insurance export (CSV + PDF) | ✅ done (PR #5) |
| 4c. v1.0: REST API with OpenAPI docs, multi-user with roles | ✅ done (PR #6) |
| 5. Interface polish: phone layout + More tab, light theme, read-only views, readable conflicts, SSD/HDD search, compact insurance PDF | ✅ done (PR #8) |
| 6. Automatic updates for the server `.deb` (daily, with rollback), releases from CI | ✅ done (PR #9) |
| 7. iPhone fix: no zoom when tapping fields or double-tapping buttons (server 1.0.1) | ✅ done (PR #10) |
| 8. iPhone fixes: bottom bar sits on the screen edge at launch, sharp header, no keyboard hints on touch screens, "Offline" instead of "Sync error" when the connection drops mid-sync (server 1.0.2) | ✅ done (PR #11) |

**MVP complete (all 6 MVP features).** Roben chose v1.0 features before the Tauri desktop app;
**v1.0 complete** (PRs #4, #5, #6, merged 2026-12-11).
**Desktop app done** (phase 3, PR #7 merged 2026-12-12): same UI and
sync engine as the PWA, database + photos as plain files in the OS app data folder, installers
built in CI for Linux (.deb, AppImage for Steam Deck / ROG Ally on SteamOS or Bazzite),
Windows (.exe/.msi) and macOS (.dmg), unsigned for now.

**Working now:** `partslabd` (QR pairing, push/pull sync, content-addressed blobs, nightly
backup), `.deb` + Docker image for amd64/arm64 built and smoke-tested in CI. The
installable PWA served by `partslabd` (search, items with typed specs and stock counts, places
tree, categories with spec fields, conflict review, pairing, sync status), checked end to end
in CI with two Chrome profiles syncing through a real server, including offline edits.
Also: photos/receipts/manuals per item (resized on device, content-addressed, synced so
every device keeps a full copy), camera scanning (native BarcodeDetector, self-hosted zxing-wasm
fallback; scan a bin to see its contents, unknown barcode → new item), and A4 QR label PDFs
(4 Avery-style presets, partly-used sheets, printer nudge). CI also asserts the app never
contacts any host other than your server.
v1.0 so far (PR #4, merged): per item purchases (price with currency, store, order number, warranty
end with +1/2/3/5 y shortcuts, receipt files), RMA cases with a status flow, loans (who, due
date, reminder time; lending counted stock takes it off the shelf as a qty delta and returning
puts it back), an Alerts screen with a header badge (overdue/due loans, reminders, warranties
ending within 30 days, low stock, open RMAs), optional browser notifications, and search
filters `is:low`, `is:lent`, `is:rma`, `is:warranty`, `is:expired`.
v1.0 PR #5 (merged): move a place with everything in it (one op, cycle-safe) or empty a bin into another;
CSV import (comma/semicolon/tab, Excel encodings, header auto-mapping, preview before writing,
places like `Garage / Shelf 2 / Bin A3` created as needed, re-import updates by serial);
insurance export as CSV or a PDF with photos, purchase details and totals per currency, for
everything or one place, generated on the device.
v1.0 PR #6 (merged): multi-user with roles (owner / editor / viewer; owners manage people, devices,
pairing QR codes and API tokens from the app or `partslab-admin`; viewers' apps are read only
and the server enforces it), and a REST API over every entity (CRUD, search, stock adjust) whose
writes sync to all devices like app edits, with an OpenAPI 3.1 spec generated from the schema
and self-hosted docs at `/api/docs`.
Interface polish (PR #8): no phone screen is wider than the display, and a More tab reaches Alerts,
Labels, Import/Export, Types and Sync; dark by default with a light or follow-the-system theme per
device (Sync → Appearance); viewers see values without edit controls; conflicts name places and
types instead of ids; `SATA SSD in garage` also finds drives filed only by interface and form
factor (a 2.5" SATA drive with no drive type matches both `ssd` and `hdd`; the Storage preset now
has a Drive type field); insurance PDF rows without a photo take only the height of their text.

Automatic updates (PR #9): the `.deb` install checks for a new release once a day, verifies its
checksum, copies the database, installs, and puts the old version and database back if the new
one does not start. Tested in CI on amd64 and arm64 with real packages, including a tampered one
and one that corrupts the database. The Sync screen shows owners the server version and the last
update result. Not covered: the Docker install and the desktop app (both updated by hand).

**Decisions taken (defaults, open to change):** amd64 Ubuntu 24.04 host; single user with a
multi-user-ready schema; PWA first; A4 sticker sheets + QR; PWA stores data in SQLite-wasm on
OPFS; edit-vs-delete is not flagged as a conflict (delete wins, edit is kept for restore);
nothing is pushed to a container registry (would be a cloud dependency); notifications are
local (Notification API, computed on the device) with no Web Push, because Web Push relays
through Google/Apple/Mozilla servers. The trade-off: they only fire while Partslab is open.

Design docs: [docs/architecture.md](docs/architecture.md) ·
[docs/sync-protocol.md](docs/sync-protocol.md)

## Layout

```
shared/schema   SQL schema (shared by server + all clients)
shared/core     Rust: HLC, ops, merge engine, sync loop  (+ offline/conflict simulations)
server          partslabd: axum + SQLite, pairing, push/pull, blobs, backups
shared/types    generated: TS wire types + schema.json (from Rust)
shared/fixtures generated: conformance fixtures (Rust → TS engine)
web             Svelte 5 PWA: SQLite-wasm worker, TS merge engine, UI, e2e test
desktop         Tauri 2 desktop app (shell + app protocol for files, e2e under Xvfb)
packaging       systemd unit, /etc/default file, .deb metadata
```

## Install on Ubuntu 24.04 (about 10 minutes)

Prereqs: Tailscale installed and logged in on the server (`tailscale status` works) and HTTPS
certificates enabled for your tailnet (admin console → DNS → HTTPS Certificates).

### Option A: .deb (systemd, hardened)

```bash
# 1. Get the package (arm64: replace amd64). To build it yourself instead (needs https://rustup.rs):
#    sudo apt install -y build-essential && cargo install cargo-deb && cargo deb -p partslab-server
cd /tmp && curl -fLO https://github.com/TheRoben-Dev/Partslab/releases/latest/download/partslab-server_amd64.deb

# 2. Install: creates and starts partslabd.service on 127.0.0.1:8787
sudo apt install ./partslab-server_amd64.deb
systemctl status partslabd

# 3. HTTPS on your tailnet (camera scanning needs a secure context)
sudo tailscale serve --bg 8787
tailscale serve status                   # shows https://<host>.<tailnet>.ts.net

# 4. Set the public URL once, then pair your first device
echo 'PARTSLAB_PUBLIC_URL=https://<host>.<tailnet>.ts.net' | sudo tee -a /etc/default/partslab
sudo partslab-pair       # runs as the service's sandboxed user, prints the QR
```

Scan the QR with the phone camera (or open the link on the desktop) to pair. Codes are single
use and expire after 10 minutes; run `partslab-pair` again for each device.

### Automatic updates

On by default for the `.deb`. `partslab-autoupdate.timer` looks for a new release around 04:00
and shortly after boot. If the new version does not come up, the previous one and its database
are put back, and that version is not tried again by itself.

```bash
sudo partslab-update            # update now
sudo partslab-update check      # only look
partslab-update status          # result of the last check (also in the app: Sync → Server)
journalctl -u partslab-update   # what it did
```

Settings in `/etc/default/partslab`: `PARTSLAB_AUTO_UPDATE=yes | check | no` (`check` only shows
new versions in the app), and `PARTSLAB_UPDATE_URL` to use your own HTTPS mirror instead of
GitHub Releases.

What this means for trust: the server only downloads from GitHub and sends no inventory data, but
packages are installed as root and are not signed separately. Whoever can publish a release in
this repository can run code on your server, so keep two-factor login on for the GitHub account.

### People, roles and API tokens

```bash
sudo partslab-admin user add Kim --role editor      # owner | editor | viewer
sudo partslab-pair --user Kim                       # pairing QR for Kim's phone
sudo partslab-admin user list
sudo partslab-admin device list                     # devices + tokens, last seen
sudo partslab-admin device revoke <id>
sudo partslab-admin token create --name "Home Assistant"   # for the REST API, shown once
```

Owners can do the same from the app (Sync → People & devices). Always use `partslab-admin`
rather than `sudo partslabd …` on a .deb install: it runs as the service's sandboxed user so no
root-owned files end up in the database folder. With Docker: `docker compose exec partslabd partslabd user add …`.

### REST API

Docs at `https://<host>.<tailnet>.ts.net/api/docs`, spec at `/api/v1/openapi.json`.

```bash
T=<token>; S=https://<host>.<tailnet>.ts.net
curl -H "Authorization: Bearer $T" "$S/api/v1/items?q=ddr4"
curl -H "Authorization: Bearer $T" -H 'content-type: application/json' \
     -d '{"name":"Crucial MX500","specs":{"capacity_gb":1000}}' "$S/api/v1/items"
curl -H "Authorization: Bearer $T" -H 'content-type: application/json' \
     -d '{"delta":-1}' "$S/api/v1/items/<id>/adjust"
```

Data lives in `/var/lib/partslab`. A verified backup is written to `/var/lib/partslab-backup`
every 24 h; point restic at that folder:

```bash
restic -r /mnt/nas/restic/partslab backup /var/lib/partslab-backup
```

### Option B: Docker Compose

```bash
mkdir -p data backup && sudo chown 65532:65532 data backup   # image runs as nonroot
docker compose up -d --build
sudo tailscale serve --bg 8787
docker compose exec partslab partslabd pair --url https://<host>.<tailnet>.ts.net
```

Docker installs do not update themselves: `git pull && docker compose up -d --build`.

### Desktop app

Grab the installer for your OS from the latest CI run on `main` (Actions → CI → artifacts
`partslab-desktop-*`): `.exe`/`.msi` on Windows, `.dmg` on macOS, `.AppImage` or `.deb` on
Linux. On a Steam Deck / ROG Ally (SteamOS, Bazzite) use the AppImage in Desktop Mode; it can be
added to Steam as a non-Steam game for Game Mode. The builds are not code-signed yet, so
Windows SmartScreen and macOS Gatekeeper will ask you to confirm the first launch (macOS: right
click → Open).

Pair it by pasting the link from `sudo partslab-pair` (or Sync → People & devices on another
device) into the pairing screen. The server must be reachable over HTTPS (`tailscale serve`).
Data lives in the OS app data folder (`~/.local/share/dev.partslab.desktop`,
`%APPDATA%\dev.partslab.desktop`, `~/Library/Application Support/dev.partslab.desktop`).

### Restore

```bash
sudo systemctl stop partslabd
sudo cp /var/lib/partslab-backup/partslab.db /var/lib/partslab/partslab.db
sudo rm -f /var/lib/partslab/partslab.db-wal /var/lib/partslab/partslab.db-shm
sudo cp -rn /var/lib/partslab-backup/blobs /var/lib/partslab/
sudo systemctl start partslabd
```

## Releasing

Raise `version` in the root `Cargo.toml` in a PR. When it lands on `main` and the server's checks pass, CI
publishes the release and servers pick it up within a day. Merges that leave the version alone
release nothing. Never reuse or delete a released version: servers download it again to undo a
failed update.

## Development

```bash
cargo test                       # unit, simulation and HTTP tests
cargo clippy --all-targets
cargo run -p partslab-core --example codegen --features ts   # after changing ops/schema.rs
PARTSLAB_WRITE_FIXTURES=1 cargo test -p partslab-core conformance   # after changing merge rules

cd web && npm ci
npm run check && npm test        # types, TS engine, conformance, search benchmark
npm run build                    # → web/dist (shipped in the .deb and image)
node e2e/smoke.mjs ../target/debug/partslabd   # real server + 2 Chrome profiles

cargo run -p partslab-server -- --data-dir ./dev-data serve --web-dir ./web/dist
npm run dev                      # Vite on :5173, proxies /api to :8787
```
