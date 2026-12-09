// Client replica: port of shared/core/src/client.rs.
import { v7 as uuidv7 } from 'uuid';
import type { Db } from './db';
import { Clock } from './hlc';
import { SCHEMA_SQL, SCHEMA_VERSION, EngineError } from './schema';
import { apply, fieldVersion, validate } from './store';
import { REJECT_CLOCK_SKEW, type Op, type PullResponse, type PushResponse } from './types';

export type WallClock = () => number;

export function newId(): string {
  return uuidv7();
}

export function initClient(db: Db) {
  db.execScript('PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;');
  db.execScript(SCHEMA_SQL.entities);
  db.execScript(SCHEMA_SQL.client);
  db.run(
    "INSERT INTO meta(key, value) VALUES ('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [String(SCHEMA_VERSION)],
  );
}

export function getState(db: Db, key: string): string | undefined {
  return db.get<{ value: string }>('SELECT value FROM sync_state WHERE key = ?1', [key])?.value;
}

export function setState(db: Db, key: string, value: string) {
  db.run(
    'INSERT INTO sync_state(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
  );
}

export class Replica {
  private clock: Clock;

  constructor(
    readonly db: Db,
    readonly deviceId: string,
    private wall: WallClock = Date.now,
  ) {
    initClient(db);
    this.clock = new Clock(deviceId, getState(db, 'hlc'));
    setState(db, 'device_id', deviceId);
  }

  /** Opens the replica with the device id stored in the DB, creating one on first launch. */
  static open(db: Db, wall: WallClock = Date.now): Replica {
    initClient(db);
    return new Replica(db, getState(db, 'device_id') ?? newId(), wall);
  }

  private stamp(): string {
    const h = this.clock.tick(this.wall());
    setState(this.db, 'hlc', h);
    return h;
  }

  private commitLocal(op: Op): Op {
    validate(op);
    return this.db.tx(() => {
      apply(this.db, op);
      this.db.run('INSERT INTO outbox(op_id, op) VALUES (?1, ?2)', [op.op_id, JSON.stringify(op)]);
      return op;
    });
  }

  set(entityName: string, id: string, field: string, value: unknown): Op {
    const prev = fieldVersion(this.db, entityName, id, field)?.hlc;
    const op: Op = {
      op_id: newId(),
      device_id: this.deviceId,
      hlc: this.stamp(),
      entity: entityName,
      entity_id: id,
      field,
      kind: 'set',
      value: value ?? null,
      ...(prev ? { prev } : {}),
    };
    return this.commitLocal(op);
  }

  delta(entityName: string, id: string, field: string, amount: number): Op {
    return this.commitLocal({
      op_id: newId(),
      device_id: this.deviceId,
      hlc: this.stamp(),
      entity: entityName,
      entity_id: id,
      field,
      kind: 'delta',
      amount,
    });
  }

  /** Several fields of one entity atomically (one transaction, one op per field). */
  update(entityName: string, id: string, fields: Record<string, unknown>): void {
    this.db.tx(() => {
      for (const [f, v] of Object.entries(fields)) {
        const cur = fieldVersion(this.db, entityName, id, f);
        // Skip no-op writes so saving an unchanged form does not create ops or conflicts.
        if (cur && JSON.stringify(cur.value) === JSON.stringify(v ?? null)) continue;
        this.set(entityName, id, f, v);
      }
    });
  }

  create(entityName: string, fields: Record<string, unknown>): string {
    const id = newId();
    this.db.tx(() => {
      const entries = Object.entries(fields);
      if (entries.length === 0) this.set(entityName, id, 'deleted', false);
      for (const [f, v] of entries) this.set(entityName, id, f, v);
    });
    return id;
  }

  delete(entityName: string, id: string) {
    return this.set(entityName, id, 'deleted', true);
  }

  restore(entityName: string, id: string) {
    return this.set(entityName, id, 'deleted', false);
  }

  resolveConflict(conflictId: string, takeLoser: boolean) {
    const c = this.db.get<{ entity: string; entity_id: string; field: string; loser_value: string | null }>(
      'SELECT entity, entity_id, field, loser_value FROM conflicts WHERE id = ?1',
      [conflictId],
    );
    if (!c) throw new EngineError('invalid_op', `no conflict ${conflictId}`);
    this.db.tx(() => {
      if (takeLoser) this.set(c.entity, c.entity_id, c.field, c.loser_value == null ? null : JSON.parse(c.loser_value));
      this.set('conflict', conflictId, 'status', takeLoser ? 'replaced' : 'kept');
    });
  }

  pending(limit: number): Op[] {
    return this.db
      .all<{ op: string }>('SELECT op FROM outbox ORDER BY local_seq LIMIT ?1', [limit])
      .map((r) => JSON.parse(r.op) as Op);
  }

  pendingCount(): number {
    return this.db.get<{ n: number }>('SELECT count(*) AS n FROM outbox')!.n;
  }

  ack(resp: PushResponse): number {
    this.clock.observe(resp.server_hlc, this.wall());
    let rejected = 0;
    this.db.tx(() => {
      for (const r of resp.results) {
        let drop = true;
        if (r.status === 'rejected') {
          if (r.reason === REJECT_CLOCK_SKEW) drop = false;
          else {
            rejected++;
            setState(this.db, 'last_error', `op ${r.op_id} rejected: ${r.reason}`);
          }
        }
        if (drop) this.db.run('DELETE FROM outbox WHERE op_id = ?1', [r.op_id]);
      }
      setState(this.db, 'hlc', this.clock.last());
    });
    return rejected;
  }

  applyRemote(resp: PullResponse): number {
    const wall = this.wall();
    let applied = 0;
    this.db.tx(() => {
      for (const sop of resp.ops) {
        this.clock.observe(sop.hlc, wall);
        try {
          if (apply(this.db, sop as Op) === 'applied') applied++;
        } catch (e) {
          // A newer server may know entities/fields this build does not: skip, don't wedge.
          if (e instanceof EngineError && (e.code === 'unknown_entity' || e.code === 'unknown_field')) continue;
          throw e;
        }
      }
      this.clock.observe(resp.server_hlc, wall);
      setState(this.db, 'cursor', String(resp.cursor));
      setState(this.db, 'hlc', this.clock.last());
    });
    return applied;
  }

  cursor(): number {
    return Number(getState(this.db, 'cursor') ?? 0);
  }
}
