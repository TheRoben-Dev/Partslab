// Merge engine: a line-by-line port of shared/core/src/store.rs. Must stay byte-compatible;
// store.test.ts replays the Rust-generated conformance fixtures to prove it.
import type { Db, SqlValue } from './db';
import { canonicalJson } from './json';
import { checkValue, entity, EngineError, resolve, type EntityDef, type FieldKind, type FieldRef } from './schema';
import type { Op } from './types';

export interface FieldVersion {
  hlc: string;
  op_id: string;
  device_id: string;
  value: unknown;
}

export type Outcome = 'applied' | 'stale' | 'duplicate';

export function fieldVersion(db: Db, entityName: string, id: string, field: string): FieldVersion | undefined {
  const r = db.get<{ hlc: string; op_id: string; device_id: string; value: string | null }>(
    'SELECT hlc, op_id, device_id, value FROM field_clock WHERE entity = ?1 AND entity_id = ?2 AND field = ?3',
    [entityName, id, field],
  );
  if (!r) return undefined;
  return { hlc: r.hlc, op_id: r.op_id, device_id: r.device_id, value: r.value == null ? null : JSON.parse(r.value) };
}

export function validate(op: Op): { def: EntityDef; ref: FieldRef } {
  const def = entity(op.entity);
  if (!op.entity_id || op.entity_id.length > 64 || !op.op_id || op.op_id.length > 64) {
    throw new EngineError('invalid_op', 'bad id');
  }
  const ref = resolve(def, op.field);
  if (op.kind === 'set') {
    checkValue(def, op.field, ref, op.value);
  } else if (!(ref.type === 'column' && ref.kind === 'counter')) {
    throw new EngineError('invalid_op', `delta on non-counter field ${op.field}`);
  } else if (!Number.isSafeInteger(op.amount)) {
    throw new EngineError('bad_value', 'delta amount must be an integer');
  }
  return { def, ref };
}

export function apply(db: Db, op: Op): Outcome {
  const { def, ref } = validate(op);
  db.run(`INSERT OR IGNORE INTO ${def.table} (id) VALUES (?1)`, [op.entity_id]);

  let outcome: Outcome;
  if (op.kind === 'set') {
    const cur = fieldVersion(db, op.entity, op.entity_id, op.field);
    if (cur && cur.hlc >= op.hlc) return 'stale';
    db.run(
      `INSERT INTO field_clock(entity, entity_id, field, hlc, op_id, device_id, value)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(entity, entity_id, field) DO UPDATE SET
         hlc = excluded.hlc, op_id = excluded.op_id, device_id = excluded.device_id, value = excluded.value`,
      [op.entity, op.entity_id, op.field, op.hlc, op.op_id, op.device_id, canonicalJson(op.value)],
    );
    if (ref.type === 'spec') writeSpec(db, op.entity_id, ref.key, op.value);
    else if (ref.kind === 'counter') recomputeCounter(db, def, ref.name, op.entity_id);
    else writeColumn(db, def, ref.name, ref.kind, op.entity_id, op.value);
    outcome = 'applied';
  } else {
    if (ref.type !== 'column') throw new EngineError('invalid_op', 'unreachable');
    const n = db.run(
      `INSERT OR IGNORE INTO counter_deltas(op_id, entity, entity_id, field, hlc, amount)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      [op.op_id, op.entity, op.entity_id, op.field, op.hlc, op.amount],
    );
    if (n === 0) return 'duplicate';
    recomputeCounter(db, def, ref.name, op.entity_id);
    outcome = 'applied';
  }

  if (def.name === 'item') reindexItem(db, op.entity_id);
  return outcome;
}

function toSql(kind: FieldKind, field: string, v: unknown): SqlValue {
  if (v === null) return kind === 'bool' && field === 'deleted' ? 0 : null;
  switch (kind) {
    case 'bool':
      return v ? 1 : 0;
    case 'int':
    case 'counter':
    case 'real':
      return v as number;
    case 'text':
      return v as string;
    case 'json':
      return canonicalJson(v);
  }
}

function writeColumn(db: Db, def: EntityDef, col: string, kind: FieldKind, id: string, v: unknown) {
  db.run(`UPDATE ${def.table} SET ${col} = ?1 WHERE id = ?2`, [toSql(kind, col, v), id]);
}

function writeSpec(db: Db, itemId: string, key: string, v: unknown) {
  if (v === null) {
    db.run('DELETE FROM item_specs WHERE item_id = ?1 AND key = ?2', [itemId, key]);
    return;
  }
  const num = typeof v === 'number' ? v : null;
  const text = typeof v === 'boolean' ? String(v) : typeof v === 'string' ? v : null;
  db.run(
    `INSERT INTO item_specs(item_id, key, num_value, text_value) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(item_id, key) DO UPDATE SET num_value = excluded.num_value, text_value = excluded.text_value`,
    [itemId, key, num, text],
  );
}

function recomputeCounter(db: Db, def: EntityDef, col: string, id: string) {
  const base = fieldVersion(db, def.name, id, col);
  const baseVal = typeof base?.value === 'number' ? base.value : 0;
  const sum = db.get<{ s: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS s FROM counter_deltas
     WHERE entity = ?1 AND entity_id = ?2 AND field = ?3 AND (?4 IS NULL OR hlc > ?4)`,
    [def.name, id, col, base?.hlc ?? null],
  )!.s;
  db.run(`UPDATE ${def.table} SET ${col} = ?1 WHERE id = ?2`, [baseVal + sum, id]);
}

export function reindexItem(db: Db, id: string) {
  db.run('DELETE FROM items_fts WHERE item_id = ?1', [id]);
  db.run(
    `INSERT INTO items_fts(item_id, name, body)
     SELECT i.id, COALESCE(i.name, ''),
            concat_ws(' ', i.manufacturer, i.model, i.serial, i.barcode, i.label_code, i.notes,
                      (SELECT group_concat(COALESCE(s.text_value, s.num_value), ' ')
                         FROM item_specs s WHERE s.item_id = i.id))
       FROM items i WHERE i.id = ?1 AND i.deleted = 0`,
    [id],
  );
}
