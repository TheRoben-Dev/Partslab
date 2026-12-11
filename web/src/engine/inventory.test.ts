import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv';
import { inventoryCsv, inventoryRows, totals } from './inventory';
import { Replica } from './replica';
import { memoryDb } from './testdb';

describe('inventory export', () => {
  it('latest purchase per item, place paths, scope, totals per currency', async () => {
    const r = Replica.open(await memoryDb());
    const home = r.create('location', { name: 'Home' });
    const office = r.create('location', { name: 'Office', parent_id: home });
    const garage = r.create('location', { name: 'Garage' });
    const gpu = r.create('item', { name: 'RTX 3070', location_id: office, serial: 'GPU1' });
    r.create('purchase', { item_id: gpu, price_cents: 100000, currency: 'SEK', purchased_on: '2020-01-01' });
    const p2 = r.create('purchase', { item_id: gpu, price_cents: 549900, currency: 'SEK', purchased_on: '2023-05-02', store: 'Inet' });
    r.create('attachment', { owner_type: 'purchase', owner_id: p2, kind: 'receipt', sha256: 'ab', mime: 'application/pdf', size: 1 });
    r.create('attachment', { owner_type: 'item', owner_id: gpu, kind: 'photo', sha256: 'cd', mime: 'image/jpeg', size: 1 });
    const saw = r.create('item', { name: 'Table saw', location_id: garage });
    r.create('purchase', { item_id: saw, price_cents: 29900, currency: 'EUR' });
    r.create('item', { name: 'Box of cables', location_id: garage, tracking: 'stock', qty: 7 });
    const gone = r.create('item', { name: 'Sold laptop', location_id: office });
    r.delete('item', gone);

    const all = inventoryRows(r.db);
    expect(all.map((x) => [x.location, x.name])).toEqual([['Garage', 'Box of cables'], ['Garage', 'Table saw'], ['Home / Office', 'RTX 3070']]);
    expect(all[2]).toMatchObject({ price_cents: 549900, store: 'Inet', receipts: 1, photo: 'cd', qty: null });
    expect(all[0].qty).toBe(7);
    expect(totals(all)).toEqual({ byCurrency: [['SEK', 549900], ['EUR', 29900]], unpriced: 1 });
    expect(inventoryRows(r.db, home).map((x) => x.name)).toEqual(['RTX 3070']);
    const csv = parseCsv(inventoryCsv(all), ',');
    expect(csv[0][0]).toBe('Name');
    expect(csv[3].slice(0, 9)).toEqual(['RTX 3070', '', 'Home / Office', '', '', 'GPU1', '', '', '5499.00']);
  });
});
