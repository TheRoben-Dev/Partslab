// Read models for the UI. Plain SQL over the local replica; no network.
import type { Db } from '../engine/db';

export interface Location {
  id: string;
  parent_id: string | null;
  name: string | null;
  kind: string | null;
  code: string | null;
  notes: string | null;
  item_count: number;
}

export interface Category {
  id: string;
  parent_id: string | null;
  name: string | null;
  icon: string | null;
}

export interface SpecField {
  id: string;
  category_id: string | null;
  key: string;
  label: string | null;
  type: 'number' | 'enum' | 'text' | 'bool';
  unit: string | null;
  options: string[];
}

export interface Item {
  id: string;
  name: string | null;
  category_id: string | null;
  location_id: string | null;
  tracking: string | null;
  serial: string | null;
  barcode: string | null;
  manufacturer: string | null;
  model: string | null;
  condition: string | null;
  qty: number | null;
  low_stock_threshold: number | null;
  label_code: string | null;
  notes: string | null;
  deleted: number;
}

export interface ItemDetail {
  item: Item;
  specs: Record<string, string | number | boolean>;
  locationPath: { id: string; name: string | null }[];
  category: Category | null;
  fields: SpecField[];
  history: { field: string; hlc: string; device_id: string }[];
}

export function listLocations(db: Db): Location[] {
  return db.all<Location>(
    `SELECT l.id, l.parent_id, l.name, l.kind, l.code, l.notes,
            (SELECT count(*) FROM items i WHERE i.location_id = l.id AND i.deleted = 0) AS item_count
       FROM locations l WHERE l.deleted = 0 ORDER BY l.sort, l.name COLLATE NOCASE`,
  );
}

export function listCategories(db: Db): Category[] {
  return db.all<Category>(
    'SELECT id, parent_id, name, icon FROM categories WHERE deleted = 0 ORDER BY sort, name COLLATE NOCASE',
  );
}

export function locationPath(db: Db, id: string | null): { id: string; name: string | null }[] {
  if (!id) return [];
  const rows = db.all<{ id: string; name: string | null }>(
    `WITH RECURSIVE up(id, parent_id, name, depth) AS (
       SELECT id, parent_id, name, 0 FROM locations WHERE id = ?1
       UNION ALL SELECT l.id, l.parent_id, l.name, up.depth + 1 FROM locations l JOIN up ON l.id = up.parent_id
       WHERE up.depth < 32)
     SELECT id, name FROM up ORDER BY depth`,
    [id],
  );
  // Two devices moving places into each other offline can merge into a cycle: stop at the first repeat.
  const seen = new Set<string>();
  const out: { id: string; name: string | null }[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) break;
    seen.add(r.id);
    out.push(r);
  }
  return out.reverse();
}

/** Spec fields of a category and all its ancestors (ancestors first). */
export function specFieldsFor(db: Db, categoryId: string | null): SpecField[] {
  if (!categoryId) return [];
  return db
    .all<Omit<SpecField, 'options'> & { options: string | null }>(
      `WITH RECURSIVE up(id, parent_id, depth) AS (
         SELECT id, parent_id, 0 FROM categories WHERE id = ?1
         UNION ALL SELECT c.id, c.parent_id, up.depth + 1 FROM categories c JOIN up ON c.id = up.parent_id
         WHERE up.depth < 16)
       SELECT f.id, f.category_id, f.key, f.label, f.type, f.unit, f.options
         FROM spec_fields f JOIN up ON f.category_id = up.id
        WHERE f.deleted = 0 AND f.key IS NOT NULL
        ORDER BY up.depth DESC, f.sort, f.label`,
      [categoryId],
    )
    .map((f) => ({ ...f, type: f.type ?? 'text', options: parseOptions(f.options) }));
}

function parseOptions(s: string | null): string[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map((o) => (typeof o === 'object' && o ? String(o.value ?? o.label) : String(o))) : [];
  } catch {
    return [];
  }
}

export function getItem(db: Db, id: string): ItemDetail | null {
  const item = db.get<Item>('SELECT * FROM items WHERE id = ?1', [id]);
  if (!item) return null;
  const specs: ItemDetail['specs'] = {};
  for (const r of db.all<{ field: string; value: string }>(
    "SELECT field, value FROM field_clock WHERE entity = 'item' AND entity_id = ?1 AND field LIKE 'spec.%'",
    [id],
  )) {
    const v = JSON.parse(r.value);
    if (v !== null) specs[r.field.slice(5)] = v;
  }
  return {
    item,
    specs,
    locationPath: locationPath(db, item.location_id),
    category: item.category_id
      ? (db.get<Category>('SELECT id, parent_id, name, icon FROM categories WHERE id = ?1', [item.category_id]) ?? null)
      : null,
    fields: specFieldsFor(db, item.category_id),
    history: db.all(
      "SELECT field, hlc, device_id FROM field_clock WHERE entity = 'item' AND entity_id = ?1 ORDER BY hlc DESC LIMIT 20",
      [id],
    ),
  };
}

export function locationContents(db: Db, id: string) {
  return {
    location: db.get<Location>(
      `SELECT l.*, (SELECT count(*) FROM items i WHERE i.location_id = l.id AND i.deleted = 0) AS item_count
         FROM locations l WHERE l.id = ?1`,
      [id],
    ),
    path: locationPath(db, id),
    children: db.all<Location>(
      `SELECT l.id, l.parent_id, l.name, l.kind, l.code, l.notes,
              (SELECT count(*) FROM items i WHERE i.location_id = l.id AND i.deleted = 0) AS item_count
         FROM locations l WHERE l.parent_id = ?1 AND l.deleted = 0 ORDER BY l.sort, l.name COLLATE NOCASE`,
      [id],
    ),
    items: db.all<Item>(
      'SELECT * FROM items WHERE location_id = ?1 AND deleted = 0 ORDER BY name COLLATE NOCASE',
      [id],
    ),
  };
}

export interface Conflict {
  id: string;
  entity: string;
  entity_id: string;
  field: string;
  winner_value: string | null;
  loser_value: string | null;
  winner_device: string | null;
  loser_device: string | null;
  subject: string | null;
  /** Names for values that are ids (places, types); null when the raw value is already readable. */
  winner_name: string | null;
  loser_name: string | null;
}

/** What an id stored in a reference field points to, as a person would say it. */
function refName(db: Db, entity: string, field: string, json: string | null): string | null {
  const place = field === 'location_id' || (entity === 'location' && field === 'parent_id');
  const type = field === 'category_id' || (entity === 'category' && field === 'parent_id');
  if (!place && !type) return null;
  const id = json == null ? null : (JSON.parse(json) as string | null);
  if (id == null) return field === 'parent_id' ? 'Top level' : place ? 'No place' : 'No type';
  const name = place
    ? locationPath(db, id).map((p) => p.name ?? 'Unnamed').join(' / ')
    : (db.get<{ name: string | null }>('SELECT name FROM categories WHERE id = ?1', [id])?.name ?? '');
  return name || (place ? 'Unknown place' : 'Unknown type');
}

export function listConflicts(db: Db): Conflict[] {
  const rows = db.all<Omit<Conflict, 'winner_name' | 'loser_name'>>(
    `SELECT c.id, c.entity, c.entity_id, c.field, c.winner_value, c.loser_value, c.winner_device, c.loser_device,
            COALESCE(i.name, l.name, cat.name) AS subject
       FROM conflicts c
       LEFT JOIN items i ON c.entity = 'item' AND i.id = c.entity_id
       LEFT JOIN locations l ON c.entity = 'location' AND l.id = c.entity_id
       LEFT JOIN categories cat ON c.entity = 'category' AND cat.id = c.entity_id
      WHERE c.status = 'open' AND c.deleted = 0
      ORDER BY c.id`,
  );
  return rows.map((c) => ({
    ...c,
    winner_name: refName(db, c.entity, c.field, c.winner_value),
    loser_name: refName(db, c.entity, c.field, c.loser_value),
  }));
}

export interface Purchase {
  id: string; price_cents: number | null; currency: string | null; store: string | null; order_ref: string | null;
  purchased_on: string | null; warranty_until: string | null; receipt_id: string | null; notes: string | null;
}
export interface Loan {
  id: string; borrower: string | null; qty: number | null; lent_on: string | null; due_on: string | null;
  remind_at: string | null; returned_on: string | null; notes: string | null;
}
export interface Rma {
  id: string; vendor: string | null; rma_number: string | null; status: string | null;
  opened_on: string | null; closed_on: string | null; notes: string | null;
}
export interface ItemRecords { purchases: Purchase[]; loans: Loan[]; rmas: Rma[] }

/** Purchases, loans and RMAs of one item, newest first. */
export function itemRecords(db: Db, itemId: string): ItemRecords {
  return {
    purchases: db.all<Purchase>(
      `SELECT id, price_cents, currency, store, order_ref, purchased_on, warranty_until, receipt_id, notes
         FROM purchases WHERE item_id = ?1 AND deleted = 0 ORDER BY purchased_on DESC, id`,
      [itemId],
    ),
    loans: db.all<Loan>(
      `SELECT id, borrower, qty, lent_on, due_on, remind_at, returned_on, notes FROM loans
        WHERE item_id = ?1 AND deleted = 0 ORDER BY returned_on IS NOT NULL, lent_on DESC, id`,
      [itemId],
    ),
    rmas: db.all<Rma>(
      `SELECT id, vendor, rma_number, status, opened_on, closed_on, notes FROM rmas
        WHERE item_id = ?1 AND deleted = 0 ORDER BY opened_on DESC, id`,
      [itemId],
    ),
  };
}
