# Partslab

Offline-first home inventory for PC parts and everything else in the house. Every device keeps a
full local copy and works without network; changes sync through a small self-hosted server on
your LAN / Tailscale. No cloud services.

**Status:** foundations. Sync engine, schema and server are done and tested; the web (PWA) and
desktop (Tauri) UIs are next. See [docs/architecture.md](docs/architecture.md) and
[docs/sync-protocol.md](docs/sync-protocol.md).

```
shared/schema   SQL schema (shared by server + all clients)
shared/core     Rust: HLC, ops, merge engine, sync loop  (+ offline/conflict simulations)
server          partslabd: axum + SQLite, pairing, push/pull, blobs, backups
web             Svelte PWA            (next)
desktop         Tauri 2 desktop app   (next)
packaging       systemd unit, /etc/default file, .deb metadata
```

## Install on Ubuntu 24.04 (about 10 minutes)

Prereqs: Tailscale installed and logged in on the server (`tailscale status` works) and HTTPS
certificates enabled for your tailnet (admin console → DNS → HTTPS Certificates).

### Option A: .deb (systemd, hardened)

```bash
# 1. Build the package (until CI publishes one). Needs Rust: https://rustup.rs
sudo apt install -y build-essential
cargo install cargo-deb
cargo deb -p partslab-server            # → target/debian/partslab-server_*.deb

# 2. Install: creates and starts partslabd.service on 127.0.0.1:8787
sudo apt install ./target/debian/partslab-server_*_amd64.deb
systemctl status partslabd

# 3. HTTPS on your tailnet (camera scanning needs a secure context)
sudo tailscale serve --bg 8787
tailscale serve status                   # shows https://<host>.<tailnet>.ts.net

# 4. Set the public URL once, then pair your first device
echo 'PARTSLAB_PUBLIC_URL=https://<host>.<tailnet>.ts.net' | sudo tee -a /etc/default/partslab
sudo systemctl restart partslabd
sudo partslabd --data-dir /var/lib/partslab pair --url https://<host>.<tailnet>.ts.net
```

Scan the QR with the phone camera (or open the link on the desktop) to pair. Codes are single
use and expire after 10 minutes; run `pair` again for each device.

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

### Restore

```bash
sudo systemctl stop partslabd
sudo cp /var/lib/partslab-backup/partslab.db /var/lib/partslab/partslab.db
sudo rm -f /var/lib/partslab/partslab.db-wal /var/lib/partslab/partslab.db-shm
sudo cp -rn /var/lib/partslab-backup/blobs /var/lib/partslab/
sudo systemctl start partslabd
```

## Development

```bash
cargo test                       # unit, simulation and HTTP tests
cargo clippy --all-targets
cargo run -p partslab-server -- --data-dir ./dev-data serve --web-dir ./web/dist
```
