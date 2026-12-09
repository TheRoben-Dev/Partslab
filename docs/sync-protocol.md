# Partslab sync protocol (v1)

Reference implementation: `shared/core/src/{hlc,op,store,server,client,sync}.rs`.
Tests: `shared/core/tests/sim.rs`, `server/tests/http.rs`.

## Concepts

* **Op**: one change to one field of one entity. Ops are immutable and identified by a
  device-generated UUIDv7 `op_id` (the idempotency key).
* **HLC** (hybrid logical clock): `<unix ms, 13 digits>-<counter, 6 digits>-<node>`, where node
  is the device id without dashes. String order equals logical order. Every replica ticks on
  local edits and observes every HLC it receives, so causality survives wall-clock skew.
* **Server sequence** (`seq`): SQLite `INTEGER PRIMARY KEY AUTOINCREMENT` on the server's `ops`
  table. With SQLite's single writer, seq order is commit order, so a cursor never skips.
* **Field version**: `field_clock(entity, entity_id, field) → (hlc, op_id, device_id, value)`,
  the winning write for every field, kept on every replica.

## Op format

```json
{ "op_id": "0193a4c2-…", "device_id": "0193a4c1-…", "hlc": "1765000000123-000000-0193a4c1…",
  "entity": "item", "entity_id": "0193a4c2-…", "field": "name",
  "kind": "set", "value": "Kingston Fury 2x8GB", "prev": "1764990000000-000003-…" }

{ …, "field": "qty", "kind": "delta", "amount": -2 }
```

* `set`: field-level assignment. `value` is JSON (`null` clears). `prev` is the HLC of the
  field version the device had when the user edited (absent if the field was unset).
* `delta`: additive change, only on counter fields (`items.qty`).
* Fields are those in the entity registry (`schema.rs`), plus `spec.<key>` on items.
* Create = a set of `set` ops on a new id. Delete = `set deleted true`. Restore = `set deleted false`.

## Merge rules (every replica, `store::apply`)

1. **Set**: apply iff `op.hlc > field_clock.hlc` (or no version yet). Otherwise ignore.
   Re-delivery of the same op is a no-op (equal HLC).
2. **Delta**: insert into `counter_deltas` keyed by `op_id` (re-delivery ignored).
3. **Counter value** = LWW base (last `set` on the field, i.e. a recount; 0 if none)
   + sum of deltas whose HLC is newer than the base.
   Concurrent "used 2" and "used 1" give −3. A recount supersedes deltas stamped before it.
4. Rows are created implicitly by the first op that mentions them; columns are nullable.

These rules are commutative, associative and idempotent: any two replicas that have received the
same set of ops hold identical tables, whatever the order. `merge_is_order_independent` replays a
random history in shuffled orders with duplicate delivery and checks byte-identical state.

## Push

`POST /api/v1/sync/push`, `Authorization: Bearer <device token>`

```json
{ "ops": [ <op>, … ] }            // ≤ 5000 per request; client sends ≤ 500
→ { "results": [ { "op_id": "…", "status": "accepted", "seq": 42 },
                 { "op_id": "…", "status": "duplicate" },
                 { "op_id": "…", "status": "rejected", "reason": "clock_skew" } ],
    "server_hlc": "…" }
```

The whole batch commits in one transaction. Per op, the server:

1. rejects it if `device_id` or the HLC node is not the authenticated device's;
2. returns `duplicate` if `op_id` is already in the log (lost-response retry);
3. rejects `clock_skew` if `hlc.ms` is more than 5 minutes ahead of server time (the client
   keeps the op queued and retries; the UI shows "device clock is wrong");
4. validates entity, field, value type, and that the field is client-writable;
5. runs conflict detection (below), appends to `ops` (assigning `seq`), applies to its tables.

Client: drop `accepted` and `duplicate` ops from the outbox; keep `clock_skew`; drop other
rejections and record `last_error` (they can never succeed; client-side validation uses the same
code, so this only happens across version skew).

## Pull

`GET /api/v1/sync/pull?after=<cursor>&limit=<n≤1000>`

```json
→ { "ops": [ { "seq": 43, <op> }, … ], "cursor": 97, "has_more": false, "server_hlc": "…" }
```

The client applies a page and stores the new cursor **in the same local transaction**, then
repeats while `has_more`. Its own ops come back too and are ignored by the merge rules.

## Sync loop (`sync::sync_once`)

1. Push the outbox in batches of 500 until empty (or only clock-skewed ops remain).
2. Pull pages from the cursor until `has_more = false`.

Triggered on: app start, reconnect (`online` event / Tailscale reachable), 2 s after a local
edit (debounced), every 60 s while open, and manual pull-to-refresh. Any step may fail and
simply be retried: pushes are idempotent and the cursor only moves with committed data.

Sync status indicator states: `synced` · `syncing` · `offline (n pending)` · `error: …` ·
`n conflicts to review`.

## True conflicts

A conflict is recorded when a pushed `set` targets a field whose current version:

* came from a **different device** (not the server), and
* is **not** the version the author saw (`op.prev != field_clock.hlc`), and
* holds a **different value**.

That is exactly "same field, both edited without seeing each other". Different fields on the
same item merge silently; deltas never conflict; two devices setting the same value do not
conflict. LWW still decides the value immediately (higher HLC wins) so data is never blocked.

The server then writes a `conflict` entity as ordinary ops authored by device `server`
(entity, entity_id, field, winner/loser op, value, device, `status = open`). All devices receive
it through pull, so every device shows the same review list. If an open conflict already exists
for that field it is updated instead of duplicated.

Resolution (any device, also offline): **keep** = `set conflict.status 'kept'`; **use other
value** = `set <field> <loser value>` (fresh HLC, `prev` = current, so it wins and is not itself a
conflict) + `set conflict.status 'replaced'`.

## Clocks

* HLC counter overflow rolls into the next millisecond; HLC never goes backwards across
  restarts (last HLC is persisted in `sync_state`).
* Devices up to 5 minutes fast are accepted. A slow device is fine: once it has synced, its HLC
  is ahead of everything it has seen, so its new edits still win over older ones
  (`slow_clock_still_wins_after_it_has_seen_newer_edits`).

## Attachments

Bytes are content-addressed: `PUT /api/v1/blobs/<sha256>` (server verifies the hash, max 32 MB,
idempotent) and `GET` the same path (immutable caching). Metadata rows sync as ops. Clients queue
uploads in `blob_queue` and push the blob before the op that references it when online; a
missing blob shows a placeholder until it arrives.

## Pairing

`partslabd pair --url https://<host>.<tailnet>.ts.net` prints a QR for
`https://<host>/#/pair?code=XXXX-XXXX-XX` (single use, 10 minutes).
`POST /api/v1/pair {code, device_name, device_id?}` → `{device_id, user_id, token}`.

Devices are offline-first, so a new device creates its own UUID on first launch and can be used
(and queue ops stamped with that id) before it is ever paired. It sends that id when pairing and
the token is bound to it; the server refuses an id that is already paired (409).

## Test coverage

| Scenario | Test |
|---|---|
| Concurrent offline qty changes add up | `offline_qty_deltas_add_up` |
| Edits to different fields merge, no conflict | `different_fields_merge_without_conflict` |
| Same field offline → LWW + one conflict on every device → resolve | `same_field_offline_edit_surfaces_one_conflict_then_resolves` |
| Edit after seeing the other edit is not a conflict | `sequential_edits_are_not_conflicts` |
| Concurrent recounts conflict, deltas never | `concurrent_recounts_conflict_but_deltas_never_do` |
| Recount vs. older/newer deltas | `recount_supersedes_older_deltas_only` |
| Tombstones, FTS cleanup, restore keeps concurrent edit | `delete_is_a_tombstone_and_restore_works` |
| Response lost after commit → retry counted once | `lost_push_response_is_idempotent` |
| Fast clock rejected, retried later | `future_clock_is_rejected_until_it_is_plausible` |
| Slow clock keeps causality | `slow_clock_still_wins_after_it_has_seen_newer_edits` |
| Server-owned fields / impersonation rejected | `server_rejects_writes_to_server_owned_fields_and_foreign_devices` |
| Spec filtering + FTS | `spec_values_are_materialized_for_filtering` |
| 40 seeds × 4 devices × 400 random steps, partitions, skew ±1 min, 15% lost responses, conflict resolutions → identical state | `randomized_partitions_converge` |
| Shuffled + duplicated replay of the log → identical state | `merge_is_order_independent` |
| HTTP pairing, auth, push/pull between two devices | `pair_push_pull_roundtrip_between_two_devices` |
| Blob hash check, auth, path traversal | `blobs_are_content_addressed_and_authenticated` |
| Backup is a restorable DB + blob mirror | `backup_produces_restorable_copy` |
