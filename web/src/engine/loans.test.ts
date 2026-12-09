import { describe, expect, it } from 'vitest';
import { lend, returnLoan } from './loans';
import { Replica } from './replica';
import { memoryDb } from './testdb';

const qty = (r: Replica, id: string) => r.db.get<{ qty: number }>('SELECT qty FROM items WHERE id = ?1', [id])!.qty;

describe('loans', () => {
  it('lending stock takes it off the shelf and returning puts it back, once', async () => {
    const r = Replica.open(await memoryDb());
    const clamps = r.create('item', { name: 'Bar clamps', tracking: 'stock', qty: 6 });
    const loan = lend(r, clamps, { borrower: ' Alex ', qty: 2, due_on: '2026-12-20' }, new Date('2026-12-09T10:00:00Z'));
    expect(qty(r, clamps)).toBe(4);
    const l = r.db.get<Record<string, unknown>>('SELECT * FROM loans WHERE id = ?1', [loan])!;
    expect(l).toMatchObject({ item_id: clamps, borrower: 'Alex', qty: 2, lent_on: '2026-12-09', due_on: '2026-12-20', returned_on: null });
    expect(returnLoan(r, loan, new Date('2026-12-15T10:00:00Z'))).toBe(true);
    expect(returnLoan(r, loan)).toBe(false);
    expect(qty(r, clamps)).toBe(6);
  });

  it('single units carry no qty and never touch stock', async () => {
    const r = Replica.open(await memoryDb());
    const drill = r.create('item', { name: 'Drill' });
    const loan = lend(r, drill, { borrower: 'Sam', qty: 5 });
    expect(r.db.get<{ qty: number | null }>('SELECT qty FROM loans WHERE id = ?1', [loan])!.qty).toBeNull();
    expect(() => lend(r, drill, { borrower: '  ' })).toThrow();
  });
});
