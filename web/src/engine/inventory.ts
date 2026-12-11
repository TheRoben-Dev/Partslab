// Inventory report rows for the insurance export (CSV + PDF): every live item with its place,
// identifiers and the latest purchase (price, date, store, warranty), optionally under one place.
import { toCsv } from './csv';
import type { Db } from './db';

export interface InventoryRow {
  id: string;
  name: string;
  category: string | null;
  location: string;
  manufacturer: string | null;
  model: string | null;
  serial: string | null;
  qty: number | null;
  condition: string | null;
  price_cents: number | null;
  currency: string | null;
  purchased_on: string | null;
  store: string | null;
  warranty_until: string | null;
  photo: string | null; // sha256 of the first photo
  receipts: number;
}

export function inventoryRows(db: Db, underLocation: string | null = null): InventoryRow[] {
  const scope = underLocation
    ? `AND i.location_id IN (WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT l.id FROM locations l JOIN d ON l.parent_id = d.id WHERE l.deleted = 0) SELECT id FROM d)`
    : '';
  const rows = db.all<Omit<InventoryRow, 'location'> & { location_id: string | null }>(
    `SELECT i.id, COALESCE(i.name, '') AS name, c.name AS category, i.location_id, i.manufacturer, i.model, i.serial,
            CASE WHEN i.tracking = 'stock' THEN COALESCE(i.qty, 0) END AS qty, i.condition,
            p.price_cents, p.currency, p.purchased_on, p.store, p.warranty_until,
            (SELECT a.sha256 FROM attachments a WHERE a.owner_type = 'item' AND a.owner_id = i.id AND a.deleted = 0
               AND a.kind = 'photo' ORDER BY a.sort, a.id LIMIT 1) AS photo,
            (SELECT count(*) FROM attachments a JOIN purchases pp ON a.owner_type = 'purchase' AND a.owner_id = pp.id
              WHERE pp.item_id = i.id AND pp.deleted = 0 AND a.deleted = 0) AS receipts
       FROM items i
       LEFT JOIN categories c ON c.id = i.category_id
       LEFT JOIN purchases p ON p.id = (SELECT id FROM purchases x WHERE x.item_id = i.id AND x.deleted = 0
                                         ORDER BY x.purchased_on DESC NULLS LAST, x.id LIMIT 1)
      WHERE i.deleted = 0 ${scope}`,
    underLocation ? [underLocation] : [],
  );
  const locs = new Map(db.all<{ id: string; parent_id: string | null; name: string | null }>('SELECT id, parent_id, name FROM locations').map((l) => [l.id, l]));
  const path = (id: string | null): string => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (let cur = id ? locs.get(id) : undefined; cur && !seen.has(cur.id); cur = cur.parent_id ? locs.get(cur.parent_id) : undefined) {
      seen.add(cur.id);
      out.unshift(cur.name ?? '?');
    }
    return out.join(' / ');
  };
  return rows
    .map(({ location_id, ...r }) => ({ ...r, location: path(location_id) }))
    .sort((a, b) => a.location.localeCompare(b.location) || a.name.localeCompare(b.name));
}

/** Total value per currency (items without a price are counted separately). */
export function totals(rows: InventoryRow[]): { byCurrency: [string, number][]; unpriced: number } {
  const m = new Map<string, number>();
  let unpriced = 0;
  for (const r of rows) {
    if (r.price_cents == null) unpriced++;
    else m.set(r.currency ?? '?', (m.get(r.currency ?? '?') ?? 0) + r.price_cents);
  }
  return { byCurrency: [...m].sort((a, b) => b[1] - a[1]), unpriced };
}

export function inventoryCsv(rows: InventoryRow[]): string {
  return toCsv([
    ['Name', 'Category', 'Location', 'Manufacturer', 'Model', 'Serial', 'Qty', 'Condition', 'Price', 'Currency', 'Purchased', 'Store', 'Warranty until', 'Receipts', 'Photo'],
    ...rows.map((r) => [
      r.name, r.category, r.location, r.manufacturer, r.model, r.serial, r.qty, r.condition,
      r.price_cents == null ? null : (r.price_cents / 100).toFixed(2), r.currency, r.purchased_on, r.store, r.warranty_until,
      r.receipts, r.photo ? 'yes' : '',
    ]),
  ]);
}
