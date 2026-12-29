// UI-side handle on the DB worker: typed RPC plus reactive sync status.
import type { Api } from '../worker/db.worker';
import type { Response, SyncStatus, WorkerEvent } from '../worker/protocol';

const worker = new Worker(new URL('../worker/db.worker.ts', import.meta.url), { type: 'module' });
let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const listeners = new Set<() => void>();

export const sync = $state<{ status: SyncStatus | null }>({ status: null });
/** Viewers can look but not change anything: hide or disable every control that writes. */
export const readOnly = () => sync.status?.role === 'viewer';
/** Bumped whenever local data changes; views re-query when it changes. */
export const data = $state({ version: 0 });

worker.onmessage = ({ data: msg }: MessageEvent<Response | WorkerEvent>) => {
  if ('event' in msg) {
    if (msg.event === 'status') sync.status = msg.status;
    else {
      data.version++;
      listeners.forEach((l) => l());
    }
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.error !== undefined) p.reject(new Error(msg.error));
  else p.resolve(msg.result);
};

type Fn = (...args: never[]) => unknown;
type Remote = { [K in keyof Api]: Api[K] extends Fn ? (...a: Parameters<Api[K]>) => Promise<Awaited<ReturnType<Api[K]>>> : never };

export const db = new Proxy({} as Remote, {
  get: (_, method: string) =>
    (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, method, args });
      }),
});

addEventListener('online', () => void db.setOnline(true));
addEventListener('offline', () => void db.setOnline(false));
void db.status().then((s) => (sync.status = s));
void db.setOnline(navigator.onLine);
