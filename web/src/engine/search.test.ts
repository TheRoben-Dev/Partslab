import { describe, expect, it } from 'vitest';
import { Replica } from './replica';
import { parseQuery, search } from './search';
import { memoryDb } from './testdb';

async function seeded() {
  const r = Replica.open(await memoryDb());
  const house = r.create('location', { name: 'House', kind: 'site' });
  const garage = r.create('location', { name: 'Garage', kind: 'room', parent_id: house });
  const shelf = r.create('location', { name: 'Shelf 2', kind: 'shelf', parent_id: garage });
  const desk = r.create('location', { name: 'Desk', kind: 'furniture', parent_id: house });
  const ram = r.create('category', { name: 'Memory' });
  const ssd = r.create('category', { name: 'SSD' });
  r.create('spec_field', { category_id: ssd, key: 'capacity', unit: 'GB', type: 'number' });
  const k16 = r.create('item', { name: 'Kingston Fury 2x8GB', category_id: ram, location_id: desk,
    'spec.mem_type': 'DDR4', 'spec.capacity_gb': 16, 'spec.speed_mhz': 3200 });
  const c32 = r.create('item', { name: 'Corsair Vengeance', category_id: ram, location_id: shelf,
    'spec.mem_type': 'DDR4', 'spec.capacity_gb': 32, 'spec.speed_mhz': 3600 });
  const d5 = r.create('item', { name: 'G.Skill Trident Z5', category_id: ram, location_id: desk,
    'spec.mem_type': 'DDR5', 'spec.capacity_gb': 32 });
  const mx = r.create('item', { name: 'Crucial MX500', category_id: ssd, location_id: shelf,
    'spec.interface': 'SATA', 'spec.capacity': 1024 });
  const nvme = r.create('item', { name: 'Samsung 980 Pro', category_id: ssd, location_id: desk,
    'spec.interface': 'NVMe', 'spec.capacity': 2048 });
  return { r, ids: { k16, c32, d5, mx, nvme } };
}

const names = (rows: { name: string | null }[]) => rows.map((x) => x.name).sort();

describe('search', () => {
  it('parses comparisons, units and location scope', () => {
    expect(parseQuery('DDR4 >= 16 GB in garage shelf')).toEqual({
      terms: ['ddr4'],
      numeric: [{ cmp: '>=', value: 16, unit: 'gb' }],
      location: 'garage shelf',
    });
    expect(parseQuery('3200MHz').numeric).toEqual([{ cmp: '=', value: 3200, unit: 'mhz' }]);
    // "ddr4 in desk": the 4 is part of a word, and "in" is the location keyword, not inches.
    expect(parseQuery('ddr4 in desk')).toEqual({ terms: ['ddr4'], numeric: [], location: 'desk' });
    expect(parseQuery('in garage')).toEqual({ terms: [], numeric: [], location: 'garage' });
    expect(parseQuery('monitor 27in').numeric).toEqual([{ cmp: '=', value: 27, unit: 'in' }]);
  });

  it('DDR4 >= 16GB', async () => {
    const { r } = await seeded();
    expect(names(search(r.db, 'DDR4 >= 16GB'))).toEqual(['Corsair Vengeance', 'Kingston Fury 2x8GB']);
    expect(names(search(r.db, 'DDR4 >16GB'))).toEqual(['Corsair Vengeance']);
    expect(names(search(r.db, 'ddr5'))).toEqual(['G.Skill Trident Z5']);
  });

  it('SATA SSD in garage (category name + enum spec + location subtree)', async () => {
    const { r } = await seeded();
    expect(names(search(r.db, 'SATA SSD in garage'))).toEqual(['Crucial MX500']);
    expect(names(search(r.db, 'ssd in house'))).toEqual(['Crucial MX500', 'Samsung 980 Pro']);
    expect(names(search(r.db, 'ddr4 in desk'))).toEqual(['Kingston Fury 2x8GB']);
    expect(names(search(r.db, 'in garage'))).toEqual(['Corsair Vengeance', 'Crucial MX500']);
  });

  it('ssd / hdd are inferred for drives filed only by interface and size', async () => {
    const { r } = await seeded();
    const storage = r.create('category', { name: 'Storage' });
    const garage = r.db.get<{ id: string }>("SELECT id FROM locations WHERE name = 'Garage'")!.id;
    const drive = (name: string, iface: string, form: string, extra = {}) =>
      r.create('item', { name, category_id: storage, location_id: garage, 'spec.interface': iface, 'spec.form_factor': form, ...extra });
    drive('Samsung 870 EVO', 'SATA', '2.5"');
    drive('Seagate Exos', 'SATA', '3.5"');
    drive('WD Black SN850', 'NVMe', 'M.2 2280');
    drive('Old laptop disk', 'SATA', '2.5"', { 'spec.drive_type': 'HDD' });
    drive('Toshiba 2.5 HDD', 'SATA', '2.5"');
    r.create('item', { name: 'SATA cable', location_id: garage, 'spec.connector': 'SATA' });
    expect(names(search(r.db, 'SATA SSD in garage'))).toEqual(['Crucial MX500', 'Samsung 870 EVO']);
    expect(names(search(r.db, 'nvme ssd in garage'))).toEqual(['WD Black SN850']);
    expect(names(search(r.db, 'hdd in garage'))).toEqual(['Old laptop disk', 'Samsung 870 EVO', 'Seagate Exos', 'Toshiba 2.5 HDD']);
  });

  it('converts units using spec_field definitions (TB vs GB)', async () => {
    const { r } = await seeded();
    expect(names(search(r.db, 'ssd >= 2TB'))).toEqual(['Samsung 980 Pro']);
    expect(names(search(r.db, '>=3.5GHz'))).toEqual(['Corsair Vengeance']);
  });

  it('is: filters (lent, rma, warranty, low) combine with text and scope', async () => {
    const { r, ids } = await seeded();
    const far = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
    r.create('loan', { item_id: ids.k16, borrower: 'Alex' });
    const back = r.create('loan', { item_id: ids.c32, borrower: 'Sam' });
    r.update('loan', back, { returned_on: '2026-01-01' });
    r.create('rma', { item_id: ids.mx, status: 'shipped' });
    r.create('rma', { item_id: ids.nvme, status: 'closed' });
    r.create('purchase', { item_id: ids.nvme, warranty_until: far });
    r.create('purchase', { item_id: ids.d5, warranty_until: '2020-01-01' });
    r.create('item', { name: 'M3 screws', tracking: 'stock', qty: 2, low_stock_threshold: 5 });
    expect(parseQuery('is:lent ddr4').flags).toEqual(['lent']);
    expect(parseQuery('is:bogus').terms).toEqual(['is:bogus']);
    expect(names(search(r.db, 'is:lent'))).toEqual(['Kingston Fury 2x8GB']);
    expect(names(search(r.db, 'is:rma'))).toEqual(['Crucial MX500']);
    expect(names(search(r.db, 'is:warranty'))).toEqual(['Samsung 980 Pro']);
    expect(names(search(r.db, 'is:expired'))).toEqual(['G.Skill Trident Z5']);
    expect(names(search(r.db, 'is:low'))).toEqual(['M3 screws']);
    expect(names(search(r.db, 'is:lent in garage'))).toEqual([]);
  });

  it('prefix text search, deleted items disappear', async () => {
    const { r, ids } = await seeded();
    expect(names(search(r.db, 'kings'))).toEqual(['Kingston Fury 2x8GB']);
    expect(JSON.parse(search(r.db, 'kings')[0].specs!)).toContainEqual(['capacity_gb', 16]);
    r.delete('item', ids.k16);
    expect(search(r.db, 'kings')).toHaveLength(0);
  });

  it('stays under 100 ms with 20k items', async () => {
    const { r } = await seeded();
    const db = r.db;
    db.tx(() => {
      const locs = db.all<{ id: string }>('SELECT id FROM locations').map((x) => x.id);
      for (let n = 0; n < 20_000; n++) {
        const id = `bench-${n}`;
        const type = ['DDR3', 'DDR4', 'DDR5'][n % 3];
        db.run('INSERT INTO items(id, name, location_id, tracking) VALUES (?1, ?2, ?3, ?4)',
          [id, `Part ${n} ${['cable', 'screw', 'fan', 'stick'][n % 4]}`, locs[n % locs.length], 'unit']);
        db.run('INSERT INTO item_specs VALUES (?1, ?2, NULL, ?3)', [id, 'mem_type', type]);
        db.run('INSERT INTO item_specs VALUES (?1, ?2, ?3, NULL)', [id, 'capacity_gb', 2 ** (n % 7)]);
        db.run('INSERT INTO items_fts(item_id, name, body) VALUES (?1, ?2, ?3)', [id, `Part ${n}`, type]);
      }
    });
    db.execScript('ANALYZE');
    const queries = ['DDR4 >= 16GB', 'fan in garage', 'part 1999', 'ssd >= 1TB', 'sata ssd in garage', 'stick ddr5 in desk', ''];
    for (const q of queries) {
      const times: number[] = [];
      for (let k = 0; k < 7; k++) {
        const t = performance.now();
        search(db, q);
        times.push(performance.now() - t);
      }
      const median = times.sort((a, b) => a - b)[3];
      expect(median, `"${q}" median ${median.toFixed(1)} ms`).toBeLessThan(100);
      console.log(`search "${q}": median ${median.toFixed(1)} ms`);
    }
  }, 60_000);
});
