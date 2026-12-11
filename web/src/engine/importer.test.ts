import { describe, expect, it } from 'vitest';
import { parseCsv, toCsv } from './csv';
import { applyImport, guessMapping, parseDate, planImport } from './importer';
import { Replica } from './replica';
import { search } from './search';
import { memoryDb } from './testdb';

const SHEET = `﻿Name;Category;Location;Qty;Serial;Brand;Price;Purchased;Warranty;Capacity GB;Notes
Crucial MX500;SSD;Garage / Shelf 2;;2034E1A2B3C;Crucial;"649,00 kr";2024-03-01;01.03.2029;1024;"has a ""scratch""
on the label"
M3 screws;Hardware;Garage / Shelf 2 / Bin A3;120;;;;;;;
;SSD;Garage;;;;;;;;no name here
Bad price;SSD;;;;;abc;;;;
Desk lamp;;Desk;;;;;31/12/2025;;;
`;

describe('csv', () => {
  it('parses ; separated Excel output with BOM, quotes and embedded newlines', () => {
    const rows = parseCsv(SHEET);
    expect(rows[0][0]).toBe('Name');
    expect(rows[1][10]).toBe('has a "scratch"\non the label');
    expect(rows).toHaveLength(6);
    expect(parseCsv('a,b\n1,2\n')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('a\tb\r\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
  });
  it('writes CSV that round-trips and defuses formulas', () => {
    const out = toCsv([['name', 'note'], ['A, B', 'say "hi"'], ['=HYPERLINK("x")', -5]]);
    expect(parseCsv(out, ',')).toEqual([['name', 'note'], ['A, B', 'say "hi"'], [`'=HYPERLINK("x")`, '-5']]);
  });
  it('dates', () => {
    expect(parseDate('2026-3-1')).toBe('2026-03-01');
    expect(parseDate('01.03.2029')).toBe('2029-03-01');
    expect(parseDate('31/12/2025')).toBe('2025-12-31');
    expect(parseDate('31/02/2025')).toBeNull();
    expect(parseDate('soon')).toBeNull();
  });
});

describe('import', () => {
  it('maps headers, previews, creates places/categories, and re-import updates instead of duplicating', async () => {
    const r = Replica.open(await memoryDb());
    r.create('location', { name: 'Desk' });
    const rows = parseCsv(SHEET);
    const mapping = guessMapping(rows[0]);
    expect(mapping).toEqual(['name', 'category', 'location', 'qty', 'serial', 'manufacturer', 'price', 'purchased_on', 'warranty_until', 'spec.capacity_gb', 'notes']);

    const before = r.pendingCount();
    const plan = planImport(r, rows, mapping, { hasHeader: true, defaultCurrency: 'SEK' });
    expect(r.pendingCount()).toBe(before); // preview writes nothing
    expect(plan.counts).toEqual({ create: 3, update: 0, skip: 2 });
    expect(plan.rows.filter((x) => x.action === 'skip').map((x) => [x.line, x.reason])).toEqual([[4, 'no name'], [5, 'price "abc" is not a number']]);
    expect(plan.newLocations.sort()).toEqual(['Garage', 'Garage / Shelf 2', 'Garage / Shelf 2 / Bin A3']);
    expect(plan.newCategories.sort()).toEqual(['Hardware', 'SSD']);

    expect(applyImport(r, plan)).toEqual({ created: 3, updated: 0 });
    expect(search(r.db, '>=1TB in garage').map((x) => x.name)).toEqual(['Crucial MX500']);
    expect(search(r.db, 'screws in shelf 2').map((x) => x.name)).toEqual(['M3 screws']);
    expect(search(r.db, 'lamp in desk')).toHaveLength(1); // existing place matched by name
    const p = r.db.get<Record<string, unknown>>("SELECT price_cents, currency, purchased_on, warranty_until FROM purchases");
    expect(p).toEqual({ price_cents: 64900, currency: 'SEK', purchased_on: '2024-03-01', warranty_until: '2029-03-01' });
    expect(r.db.get<{ n: number }>('SELECT count(*) AS n FROM locations WHERE deleted = 0')!.n).toBe(4);

    // Same sheet again: the SSD (serial) is updated, nothing new is created for it or its purchase.
    const again = planImport(r, rows, mapping, { hasHeader: true, defaultCurrency: 'SEK' });
    expect(again.counts).toEqual({ create: 2, update: 1, skip: 2 });
    expect(again.newLocations).toEqual([]);
    applyImport(r, again);
    expect(r.db.get<{ n: number }>("SELECT count(*) AS n FROM items WHERE serial = '2034E1A2B3C'")!.n).toBe(1);
    expect(r.db.get<{ n: number }>("SELECT count(*) AS n FROM purchases p JOIN items i ON i.id = p.item_id WHERE i.serial = '2034E1A2B3C'")!.n).toBe(1);
    expect(r.db.get<{ n: number }>('SELECT count(*) AS n FROM locations WHERE deleted = 0')!.n).toBe(4);
  });
});
