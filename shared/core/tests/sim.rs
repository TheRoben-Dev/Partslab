//! Offline / conflict simulations: N client replicas + the real server core, in-process,
//! with a fake shared clock, per-device skew, partitions and lost responses.

use partslab_core::client::Replica;
use partslab_core::op::*;
use partslab_core::server::ServerCore;
use partslab_core::sync::{Transport, sync_once};
use partslab_core::{CoreError, Result, WallClock, new_id, store};
use rusqlite::{Connection, types::Value as Sql};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

const T0: u64 = 1_765_000_000_000;

struct World {
    time: Arc<AtomicU64>,
    server: ServerCore,
    clients: Vec<Client>,
}

struct Client {
    replica: Replica,
    skew: Arc<AtomicI64>,
    online: bool,
}

fn wall(time: &Arc<AtomicU64>, skew: &Arc<AtomicI64>) -> WallClock {
    let (t, s) = (time.clone(), skew.clone());
    Box::new(move || (t.load(Ordering::SeqCst) as i64 + s.load(Ordering::SeqCst)) as u64)
}

impl World {
    fn new(n: usize) -> World {
        let time = Arc::new(AtomicU64::new(T0));
        let zero = Arc::new(AtomicI64::new(0));
        let server = ServerCore::open(Connection::open_in_memory().unwrap(), wall(&time, &zero)).unwrap();
        let clients = (0..n)
            .map(|_| {
                let skew = Arc::new(AtomicI64::new(0));
                let replica =
                    Replica::open(Connection::open_in_memory().unwrap(), &new_id(), wall(&time, &skew)).unwrap();
                Client { replica, skew, online: true }
            })
            .collect();
        World { time, server, clients }
    }

    fn advance(&self, ms: u64) {
        self.time.fetch_add(ms, Ordering::SeqCst);
    }

    fn c(&mut self, i: usize) -> &mut Replica {
        &mut self.clients[i].replica
    }

    fn sync(&mut self, i: usize) -> Result<()> {
        self.sync_with(i, false)
    }

    fn sync_with(&mut self, i: usize, lose_push_response: bool) -> Result<()> {
        let client = &mut self.clients[i];
        let mut t = Direct { server: &mut self.server, device: client.replica.device_id.clone(), lose_push_response };
        sync_once(&mut client.replica, &mut t).map(|_| ())
    }

    fn sync_all(&mut self) {
        for _ in 0..2 {
            for i in 0..self.clients.len() {
                self.sync(i).unwrap();
            }
        }
    }

    fn assert_converged(&self) {
        let want = snapshot(&self.server.conn);
        for (i, c) in self.clients.iter().enumerate() {
            let got = snapshot(&c.replica.conn);
            if got != want {
                let diff: Vec<_> = got.iter().zip(&want).filter(|(a, b)| a != b).take(5).collect();
                panic!("client {i} diverged from server (len {} vs {}): {diff:#?}", got.len(), want.len());
            }
        }
    }
}

struct Direct<'a> {
    server: &'a mut ServerCore,
    device: String,
    lose_push_response: bool,
}

impl Transport for Direct<'_> {
    fn push(&mut self, req: &PushRequest) -> Result<PushResponse> {
        let resp = self.server.push(&self.device, None, &req.ops)?;
        if self.lose_push_response {
            // Server committed, but the response never reaches the device (Wi-Fi drop).
            return Err(CoreError::Transport("connection reset".into()));
        }
        Ok(resp)
    }
    fn pull(&mut self, after: i64, limit: usize) -> Result<PullResponse> {
        self.server.pull(after, limit)
    }
}

/// Every synced table + sync clocks, as comparable strings.
fn snapshot(conn: &Connection) -> Vec<String> {
    let tables = [
        ("locations", "id"),
        ("categories", "id"),
        ("spec_fields", "id"),
        ("items", "id"),
        ("item_specs", "item_id, key"),
        ("purchases", "id"),
        ("rmas", "id"),
        ("loans", "id"),
        ("attachments", "id"),
        ("conflicts", "id"),
        ("field_clock", "entity, entity_id, field"),
        ("counter_deltas", "op_id"),
    ];
    let mut out = Vec::new();
    for (t, order) in tables {
        let mut stmt = conn.prepare(&format!("SELECT * FROM {t} ORDER BY {order}")).unwrap();
        let n = stmt.column_count();
        let rows = stmt
            .query_map([], |r| {
                let vals: Vec<String> = (0..n).map(|i| format!("{:?}", r.get::<_, Sql>(i).unwrap())).collect();
                Ok(format!("{t}: {}", vals.join(" | ")))
            })
            .unwrap();
        out.extend(rows.map(|r| r.unwrap()));
    }
    out
}

fn get<T: rusqlite::types::FromSql>(conn: &Connection, sql: &str, id: &str) -> T {
    conn.query_row(sql, [id], |r| r.get(0)).unwrap()
}

fn qty(r: &Replica, id: &str) -> i64 {
    get(&r.conn, "SELECT qty FROM items WHERE id = ?1", id)
}

fn open_conflicts(conn: &Connection) -> i64 {
    conn.query_row("SELECT count(*) FROM conflicts WHERE status = 'open'", [], |r| r.get(0)).unwrap()
}

fn new_stock_item(w: &mut World, owner: usize, q: i64) -> String {
    let id = w
        .c(owner)
        .create("item", &[("name", json!("M.2 standoff")), ("tracking", json!("stock")), ("qty", json!(q))])
        .unwrap();
    w.sync_all();
    id
}

// ------------------------------------------------------------------------------------------
// Scenarios
// ------------------------------------------------------------------------------------------

#[test]
fn offline_qty_deltas_add_up() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 10);
    w.advance(1000);
    w.c(0).delta("item", &id, "qty", -3).unwrap(); // both offline
    w.c(1).delta("item", &id, "qty", -2).unwrap();
    w.advance(1000);
    w.sync_all();
    assert_eq!(qty(w.c(0), &id), 5);
    assert_eq!(qty(w.c(1), &id), 5);
    assert_eq!(open_conflicts(&w.server.conn), 0);
    w.assert_converged();
}

#[test]
fn different_fields_merge_without_conflict() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 1);
    let bin = w.c(1).create("location", &[("name", json!("Bin A3")), ("kind", json!("bin"))]).unwrap();
    w.sync_all();
    w.c(0).set("item", &id, "name", json!("M.2 standoff kit")).unwrap();
    w.advance(500);
    w.c(1).set("item", &id, "location_id", json!(bin)).unwrap();
    w.c(1).set("item", &id, "spec.thread", json!("M2")).unwrap();
    w.sync_all();
    let name: String = get(&w.server.conn, "SELECT name FROM items WHERE id = ?1", &id);
    let loc: String = get(&w.server.conn, "SELECT location_id FROM items WHERE id = ?1", &id);
    assert_eq!((name.as_str(), loc.as_str()), ("M.2 standoff kit", bin.as_str()));
    assert_eq!(open_conflicts(&w.server.conn), 0);
    w.assert_converged();
}

#[test]
fn same_field_offline_edit_surfaces_one_conflict_then_resolves() {
    let mut w = World::new(3);
    let id = new_stock_item(&mut w, 0, 1);
    w.c(0).set("item", &id, "name", json!("Corsair 2x8GB")).unwrap();
    w.advance(1000);
    w.c(1).set("item", &id, "name", json!("Corsair Vengeance 16GB")).unwrap();
    w.advance(1000);
    w.sync_all();

    // LWW: the later edit wins everywhere, and exactly one conflict is recorded for review.
    for i in 0..3 {
        let name: String = get(&w.c(i).conn, "SELECT name FROM items WHERE id = ?1", &id);
        assert_eq!(name, "Corsair Vengeance 16GB");
        assert_eq!(open_conflicts(&w.c(i).conn), 1, "client {i} sees the conflict");
    }
    let (cid, loser): (String, String) =
        w.server.conn.query_row("SELECT id, loser_value FROM conflicts", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(loser, "\"Corsair 2x8GB\"");

    // Client 2 (which edited nothing) picks the losing value in the review screen.
    w.advance(1000);
    w.c(2).resolve_conflict(&cid, true).unwrap();
    w.sync_all();
    let name: String = get(&w.server.conn, "SELECT name FROM items WHERE id = ?1", &id);
    assert_eq!(name, "Corsair 2x8GB");
    assert_eq!(open_conflicts(&w.server.conn), 0, "resolution must not create a new conflict");
    w.assert_converged();
}

#[test]
fn sequential_edits_are_not_conflicts() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 1);
    w.c(0).set("item", &id, "notes", json!("from A")).unwrap();
    w.sync(0).unwrap();
    w.sync(1).unwrap();
    w.advance(10);
    w.c(1).set("item", &id, "notes", json!("from B, after seeing A")).unwrap();
    w.sync_all();
    assert_eq!(open_conflicts(&w.server.conn), 0);
    w.assert_converged();
}

#[test]
fn concurrent_recounts_conflict_but_deltas_never_do() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 10);
    w.c(0).set("item", &id, "qty", json!(12)).unwrap(); // recount
    w.advance(100);
    w.c(1).set("item", &id, "qty", json!(11)).unwrap(); // recount, offline
    w.sync_all();
    assert_eq!(qty(w.c(0), &id), 11);
    assert_eq!(open_conflicts(&w.server.conn), 1);
    w.assert_converged();
}

#[test]
fn recount_supersedes_older_deltas_only() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 10);
    w.advance(1000);
    w.c(1).delta("item", &id, "qty", -1).unwrap(); // used one, before the recount (offline)
    w.advance(1000);
    w.c(0).set("item", &id, "qty", json!(20)).unwrap(); // recount found 20
    w.advance(1000);
    w.c(1).delta("item", &id, "qty", -2).unwrap(); // used two after the recount
    w.sync_all();
    assert_eq!(qty(w.c(0), &id), 18);
    w.assert_converged();
}

#[test]
fn delete_is_a_tombstone_and_restore_works() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 4);
    w.c(0).delete("item", &id).unwrap();
    w.advance(100);
    w.c(1).set("item", &id, "notes", json!("edited while A deleted it")).unwrap();
    w.sync_all();
    let del: i64 = get(&w.c(1).conn, "SELECT deleted FROM items WHERE id = ?1", &id);
    assert_eq!(del, 1);
    let fts: i64 = get(&w.c(1).conn, "SELECT count(*) FROM items_fts WHERE item_id = ?1", &id);
    assert_eq!(fts, 0, "deleted items leave the search index");
    w.advance(100);
    w.c(1).restore("item", &id).unwrap();
    w.sync_all();
    let notes: String = get(&w.c(0).conn, "SELECT notes FROM items WHERE id = ?1 AND deleted = 0", &id);
    assert_eq!(notes, "edited while A deleted it");
    w.assert_converged();
}

#[test]
fn lost_push_response_is_idempotent() {
    let mut w = World::new(2);
    let id = new_stock_item(&mut w, 0, 10);
    w.c(0).delta("item", &id, "qty", 5).unwrap();
    assert!(w.sync_with(0, true).is_err());
    assert_eq!(w.c(0).pending_count().unwrap(), 1, "unacked op stays queued");
    w.sync_all();
    assert_eq!(qty(w.c(1), &id), 15, "delta counted exactly once");
    let n: i64 = w.server.conn.query_row("SELECT count(*) FROM ops WHERE kind = 'delta'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    w.assert_converged();
}

#[test]
fn future_clock_is_rejected_until_it_is_plausible() {
    let mut w = World::new(1);
    w.clients[0].skew.store(10 * 60 * 1000, Ordering::SeqCst); // device 10 min ahead
    let id = w.c(0).create("location", &[("name", json!("Garage"))]).unwrap();
    w.sync(0).unwrap();
    assert_eq!(w.c(0).pending_count().unwrap(), 1, "clock_skew keeps the op queued");
    assert_eq!(w.server.head().unwrap(), 0);
    w.advance(6 * 60 * 1000);
    w.sync(0).unwrap();
    assert_eq!(w.c(0).pending_count().unwrap(), 0);
    let name: String = get(&w.server.conn, "SELECT name FROM locations WHERE id = ?1", &id);
    assert_eq!(name, "Garage");
}

#[test]
fn slow_clock_still_wins_after_it_has_seen_newer_edits() {
    let mut w = World::new(2);
    w.clients[1].skew.store(-3_600_000, Ordering::SeqCst); // device an hour behind
    let id = new_stock_item(&mut w, 0, 1);
    w.c(0).set("item", &id, "name", json!("old name")).unwrap();
    w.sync_all();
    w.c(1).set("item", &id, "name", json!("new name")).unwrap();
    w.sync_all();
    let name: String = get(&w.server.conn, "SELECT name FROM items WHERE id = ?1", &id);
    assert_eq!(name, "new name", "HLC carries causality across wall-clock skew");
    assert_eq!(open_conflicts(&w.server.conn), 0);
}

#[test]
fn server_rejects_writes_to_server_owned_fields_and_foreign_devices() {
    let mut w = World::new(2);
    let fake = Op {
        op_id: new_id(),
        device_id: w.clients[0].replica.device_id.clone(),
        hlc: partslab_core::Hlc {
            ms: T0,
            counter: 0,
            node: partslab_core::hlc::node_for(&w.clients[0].replica.device_id),
        },
        entity: "conflict".into(),
        entity_id: new_id(),
        field: "winner_value".into(),
        kind: OpKind::Set { value: json!("x"), prev: None },
    };
    let r = w.server.push(&w.clients[0].replica.device_id.clone(), None, std::slice::from_ref(&fake)).unwrap();
    assert!(matches!(r.results[0].status, OpStatus::Rejected { .. }));
    let other = w.clients[1].replica.device_id.clone();
    let r = w.server.push(&other, None, &[fake]).unwrap();
    assert!(matches!(r.results[0].status, OpStatus::Rejected { .. }), "cannot push as another device");
}

#[test]
fn spec_values_are_materialized_for_filtering() {
    let mut w = World::new(1);
    let id = w
        .c(0)
        .create(
            "item",
            &[
                ("name", json!("Kingston Fury")),
                ("spec.mem_type", json!("DDR4")),
                ("spec.capacity_gb", json!(16)),
                ("spec.speed_mhz", json!(3200)),
            ],
        )
        .unwrap();
    w.sync_all();
    let hits: i64 = w
        .server
        .conn
        .query_row(
            "SELECT count(*) FROM items i
           JOIN item_specs t ON t.item_id = i.id AND t.key = 'mem_type' AND t.text_value = 'ddr4' COLLATE NOCASE
           JOIN item_specs c ON c.item_id = i.id AND c.key = 'capacity_gb' AND c.num_value >= 16
         WHERE i.deleted = 0",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hits, 1);
    let fts: String =
        w.c(0).conn.query_row("SELECT item_id FROM items_fts WHERE items_fts MATCH 'ddr4'", [], |r| r.get(0)).unwrap();
    assert_eq!(fts, id);
    w.c(0).set("item", &id, "spec.speed_mhz", Value::Null).unwrap();
    w.sync_all();
    w.assert_converged();
}

// ------------------------------------------------------------------------------------------
// Randomized simulation
// ------------------------------------------------------------------------------------------

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, pct: u64) -> bool {
        self.below(100) < pct
    }
}

fn ids(conn: &Connection, table: &str) -> Vec<String> {
    let mut s = conn.prepare(&format!("SELECT id FROM {table} ORDER BY id")).unwrap();
    s.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
}

fn random_step(w: &mut World, rng: &mut Rng) {
    let n = w.clients.len();
    let i = rng.below(n as u64) as usize;
    w.advance(rng.below(5_000));
    match rng.below(100) {
        0..=9 => w.clients[i].online = !w.clients[i].online,
        10..=24 => {
            if w.clients[i].online {
                let lose = rng.chance(15);
                let _ = w.sync_with(i, lose);
            }
        }
        _ => {
            let items = ids(&w.clients[i].replica.conn, "items");
            let locs = ids(&w.clients[i].replica.conn, "locations");
            let r = &mut w.clients[i].replica;
            let pick = |v: &Vec<String>, rng: &mut Rng| v[rng.below(v.len() as u64) as usize].clone();
            match rng.below(12) {
                0 | 1 => {
                    r.create(
                        "item",
                        &[
                            ("name", json!(format!("part-{}", rng.below(1000)))),
                            ("tracking", json!("stock")),
                            ("qty", json!(rng.below(20))),
                        ],
                    )
                    .unwrap();
                }
                2 => {
                    r.create("location", &[("name", json!(format!("bin-{}", rng.below(100)))), ("kind", json!("bin"))])
                        .unwrap();
                }
                _ if items.is_empty() => {}
                3 | 4 => {
                    r.set("item", &pick(&items, rng), "name", json!(format!("renamed-{}", rng.below(5)))).unwrap();
                }
                5 | 6 => {
                    r.delta("item", &pick(&items, rng), "qty", rng.below(7) as i64 - 3).unwrap();
                }
                7 => {
                    r.set("item", &pick(&items, rng), "qty", json!(rng.below(30))).unwrap();
                }
                8 => {
                    r.set("item", &pick(&items, rng), "spec.capacity_gb", json!([8, 16, 32][rng.below(3) as usize]))
                        .unwrap();
                }
                9 if !locs.is_empty() => {
                    r.set("item", &pick(&items, rng), "location_id", json!(pick(&locs, rng))).unwrap();
                }
                10 => {
                    let id = pick(&items, rng);
                    if rng.chance(50) {
                        r.delete("item", &id).unwrap();
                    } else {
                        r.restore("item", &id).unwrap();
                    }
                }
                _ => {
                    let open: Vec<String> = {
                        let mut s =
                            r.conn.prepare("SELECT id FROM conflicts WHERE status = 'open' ORDER BY id").unwrap();
                        s.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
                    };
                    if !open.is_empty() {
                        let cid = pick(&open, rng);
                        r.resolve_conflict(&cid, rng.chance(50)).unwrap();
                    }
                }
            }
        }
    }
}

#[test]
fn randomized_partitions_converge() {
    let mut total_conflicts = 0;
    for seed in 1..=40u64 {
        let mut w = World::new(4);
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        for c in w.clients.iter() {
            c.skew.store(rng.below(120_000) as i64 - 60_000, Ordering::SeqCst); // ±1 min skew
        }
        for _ in 0..400 {
            random_step(&mut w, &mut rng);
        }
        for c in w.clients.iter_mut() {
            c.online = true;
        }
        w.advance(2 * 60 * 1000);
        w.sync_all();
        for c in &w.clients {
            assert_eq!(c.replica.pending_count().unwrap(), 0, "seed {seed}: outbox drained");
        }
        w.assert_converged();
        total_conflicts += open_conflicts(&w.server.conn)
            + w.server
                .conn
                .query_row::<i64, _, _>("SELECT count(*) FROM conflicts WHERE status != 'open'", [], |r| r.get(0))
                .unwrap();
    }
    assert!(total_conflicts > 0, "simulation should exercise the conflict path");
}

#[test]
fn merge_is_order_independent() {
    // Build a messy history, then replay the server log into fresh replicas in shuffled orders.
    let mut w = World::new(3);
    let mut rng = Rng(0xC0FFEE);
    for _ in 0..300 {
        random_step(&mut w, &mut rng);
    }
    for c in w.clients.iter_mut() {
        c.online = true;
    }
    w.advance(120_000);
    w.sync_all();
    let all = w.server.pull(0, 1_000_000).unwrap().ops;
    let want = snapshot(&w.server.conn);
    for round in 0..5 {
        let mut ops: Vec<Op> = all.iter().map(|s| s.op.clone()).collect();
        for k in (1..ops.len()).rev() {
            ops.swap(k, rng.below(k as u64 + 1) as usize);
        }
        if round == 0 {
            ops.reverse();
        }
        let conn = Connection::open_in_memory().unwrap();
        partslab_core::db::init_client(&conn).unwrap();
        for op in &ops {
            store::apply(&conn, op).unwrap();
            if rng.chance(10) {
                store::apply(&conn, op).unwrap();
            } // duplicate delivery
        }
        assert_eq!(snapshot(&conn), want, "round {round}: replay order changed the result");
    }
}

// ------------------------------------------------------------------------------------------
// Cross-implementation conformance fixtures (consumed by web/src/engine tests)
// ------------------------------------------------------------------------------------------

#[derive(serde::Serialize, serde::Deserialize)]
struct Fixture {
    description: String,
    /// Ops in server log order (includes server-generated conflict ops).
    ops: Vec<Op>,
    /// Expected rows per table, ordered like `snapshot()`, values as JSON.
    tables: std::collections::BTreeMap<String, Vec<Vec<Value>>>,
}

const SNAPSHOT_TABLES: [(&str, &str); 12] = [
    ("locations", "id"),
    ("categories", "id"),
    ("spec_fields", "id"),
    ("items", "id"),
    ("item_specs", "item_id, key"),
    ("purchases", "id"),
    ("rmas", "id"),
    ("loans", "id"),
    ("attachments", "id"),
    ("conflicts", "id"),
    ("field_clock", "entity, entity_id, field"),
    ("counter_deltas", "op_id"),
];

fn snapshot_json(conn: &Connection) -> std::collections::BTreeMap<String, Vec<Vec<Value>>> {
    let mut out = std::collections::BTreeMap::new();
    for (t, order) in SNAPSHOT_TABLES {
        let mut stmt = conn.prepare(&format!("SELECT * FROM {t} ORDER BY {order}")).unwrap();
        let n = stmt.column_count();
        let rows = stmt
            .query_map([], |r| {
                Ok((0..n)
                    .map(|i| match r.get::<_, Sql>(i).unwrap() {
                        Sql::Null => Value::Null,
                        Sql::Integer(v) => json!(v),
                        Sql::Real(v) => json!(v),
                        Sql::Text(s) => json!(s),
                        Sql::Blob(_) => panic!("no blobs in synced tables"),
                    })
                    .collect::<Vec<_>>())
            })
            .unwrap();
        out.insert(t.to_string(), rows.map(|r| r.unwrap()).collect());
    }
    out
}

fn fixtures_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures")
}

/// `PARTSLAB_WRITE_FIXTURES=1 cargo test conformance` regenerates the fixtures; without it the
/// committed fixtures are replayed (forwards and backwards) and must match this engine.
#[test]
fn conformance_fixtures() {
    let dir = fixtures_dir();
    if std::env::var("PARTSLAB_WRITE_FIXTURES").is_ok() {
        std::fs::create_dir_all(&dir).unwrap();
        for (name, seed, steps) in [("random-a", 7u64, 160), ("random-b", 4242u64, 160)] {
            let mut w = World::new(3);
            let mut rng = Rng(seed);
            for _ in 0..steps {
                random_step(&mut w, &mut rng);
            }
            for c in w.clients.iter_mut() {
                c.online = true;
            }
            w.advance(120_000);
            w.sync_all();
            let fx = Fixture {
                description: format!("3 devices, {steps} random offline steps, seed {seed}"),
                ops: w.server.pull(0, 1_000_000).unwrap().ops.into_iter().map(|s| s.op).collect(),
                tables: snapshot_json(&w.server.conn),
            };
            std::fs::write(dir.join(format!("{name}.json")), serde_json::to_string(&fx).unwrap()).unwrap();
        }
        // Every field kind, JSON objects with unordered keys, floats, specs, tombstones.
        let mut w = World::new(2);
        let cat = w.c(0).create("category", &[("name", json!("Memory")), ("sort", json!(3))]).unwrap();
        w.c(0)
            .create(
                "spec_field",
                &[
                    ("category_id", json!(cat)),
                    ("key", json!("mem_type")),
                    ("type", json!("enum")),
                    ("options", json!([{"value": "DDR5", "label": "DDR5", "gen": 5}, {"z": 1, "a": [2, 1]}])),
                ],
            )
            .unwrap();
        let item = w
            .c(1)
            .create(
                "item",
                &[
                    ("name", json!("Kingston Fury Beast")),
                    ("category_id", json!(cat)),
                    ("tracking", json!("unit")),
                    ("spec.capacity_gb", json!(32)),
                    ("spec.voltage", json!(1.35)),
                    ("spec.ecc", json!(false)),
                    ("spec.mem_type", json!("DDR5")),
                ],
            )
            .unwrap();
        w.c(1)
            .create(
                "purchase",
                &[("item_id", json!(item)), ("price_cents", json!(1249900)), ("currency", json!("SEK"))],
            )
            .unwrap();
        let loan =
            w.c(0).create("loan", &[("item_id", json!(item)), ("borrower", json!("Alex")), ("qty", json!(1))]).unwrap();
        w.sync_all();
        w.c(0).set("item", &item, "spec.ecc", Value::Null).unwrap();
        w.c(1).set("item", &item, "notes", json!("tested with MemTest86, 4 passes")).unwrap();
        w.c(1).delta("item", &item, "qty", 2).unwrap();
        w.c(0).delete("loan", &loan).unwrap();
        w.sync_all();
        let fx = Fixture {
            description: "every field kind, JSON objects, floats, specs, tombstones".into(),
            ops: w.server.pull(0, 1_000_000).unwrap().ops.into_iter().map(|s| s.op).collect(),
            tables: snapshot_json(&w.server.conn),
        };
        std::fs::write(dir.join("kitchen-sink.json"), serde_json::to_string_pretty(&fx).unwrap()).unwrap();
    }
    let mut checked = 0;
    for entry in std::fs::read_dir(&dir).expect("shared/fixtures missing: run with PARTSLAB_WRITE_FIXTURES=1") {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let fx: Fixture = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        for reverse in [false, true] {
            let conn = Connection::open_in_memory().unwrap();
            partslab_core::db::init_client(&conn).unwrap();
            let mut ops = fx.ops.clone();
            if reverse {
                ops.reverse();
            }
            for op in &ops {
                store::apply(&conn, op).unwrap();
            }
            assert!(snapshot_json(&conn) == fx.tables, "{} (reverse={reverse}) does not match", path.display());
        }
        checked += 1;
    }
    assert!(checked > 0);
}
