// Messages between the UI thread and the DB worker.
export interface SyncStatus {
  deviceId: string;
  paired: boolean;
  serverUrl: string | null;
  pending: number;
  conflicts: number;
  syncing: boolean;
  online: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  persistent: boolean;
  /** Where this device keeps its data, for the Sync screen. */
  storage: string;
  /** Server account of this device (null until the first sync after pairing). */
  userName: string | null;
  role: 'owner' | 'editor' | 'viewer' | null;
  /** Open alerts that need attention (high + medium severity). */
  alerts: number;
}

export type WorkerEvent = { event: 'changed' } | { event: 'status'; status: SyncStatus };
export type Request = { id: number; method: string; args: unknown[] };
export type Response = { id: number; result?: unknown; error?: string };
