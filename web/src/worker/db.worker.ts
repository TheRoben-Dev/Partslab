/// <reference lib="webworker" />
// Owns the local SQLite database (OPFS, persistent) and the sync loop. The UI thread only
// sends RPCs; all reads/writes happen here so the UI never blocks on SQLite.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { WasmDb } from '../engine/db';
import { computeAlerts } from '../engine/alerts';
import { lend, returnLoan, type LendFields } from '../engine/loans';
import { moveContents, moveLocation } from '../engine/moves';
import { parseCsv } from '../engine/csv';
import { applyImport, guessMapping, planImport, type Target } from '../engine/importer';
import { inventoryCsv, inventoryRows } from '../engine/inventory';
import { assignCodes, resolveScan } from '../engine/codes';
import { newId } from '../engine/replica';
import { getBlob, hasBlob, initBlobs, putBlob, sha256Hex } from './blobs';
import { desktopBase, loadDbFile, saveDbFile } from './desktopStore';
import { getState, Replica, setState } from '../engine/replica';
import { search } from '../engine/search';
import { HttpError, HttpTransport, syncOnce } from '../engine/sync';
import type { Request, SyncStatus, WorkerEvent } from './protocol';
import * as q from './queries';

let replica: Replica;
let persistent = false;
let storage = 'temporary (in memory). Data is lost on reload';
// Desktop: total_changes() at the last save, to write the file only when something changed.
let savedChanges = -1;
let wasmDb: WasmDb;
let sqlite: Awaited<ReturnType<typeof sqlite3InitModule>>;
let syncing = false;
let online = true;
let debounce: ReturnType<typeof setTimeout> | undefined;

const emit = (e: WorkerEvent) => postMessage(e);

async function init() {
  const sqlite3 = await sqlite3InitModule();
  sqlite = sqlite3;
  let db: WasmDb;
  if (desktopBase) {
    const raw = new sqlite3.oo1.DB(':memory:');
    const bytes = await loadDbFile();
    if (bytes?.length) {
      const p = sqlite3.wasm.allocFromTypedArray(bytes);
      // FREEONCLOSE | RESIZEABLE: SQLite owns the buffer and can grow it.
      raw.checkRc(sqlite3.capi.sqlite3_deserialize(raw.pointer!, 'main', p, bytes.length, bytes.length, 1 | 2));
    }
    db = new WasmDb(raw);
    persistent = true;
    storage = 'SQLite file in the app data folder';
  } else try {
    // SAH pool VFS: fast, persistent, needs no COOP/COEP headers. One tab at a time.
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'partslab' });
    db = new WasmDb(new pool.OpfsSAHPoolDb('/partslab.db'));
    persistent = true;
    storage = 'SQLite on OPFS';
  } catch (e) {
    console.warn('OPFS unavailable, using a temporary in-memory database', e);
    db = new WasmDb(new sqlite3.oo1.DB(':memory:'));
  }
  wasmDb = db;
  replica = Replica.open(db);
  await initBlobs();
  await persist();
  setInterval(() => void sync(), 60_000);
  void sync();
}

function status(): SyncStatus {
  const db = replica.db;
  return {
    deviceId: replica.deviceId,
    paired: !!getState(db, 'token'),
    serverUrl: getState(db, 'server_url') ?? null,
    pending: replica.pendingCount(),
    conflicts: db.get<{ n: number }>("SELECT count(*) AS n FROM conflicts WHERE status = 'open' AND deleted = 0")!.n,
    syncing,
    online,
    lastSyncAt: Number(getState(db, 'last_sync_at')) || null,
    lastError: getState(db, 'last_error') || null,
    persistent,
    storage,
    userName: getState(db, 'user_name') || null,
    role: (getState(db, 'role') || null) as SyncStatus['role'],
    alerts: computeAlerts(db).filter((a) => a.severity !== 'low').length,
  };
}

/** Desktop: write the database file if anything changed since the last save. Saves run one at
 * a time, in order, each exporting the latest state, so an older snapshot never lands last. */
let saving: Promise<void> = Promise.resolve();
function persist(): Promise<void> {
  if (!desktopBase) return Promise.resolve();
  saving = saving.catch(() => undefined).then(saveIfChanged);
  return saving;
}
async function saveIfChanged() {
  const raw = wasmDb.raw;
  const n = sqlite.capi.sqlite3_total_changes(raw.pointer);
  if (n === savedChanges) return;
  await saveDbFile(sqlite.capi.sqlite3_js_db_export(raw.pointer));
  savedChanges = n;
}

function changed() {
  emit({ event: 'changed' });
  emit({ event: 'status', status: status() });
  clearTimeout(debounce);
  debounce = setTimeout(() => void sync(), 2000);
}

async function sync(): Promise<SyncStatus> {
  const db = replica.db;
  const url = getState(db, 'server_url');
  const token = getState(db, 'token');
  if (!url || !token || syncing || !online) return status();
  syncing = true;
  emit({ event: 'status', status: status() });
  try {
    await refreshAccount(url, token);
    // Blobs first: an attachment op must never reach other devices before its bytes.
    await uploadBlobs(url, token);
    const stats = await syncOnce(replica, new HttpTransport(url, token));
    await downloadBlobs(url, token);
    setState(db, 'last_sync_at', String(Date.now()));
    if (!stats.rejected) setState(db, 'last_error', '');
    if (stats.applied) emit({ event: 'changed' });
  } catch (e) {
    const msg =
      e instanceof HttpError && e.status === 401
        ? 'This device was unpaired or revoked. Pair it again.'
        : e instanceof HttpError && e.status === 403
          ? 'Your account is read-only (viewer), so changes made on this device cannot be synced.'
          : `Sync failed: ${(e as Error).message}`;
    setState(db, 'last_error', msg);
  } finally {
    syncing = false;
  }
  await persist().catch((e) => setState(db, 'last_error', (e as Error).message));
  const s = status();
  emit({ event: 'status', status: s });
  return s;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Who this device is on the server (name + role); roles can change, so refresh every sync. */
async function refreshAccount(url: string, token: string) {
  const res = await fetch(`${url}/api/v1/me`, { headers: auth(token) }).catch(() => null);
  if (!res?.ok) return;
  const me = (await res.json()) as { user_name: string; role: string };
  setState(replica.db, 'user_name', me.user_name);
  setState(replica.db, 'role', me.role);
}

/** Owner tools (users, devices, pairing codes, tokens) call the server directly: they need it online. */
async function serverApi(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<unknown> {
  const url = getState(replica.db, 'server_url');
  const token = getState(replica.db, 'token');
  if (!url || !token) throw new Error('not paired');
  if (!/^\/api\/v1\/(users|devices|pairing-codes|tokens|me|server)(\/|$)/.test(path)) throw new Error('not an account endpoint');
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { ...auth(token), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const out = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error((out as { error?: string } | null)?.error ?? `server said ${res.status}`);
  return out;
}

async function uploadBlobs(url: string, token: string) {
  const db = replica.db;
  for (const { sha256 } of db.all<{ sha256: string }>("SELECT sha256 FROM blob_queue WHERE direction = 'up' LIMIT 50")) {
    const bytes = await getBlob(sha256);
    if (!bytes) {
      db.run('DELETE FROM blob_queue WHERE sha256 = ?1', [sha256]);
      continue;
    }
    const res = await fetch(`${url}/api/v1/blobs/${sha256}`, { method: 'PUT', headers: auth(token), body: bytes });
    if (!res.ok) throw new Error(`blob upload failed (${res.status})`);
    db.run('DELETE FROM blob_queue WHERE sha256 = ?1', [sha256]);
  }
}

/** Full local copy: fetch every attachment blob this device doesn't have yet (a few per sync). */
async function downloadBlobs(url: string, token: string) {
  const missing = replica.db
    .all<{ sha256: string }>('SELECT DISTINCT sha256 FROM attachments WHERE deleted = 0 AND sha256 IS NOT NULL')
    .filter((r) => !hasBlob(r.sha256))
    .slice(0, 25);
  for (const { sha256 } of missing) await fetchBlob(url, token, sha256).catch(() => undefined);
}

async function fetchBlob(url: string, token: string, sha: string): Promise<ArrayBuffer | null> {
  const res = await fetch(`${url}/api/v1/blobs/${sha}`, { headers: auth(token) });
  if (!res.ok) return null;
  const bytes = await res.arrayBuffer();
  if ((await sha256Hex(bytes)) !== sha) return null;
  await putBlob(sha, bytes);
  return bytes;
}

async function readBlob(sha: string): Promise<ArrayBuffer | null> {
  const local = await getBlob(sha);
  if (local) return local;
  const url = getState(replica.db, 'server_url');
  const token = getState(replica.db, 'token');
  return url && token && online ? fetchBlob(url, token, sha).catch(() => null) : null;
}

async function addAttachment(ownerType: string, ownerId: string, kind: string, filename: string, mime: string, bytes: ArrayBuffer) {
  const sha = await sha256Hex(bytes);
  await putBlob(sha, bytes);
  const db = replica.db;
  db.run("INSERT OR IGNORE INTO blob_queue(sha256, direction) VALUES (?1, 'up')", [sha]);
  const sort = db.get<{ n: number }>('SELECT count(*) AS n FROM attachments WHERE owner_type = ?1 AND owner_id = ?2', [ownerType, ownerId])!.n;
  return mutate(() =>
    replica.create('attachment', { owner_type: ownerType, owner_id: ownerId, kind, sha256: sha, mime, size: bytes.byteLength, filename, sort }),
  );
}

function listAttachments(ownerType: string, ownerId: string) {
  return replica.db.all<{ id: string; kind: string; sha256: string; mime: string; size: number; filename: string | null }>(
    'SELECT id, kind, sha256, mime, size, filename FROM attachments WHERE owner_type = ?1 AND owner_id = ?2 AND deleted = 0 ORDER BY sort, id',
    [ownerType, ownerId],
  );
}

/** Label data for the given places/items, assigning short codes to anything without one. */
function labelEntries(locationIds: string[], itemIds: string[]) {
  const db = replica.db;
  const locCodes = assignCodes(db, 'location', locationIds);
  const itemCodes = assignCodes(db, 'item', itemIds);
  if (locCodes.size || itemCodes.size) {
    mutate(() =>
      db.tx(() => {
        for (const [id, code] of locCodes) replica.set('location', id, 'code', code);
        for (const [id, code] of itemCodes) replica.set('item', id, 'label_code', code);
      }),
    );
  }
  const out: { code: string; title: string; subtitle: string }[] = [];
  for (const id of locationIds) {
    const l = db.get<{ name: string | null; code: string }>('SELECT name, code FROM locations WHERE id = ?1', [id]);
    if (l) out.push({ code: l.code, title: l.name ?? '', subtitle: q.locationPath(db, id).slice(0, -1).map((p) => p.name).join(' / ') });
  }
  for (const id of itemIds) {
    const i = db.get<{ name: string | null; label_code: string; location_id: string | null }>(
      'SELECT name, label_code, location_id FROM items WHERE id = ?1',
      [id],
    );
    if (i) out.push({ code: i.label_code, title: i.name ?? '', subtitle: q.locationPath(db, i.location_id).map((p) => p.name).join(' / ') });
  }
  return out;
}

type ImportOpts = { hasHeader: boolean; defaultCurrency: string };

/** Parse + plan without writing. `mapping` null = guess from the header row. */
function importPreview(text: string, mapping: Target[] | null, opts: ImportOpts) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error('the file has no rows');
  const width = Math.max(...rows.map((r) => r.length));
  const headers = opts.hasHeader ? rows[0] : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  const map = mapping ?? (opts.hasHeader ? guessMapping(headers) : headers.map((_, i) => (i === 0 ? 'name' : '') as Target));
  const plan = planImport(replica, rows, map, opts);
  return {
    headers,
    mapping: map,
    sample: (opts.hasHeader ? rows.slice(1) : rows).slice(0, 8),
    counts: plan.counts,
    newLocations: plan.newLocations,
    newCategories: plan.newCategories,
    skipped: plan.rows.filter((r) => r.action === 'skip').slice(0, 50).map((r) => ({ line: r.line, reason: r.reason ?? '' })),
  };
}

function importApply(text: string, mapping: Target[], opts: ImportOpts) {
  const plan = planImport(replica, parseCsv(text), mapping, opts);
  return mutate(() => applyImport(replica, plan));
}

async function pair(serverUrl: string, code: string, deviceName: string) {
  const url = new URL(serverUrl).origin;
  const res = await fetch(`${url}/api/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: code.trim(), device_name: deviceName, device_id: replica.deviceId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `pairing failed (${res.status})`);
  setState(replica.db, 'server_url', url);
  setState(replica.db, 'token', body.token);
  setState(replica.db, 'role', '');
  setState(replica.db, 'user_name', '');
  setState(replica.db, 'last_error', '');
  return sync();
}

function mutate<T>(fn: () => T): T {
  if (getState(replica.db, 'role') === 'viewer') throw new Error('Your account is read-only (viewer). Ask an owner for editor access.');
  const out = fn();
  changed();
  return out;
}

const api = {
  init,
  status: () => status(),
  sync,
  pair,
  setOnline: (v: boolean) => {
    online = v;
    if (v) void sync();
    emit({ event: 'status', status: status() });
  },
  search: (query: string) => search(replica.db, query),
  getItem: (id: string) => q.getItem(replica.db, id),
  listLocations: () => q.listLocations(replica.db),
  locationContents: (id: string) => q.locationContents(replica.db, id),
  listCategories: () => q.listCategories(replica.db),
  specFieldsFor: (categoryId: string | null) => q.specFieldsFor(replica.db, categoryId),
  listConflicts: () => q.listConflicts(replica.db),
  create: (entity: string, fields: Record<string, unknown>) => mutate(() => replica.create(entity, fields)),
  update: (entity: string, id: string, fields: Record<string, unknown>) =>
    mutate(() => replica.update(entity, id, fields)),
  remove: (entity: string, id: string) => mutate(() => void replica.delete(entity, id)),
  restore: (entity: string, id: string) => mutate(() => void replica.restore(entity, id)),
  adjustQty: (id: string, amount: number) => mutate(() => void replica.delta('item', id, 'qty', amount)),
  resolveConflict: (id: string, takeLoser: boolean) => mutate(() => replica.resolveConflict(id, takeLoser)),
  addAttachment,
  listAttachments,
  readBlob,
  resolveScan: (text: string) => resolveScan(replica.db, text),
  labelEntries,
  alerts: () => computeAlerts(replica.db),
  itemRecords: (itemId: string) => q.itemRecords(replica.db, itemId),
  serverApi,
  importPreview,
  importApply,
  inventory: (locationId: string | null) => inventoryRows(replica.db, locationId),
  inventoryCsv: (locationId: string | null) => inventoryCsv(inventoryRows(replica.db, locationId)),
  moveLocation: (id: string, parentId: string | null) => mutate(() => moveLocation(replica, id, parentId)),
  moveContents: (from: string, to: string) => mutate(() => moveContents(replica, from, to)),
  lend: (itemId: string, fields: LendFields) => mutate(() => lend(replica, itemId, fields)),
  returnLoan: (loanId: string) => mutate(() => returnLoan(replica, loanId)),
  newId: () => newId(),
};

export type Api = typeof api;

let ready: Promise<void> | undefined;
onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    ready ??= init();
    await ready;
    const fn = api[data.method as keyof Api] as (...a: unknown[]) => unknown;
    if (!fn) throw new Error(`unknown method ${data.method}`);
    const result = await fn(...data.args);
    await persist(); // on disk before the UI hears "done"
    postMessage({ id: data.id, result });
  } catch (e) {
    postMessage({ id: data.id, error: (e as Error).message ?? String(e) });
  }
};
