// Transport-agnostic sync loop: port of shared/core/src/sync.rs, plus the HTTP transport.
import type { Replica } from './replica';
import type { PullResponse, PushRequest, PushResponse } from './types';

export const PUSH_BATCH = 500;
export const PULL_PAGE = 1000;

export interface Transport {
  push(req: PushRequest): Promise<PushResponse>;
  pull(after: number, limit: number): Promise<PullResponse>;
}

export interface SyncStats {
  pushed: number;
  rejected: number;
  pulled: number;
  applied: number;
}

export async function syncOnce(replica: Replica, transport: Transport): Promise<SyncStats> {
  const stats: SyncStats = { pushed: 0, rejected: 0, pulled: 0, applied: 0 };
  for (;;) {
    const ops = replica.pending(PUSH_BATCH);
    if (ops.length === 0) break;
    const resp = await transport.push({ ops });
    stats.rejected += replica.ack(resp);
    stats.pushed += ops.length;
    if (replica.pendingCount() >= ops.length && resp.results.every((r) => r.status === 'rejected')) break;
  }
  for (;;) {
    const resp = await transport.pull(replica.cursor(), PULL_PAGE);
    stats.pulled += resp.ops.length;
    stats.applied += replica.applyRemote(resp);
    if (!resp.has_more) break;
  }
  return stats;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class HttpTransport implements Transport {
  constructor(
    private baseUrl: string,
    private token: string,
    private timeoutMs = 20_000,
  ) {}

  private async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(new URL(path, this.baseUrl), {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', ...init.headers },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new HttpError(res.status, body.error ?? res.statusText);
    }
    return res.json() as Promise<T>;
  }

  push(req: PushRequest) {
    return this.req<PushResponse>('/api/v1/sync/push', { method: 'POST', body: JSON.stringify(req) });
  }

  pull(after: number, limit: number) {
    return this.req<PullResponse>(`/api/v1/sync/pull?after=${after}&limit=${limit}`);
  }
}
