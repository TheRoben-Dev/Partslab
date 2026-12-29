import { describe, expect, it } from 'vitest';
import { Replica } from '../engine/replica';
import { memoryDb } from '../engine/testdb';
import { listConflicts } from './queries';

describe('conflict list', () => {
  it('names places and types instead of showing their ids', async () => {
    const r = Replica.open(await memoryDb());
    const garage = r.create('location', { name: 'Garage' });
    const bin = r.create('location', { name: 'Bin A3', parent_id: garage });
    const memory = r.create('category', { name: 'Memory' });
    const item = r.create('item', { name: 'RAM' });
    const add = (entity: string, entity_id: string, field: string, winner: unknown, loser: unknown) =>
      r.create('conflict', { entity, entity_id, field, winner_value: winner, loser_value: loser, status: 'open' });
    add('item', item, 'location_id', bin, null);
    add('item', item, 'category_id', memory, 'gone');
    add('location', bin, 'parent_id', garage, null);
    add('item', item, 'condition', 'used', 'faulty');
    expect(listConflicts(r.db).map((c) => [c.field, c.winner_name, c.loser_name])).toEqual([
      ['location_id', 'Garage / Bin A3', 'No place'],
      ['category_id', 'Memory', 'Unknown type'],
      ['parent_id', 'Garage', 'Top level'],
      ['condition', null, null],
    ]);
  });
});
