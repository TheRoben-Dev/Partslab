import { describe, expect, it } from 'vitest';
import { moveContents, moveLocation } from './moves';
import { Replica } from './replica';
import { search } from './search';
import { memoryDb } from './testdb';
import { locationPath } from '../worker/queries';

async function world() {
  const r = Replica.open(await memoryDb());
  const garage = r.create('location', { name: 'Garage' });
  const office = r.create('location', { name: 'Office' });
  const shelf = r.create('location', { name: 'Shelf', parent_id: garage });
  const bin = r.create('location', { name: 'Bin A3', parent_id: shelf });
  const sub = r.create('location', { name: 'Small box', parent_id: bin });
  const ssd = r.create('item', { name: 'Crucial MX500', location_id: bin });
  const nut = r.create('item', { name: 'M3 nut', location_id: sub });
  return { r, garage, office, shelf, bin, sub, ssd, nut };
}

describe('moves', () => {
  it('moving a bin takes everything inside along, in one op', async () => {
    const w = await world();
    const before = w.r.pendingCount();
    moveLocation(w.r, w.bin, w.office);
    expect(w.r.pendingCount() - before).toBe(1);
    expect(locationPath(w.r.db, w.sub).map((p) => p.name)).toEqual(['Office', 'Bin A3', 'Small box']);
    expect(search(w.r.db, 'nut in office').map((x) => x.name)).toEqual(['M3 nut']);
    expect(search(w.r.db, 'in garage')).toHaveLength(0);
  });

  it('refuses to create a cycle', async () => {
    const w = await world();
    expect(() => moveLocation(w.r, w.garage, w.sub)).toThrow();
    expect(() => moveLocation(w.r, w.bin, w.bin)).toThrow();
    expect(() => moveContents(w.r, w.shelf, w.sub)).toThrow();
  });

  it('emptying a bin into another moves items and sub-places, not the bin', async () => {
    const w = await world();
    const other = w.r.create('location', { name: 'Bin B1', parent_id: w.office });
    expect(moveContents(w.r, w.bin, other)).toEqual({ items: 1, places: 1 });
    expect(locationPath(w.r.db, w.bin).map((p) => p.name)).toEqual(['Garage', 'Shelf', 'Bin A3']);
    expect(search(w.r.db, 'in bin b1').map((x) => x.name).sort()).toEqual(['Crucial MX500', 'M3 nut']);
  });

  it('a cycle made by two offline devices still renders a finite path', async () => {
    const w = await world();
    // Simulate the merged result of: device 1 moved Garage into Small box, device 2 (unaware) nothing.
    w.r.set('location', w.garage, 'parent_id', w.sub);
    const p = locationPath(w.r.db, w.sub).map((x) => x.name);
    expect(new Set(p).size).toBe(p.length);
    expect(p.at(-1)).toBe('Small box');
  });
});
