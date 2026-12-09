import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { initClient } from './replica';
import { apply } from './store';
import { memoryDb } from './testdb';
import type { Op } from './types';
import type { Db } from './db';

const FIXTURES = join(__dirname, '../../../shared/fixtures');

// Must match SNAPSHOT_TABLES in shared/core/tests/sim.rs.
const TABLES: [string, string][] = [
  ['locations', 'id'],
  ['categories', 'id'],
  ['spec_fields', 'id'],
  ['items', 'id'],
  ['item_specs', 'item_id, key'],
  ['purchases', 'id'],
  ['rmas', 'id'],
  ['loans', 'id'],
  ['attachments', 'id'],
  ['conflicts', 'id'],
  ['field_clock', 'entity, entity_id, field'],
  ['counter_deltas', 'op_id'],
];

function snapshot(db: Db): Record<string, unknown[][]> {
  const out: Record<string, unknown[][]> = {};
  for (const [t, order] of TABLES) out[t] = db.all(`SELECT * FROM ${t} ORDER BY ${order}`).map((r) => Object.values(r));
  return out;
}

function shuffled<T>(xs: T[], seed: number): T[] {
  const a = [...xs];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json'));

describe('conformance with the Rust engine', () => {
  it('has fixtures', () => expect(files.length).toBeGreaterThanOrEqual(3));

  for (const file of files) {
    const fx = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as { ops: Op[]; tables: Record<string, unknown[][]> };
    const orders: [string, Op[]][] = [
      ['log order', fx.ops],
      ['reversed', [...fx.ops].reverse()],
      ['shuffled + duplicated', shuffled([...fx.ops, ...fx.ops.slice(0, 40)], 99)],
    ];
    for (const [label, ops] of orders) {
      it(`${file}: ${label}`, async () => {
        const db = await memoryDb();
        initClient(db);
        db.tx(() => ops.forEach((op) => apply(db, op)));
        expect(snapshot(db)).toEqual(fx.tables);
      });
    }
  }
});
