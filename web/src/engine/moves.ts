// Moving places. A place's contents follow its `parent_id`, so moving a whole bin (with every
// item and sub-bin in it) is a single field op that merges like any other edit.
import type { Db } from './db';
import type { Replica } from './replica';

/** Ids of a place and everything nested under it (cycle-safe). */
export function subtree(db: Db, id: string): Set<string> {
  const rows = db.all<{ id: string }>(
    `WITH RECURSIVE down(id) AS (SELECT ?1 UNION SELECT l.id FROM locations l JOIN down ON l.parent_id = down.id WHERE l.deleted = 0)
     SELECT id FROM down`,
    [id],
  );
  return new Set(rows.map((r) => r.id));
}

/** Put place `id` (and all it contains) inside `parentId`, or at the top level when null. */
export function moveLocation(r: Replica, id: string, parentId: string | null): void {
  if (parentId && subtree(r.db, id).has(parentId)) throw new Error("can't move a place into itself or something inside it");
  r.set('location', id, 'parent_id', parentId);
}

/** Empty place `from` into `to`: its items and sub-places move, `from` itself stays. Returns how many moved. */
export function moveContents(r: Replica, from: string, to: string): { items: number; places: number } {
  if (from === to) return { items: 0, places: 0 };
  const inside = subtree(r.db, from);
  if (inside.has(to)) throw new Error("can't move contents into a place inside them");
  const items = r.db.all<{ id: string }>('SELECT id FROM items WHERE location_id = ?1 AND deleted = 0', [from]);
  const places = r.db.all<{ id: string }>('SELECT id FROM locations WHERE parent_id = ?1 AND deleted = 0', [from]);
  r.db.tx(() => {
    for (const i of items) r.set('item', i.id, 'location_id', to);
    for (const p of places) r.set('location', p.id, 'parent_id', to);
  });
  return { items: items.length, places: places.length };
}
