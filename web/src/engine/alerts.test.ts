import { describe, expect, it } from 'vitest';
import { computeAlerts } from './alerts';
import { Replica } from './replica';
import { memoryDb } from './testdb';

const NOW = new Date('2026-12-09T12:00:00Z');

describe('alerts', () => {
  it('covers loans, warranties, low stock and RMAs', async () => {
    const r = Replica.open(await memoryDb());
    const drill = r.create('item', { name: 'Cordless drill' });
    const gpu = r.create('item', { name: 'RTX 3070' });
    const psu = r.create('item', { name: 'Old PSU' });
    r.create('item', { name: 'M3 screws', tracking: 'stock', qty: 3, low_stock_threshold: 5 });
    r.create('item', { name: 'Thermal paste', tracking: 'stock', qty: 0, low_stock_threshold: 1 });
    const fine = r.create('item', { name: 'Zip ties', tracking: 'stock', qty: 50, low_stock_threshold: 10 });
    r.create('loan', { item_id: drill, borrower: 'Alex', due_on: '2026-12-01' });
    const returned = r.create('loan', { item_id: drill, borrower: 'Sam', due_on: '2026-11-01' });
    r.update('loan', returned, { returned_on: '2026-11-02' });
    r.create('loan', { item_id: gpu, borrower: 'Kim', due_on: '2026-12-10', remind_at: '2026-12-09T08:00:00.000Z' });
    r.create('purchase', { item_id: gpu, price_cents: 549900, currency: 'SEK', warranty_until: '2026-12-14' });
    r.create('purchase', { item_id: psu, warranty_until: '2026-11-20' });
    r.create('purchase', { item_id: psu, warranty_until: '2025-01-01' }); // long gone: no alert
    r.create('rma', { item_id: psu, vendor: 'Seasonic', status: 'shipped', opened_on: '2026-10-01' });
    r.create('rma', { item_id: gpu, status: 'closed', opened_on: '2026-01-01' });
    void fine;

    const a = computeAlerts(r.db, NOW);
    const by = (k: string) => a.filter((x) => x.kind === k).map((x) => `${x.item_name}: ${x.text}`);
    expect(by('loan_overdue')).toEqual(['Cordless drill: Alex is 8 days late returning it']);
    expect(by('loan_due')).toEqual(['RTX 3070: Kim should return it by 2026-12-10']);
    expect(by('loan_reminder')).toEqual(['RTX 3070: Reminder: lent to Kim']);
    expect(by('warranty_expiring')).toEqual(['RTX 3070: Warranty ends in 5 days']);
    expect(by('warranty_expired')).toEqual(['Old PSU: Warranty ended 19 days ago']);
    expect(by('low_stock').sort()).toEqual(['M3 screws: Only 3 left (alert at 5)', 'Thermal paste: Out of stock']);
    expect(by('rma_open')).toEqual(['Old PSU: RMA shipped with Seasonic, 69 days']);
    expect(a[0].severity).toBe('high');
    expect(new Set(a.map((x) => x.key)).size).toBe(a.length);
  });

  it('deleted items and loans do not alert', async () => {
    const r = Replica.open(await memoryDb());
    const i = r.create('item', { name: 'Ladder', tracking: 'stock', qty: 0, low_stock_threshold: 1 });
    r.create('loan', { item_id: i, borrower: 'Neighbour', due_on: '2026-01-01' });
    expect(computeAlerts(r.db, NOW)).toHaveLength(2);
    r.delete('item', i);
    expect(computeAlerts(r.db, NOW)).toHaveLength(0);
  });
});
