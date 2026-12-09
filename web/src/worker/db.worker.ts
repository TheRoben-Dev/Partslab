/// <reference lib="webworker" />
// Owns the local SQLite database (OPFS, persistent) and the sync loop. The UI thread only
// sends RPCs; all reads/writes happen here so the UI never blocks on SQLite.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { WasmDb } from '../engine/db';
import { getState, Replica, setState } from '../engine/replica';
import { search } from '../engine/search';
import { HttpError, HttpTransport, syncOnce } from '../engine/sync';
import type { Request, SyncStatus, WorkerEvent } from './protocol';
import * as q from './queries';

let replica: Replica;
let persistent = false;
let syncing = false;
let online = true;
let debounce: ReturnType<typeof setTimeout> | undefined;

const emit = (e: WorkerEvent) => postMessage(e);

async function init() {
  const sqlite3 = await sqlite3InitModule();
  let db: WasmDb;
  try {
    // SAH pool VFS: fast, persistent, needs no COOP/COEP headers. One tab at a time.
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'partslab' });
    db = new WasmDb(new pool.OpfsSAHPoolDb('/partslab.db'));
    persistent = true;
  } catch (e) {
    console.warn('OPFS unavailable, using a temporary in-memory database', e);
    db = new WasmDb(new sqlite3.oo1.DB(':memory:'));
  }
  replica = Replica.open(db);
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
  };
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
    const stats = await syncOnce(replica, new HttpTransport(url, token));
    setState(db, 'last_sync_at', String(Date.now()));
    if (!stats.rejected) setState(db, 'last_error', '');
    if (stats.applied) emit({ event: 'changed' });
  } catch (e) {
    const msg =
      e instanceof HttpError && e.status === 401
        ? 'This device was unpaired or revoked. Pair it again.'
        : `Sync failed: ${(e as Error).message}`;
    setState(db, 'last_error', msg);
  } finally {
    syncing = false;
  }
  const s = status();
  emit({ event: 'status', status: s });
  return s;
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
  setState(replica.db, 'last_error', '');
  return sync();
}

function mutate<T>(fn: () => T): T {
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
};

export type Api = typeof api;

let ready: Promise<void> | undefined;
onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    ready ??= init();
    await ready;
    const fn = api[data.method as keyof Api] as (...a: unknown[]) => unknown;
    if (!fn) throw new Error(`unknown method ${data.method}`);
    postMessage({ id: data.id, result: await fn(...data.args) });
  } catch (e) {
    postMessage({ id: data.id, error: (e as Error).message ?? String(e) });
  }
};
