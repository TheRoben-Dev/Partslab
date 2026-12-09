import { describe, expect, it } from 'vitest';
import { canonicalJson } from './json';
import { Replica } from './replica';
import { syncOnce, type Transport } from './sync';
import { memoryDb } from './testdb';
import type { Op, PullResponse, PushRequest, PushResponse, SeqOp } from './types';

/** Tiny in-memory stand-in for partslabd: dedupe by op_id, assign seq, optional skew check. */
class FakeServer implements Transport {
  log: SeqOp[] = [];
  now = 1_765_000_000_000;
  failNextPushResponse = false;

  async push(req: PushRequest): Promise<PushResponse> {
    const results = req.ops.map((op: Op) => {
      if (this.log.some((s) => s.op_id === op.op_id)) return { op_id: op.op_id, status: 'duplicate' as const };
      if (Number(op.hlc.slice(0, 13)) > this.now + 300_000) {
        return { op_id: op.op_id, status: 'rejected' as const, reason: 'clock_skew' };
      }
      const seq = this.log.length + 1;
      this.log.push({ seq, ...op } as SeqOp);
      return { op_id: op.op_id, status: 'accepted' as const, seq };
    });
    if (this.failNextPushResponse) {
      this.failNextPushResponse = false;
      throw new Error('connection reset');
    }
    return { results, server_hlc: `${this.now}`.padStart(13, '0') + '-000000-server' };
  }

  async pull(after: number, limit: number): Promise<PullResponse> {
    const ops = this.log.filter((s) => s.seq > after).slice(0, limit);
    return {
      ops,
      cursor: ops.at(-1)?.seq ?? after,
      has_more: this.log.filter((s) => s.seq > after).length > limit,
      server_hlc: `${this.now}`.padStart(13, '0') + '-000000-server',
    };
  }
}

async function replica(server: FakeServer, skew = 0) {
  return Replica.open(await memoryDb(), () => server.now + skew);
}

describe('replica + sync loop', () => {
  it('canonical JSON sorts keys like serde_json', () => {
    expect(canonicalJson({ z: 1, a: [{ y: true, b: null }], m: 'x' })).toBe('{"a":[{"b":null,"y":true}],"m":"x","z":1}');
  });

  it('two devices converge, deltas add up, no-op updates create no ops', async () => {
    const s = new FakeServer();
    const a = await replica(s);
    const b = await replica(s);
    const id = a.create('item', { name: 'SATA cable', tracking: 'stock', qty: 10 });
    await syncOnce(a, s);
    await syncOnce(b, s);
    a.delta('item', id, 'qty', -3);
    b.delta('item', id, 'qty', -2);
    b.update('item', id, { name: 'SATA cable' }); // unchanged
    expect(b.pendingCount()).toBe(1);
    await syncOnce(a, s);
    await syncOnce(b, s);
    await syncOnce(a, s);
    for (const r of [a, b]) expect(r.db.get<{ qty: number }>('SELECT qty FROM items WHERE id = ?1', [id])!.qty).toBe(5);
  });

  it('keeps ops queued when the push response is lost, and dedupes on retry', async () => {
    const s = new FakeServer();
    const a = await replica(s);
    a.create('location', { name: 'Garage' });
    s.failNextPushResponse = true;
    await expect(syncOnce(a, s)).rejects.toThrow('connection reset');
    expect(a.pendingCount()).toBe(1);
    await syncOnce(a, s);
    expect(a.pendingCount()).toBe(0);
    expect(s.log).toHaveLength(1);
  });

  it('retains clock-skewed ops until the server accepts them', async () => {
    const s = new FakeServer();
    const a = await replica(s, 10 * 60_000);
    a.create('location', { name: 'Desk' });
    await syncOnce(a, s);
    expect(a.pendingCount()).toBe(1);
    s.now += 6 * 60_000;
    await syncOnce(a, s);
    expect(a.pendingCount()).toBe(0);
  });

  it('device id persists across reopen and HLC never goes backwards', async () => {
    const s = new FakeServer();
    const db = await memoryDb();
    const a = Replica.open(db, () => s.now);
    const op1 = a.create('location', { name: 'Shelf' });
    const a2 = Replica.open(db, () => s.now - 60_000); // clock went back
    expect(a2.deviceId).toBe(a.deviceId);
    const op2 = a2.set('location', op1, 'name', 'Shelf 2');
    expect(op2.hlc > a.pending(10)[0].hlc).toBe(true);
  });
});
