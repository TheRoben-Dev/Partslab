// CSV → items. Two steps so the UI can preview: planImport() validates and resolves every row
// (nothing written), applyImport() writes the plan as ordinary ops in one transaction.
import { parseMoney } from '../lib/format';
import type { Replica } from './replica';

export const TARGETS = [
  'name', 'category', 'location', 'qty', 'low_stock_threshold', 'serial', 'barcode', 'manufacturer', 'model',
  'condition', 'notes', 'price', 'currency', 'store', 'order_ref', 'purchased_on', 'warranty_until',
] as const;
export type Target = (typeof TARGETS)[number] | `spec.${string}` | '';

const ALIASES: Record<string, Target> = {
  name: 'name', item: 'name', title: 'name', description: 'name', product: 'name', benämning: 'name', namn: 'name',
  category: 'category', type: 'category', kategori: 'category',
  location: 'location', place: 'location', bin: 'location', where: 'location', plats: 'location',
  qty: 'qty', quantity: 'qty', count: 'qty', amount: 'qty', antal: 'qty', stock: 'qty',
  min: 'low_stock_threshold', min_qty: 'low_stock_threshold', reorder_at: 'low_stock_threshold', low_stock: 'low_stock_threshold',
  serial: 'serial', serial_number: 'serial', sn: 'serial', s_n: 'serial', serienummer: 'serial',
  barcode: 'barcode', ean: 'barcode', upc: 'barcode', gtin: 'barcode',
  manufacturer: 'manufacturer', brand: 'manufacturer', make: 'manufacturer', vendor: 'manufacturer', tillverkare: 'manufacturer',
  model: 'model', mpn: 'model', part_number: 'model', model_number: 'model', modell: 'model',
  condition: 'condition', notes: 'notes', note: 'notes', comment: 'notes', comments: 'notes',
  price: 'price', cost: 'price', value: 'price', paid: 'price', pris: 'price',
  currency: 'currency', store: 'store', shop: 'store', seller: 'store', retailer: 'store', butik: 'store',
  order: 'order_ref', order_ref: 'order_ref', order_number: 'order_ref', invoice: 'order_ref',
  purchased: 'purchased_on', purchased_on: 'purchased_on', purchase_date: 'purchased_on', bought: 'purchased_on', date: 'purchased_on',
  warranty: 'warranty_until', warranty_until: 'warranty_until', warranty_end: 'warranty_until', garanti: 'warranty_until',
};

export const norm = (h: string) => h.trim().toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '');

/** Best-guess mapping from header names; unknown columns become specs (`spec.<header>`). */
export function guessMapping(headers: string[]): Target[] {
  const used = new Set<Target>();
  return headers.map((h) => {
    const n = norm(h);
    if (n.startsWith('spec_')) return `spec.${n.slice(5)}` as Target;
    const t = ALIASES[n] ?? '';
    if (t && !used.has(t)) return used.add(t), t;
    return n ? (`spec.${n}` as Target) : '';
  });
}

export interface RowPlan {
  line: number;
  action: 'create' | 'update' | 'skip';
  reason?: string;
  itemId?: string;
  item: Record<string, unknown>;
  purchase: Record<string, unknown> | null;
  locationPath: string[];
  category: string | null;
}
export interface ImportPlan {
  rows: RowPlan[];
  newLocations: string[];
  newCategories: string[];
  counts: { create: number; update: number; skip: number };
}

/** ISO date from 2026-03-01, 2026/3/1, 1.3.2026, 01/03/2026 (day first, as in most of Europe). */
export function parseDate(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t);
  if (m) return iso(+m[3], +m[2], +m[1]);
  return null;
}
function iso(y: number, mo: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

function typedSpec(v: string): string | number | boolean {
  const t = v.trim();
  if (/^-?\d+([.,]\d+)?$/.test(t)) return Number(t.replace(',', '.'));
  if (/^(true|yes|ja)$/i.test(t)) return true;
  if (/^(false|no|nej)$/i.test(t)) return false;
  return t;
}

const splitPath = (s: string) => s.split(/\s*(?:\/|>|›|\\)\s*/).map((x) => x.trim()).filter(Boolean);

export function planImport(r: Replica, rows: string[][], mapping: Target[], opts: { hasHeader: boolean; defaultCurrency: string }): ImportPlan {
  const db = r.db;
  const locs = db.all<{ id: string; parent_id: string | null; name: string | null }>('SELECT id, parent_id, name FROM locations WHERE deleted = 0');
  const locKey = new Map<string, string>(); // "garage/shelf 2" → id
  const pathOf = (id: string, guard = 0): string[] => {
    const l = locs.find((x) => x.id === id);
    if (!l || guard > 32) return [];
    return [...(l.parent_id ? pathOf(l.parent_id, guard + 1) : []), (l.name ?? '').toLowerCase()];
  };
  for (const l of locs) locKey.set(pathOf(l.id).join('/'), l.id);
  const leafByName = new Map<string, string[]>();
  for (const l of locs) {
    const k = (l.name ?? '').toLowerCase();
    leafByName.set(k, [...(leafByName.get(k) ?? []), l.id]);
  }
  const cats = new Set(db.all<{ name: string }>('SELECT name FROM categories WHERE deleted = 0 AND name IS NOT NULL').map((c) => c.name.toLowerCase()));
  const newLocations = new Set<string>();
  const newCategories = new Map<string, string>();
  const seenKeys = new Set<string>();

  const out: RowPlan[] = [];
  const body = opts.hasHeader ? rows.slice(1) : rows;
  body.forEach((cells, i) => {
    const line = i + (opts.hasHeader ? 2 : 1);
    const v: Partial<Record<string, string>> = {};
    mapping.forEach((t, c) => {
      if (t && cells[c] != null && cells[c].trim() !== '') v[t] = cells[c].trim();
    });
    const plan: RowPlan = { line, action: 'create', item: {}, purchase: null, locationPath: [], category: null };
    out.push(plan);
    if (!v.name) return Object.assign(plan, { action: 'skip', reason: 'no name' });

    const item = plan.item;
    item.name = v.name;
    for (const f of ['serial', 'barcode', 'manufacturer', 'model', 'notes'] as const) if (v[f]) item[f] = v[f];
    if (v.condition) {
      const c = v.condition.toLowerCase();
      item.condition = ['new', 'used', 'faulty', 'rma', 'retired'].includes(c) ? c : 'used';
    }
    if (v.qty != null) {
      const n = Number(v.qty.replace(',', '.'));
      if (!Number.isFinite(n)) return Object.assign(plan, { action: 'skip', reason: `quantity "${v.qty}" is not a number` });
      item.tracking = 'stock';
      item.qty = Math.trunc(n);
      if (v.low_stock_threshold && Number.isFinite(Number(v.low_stock_threshold))) item.low_stock_threshold = Math.trunc(Number(v.low_stock_threshold));
    } else item.tracking = 'unit';
    for (const [k, val] of Object.entries(v)) if (k.startsWith('spec.') && val) item[k] = typedSpec(val);

    if (v.location) {
      const parts = splitPath(v.location);
      plan.locationPath = parts;
      const key = parts.map((p) => p.toLowerCase()).join('/');
      if (!locKey.has(key)) {
        // A single name that matches exactly one existing place anywhere in the tree is that place.
        const leaf = parts.length === 1 ? leafByName.get(key) : undefined;
        if (leaf?.length === 1) locKey.set(key, leaf[0]);
        else for (let d = 1; d <= parts.length; d++) {
          const k = parts.slice(0, d).map((p) => p.toLowerCase()).join('/');
          if (!locKey.has(k)) newLocations.add(parts.slice(0, d).join(' / '));
        }
      }
    }
    if (v.category) {
      plan.category = v.category;
      if (!cats.has(v.category.toLowerCase())) newCategories.set(v.category.toLowerCase(), v.category);
    }

    const price = v.price != null ? parseMoney(v.price.replace(/[^\d.,\s'-]/g, '')) : null;
    if (v.price != null && price == null) return Object.assign(plan, { action: 'skip', reason: `price "${v.price}" is not a number` });
    const purchased_on = v.purchased_on ? parseDate(v.purchased_on) : null;
    const warranty_until = v.warranty_until ? parseDate(v.warranty_until) : null;
    if (v.purchased_on && !purchased_on) return Object.assign(plan, { action: 'skip', reason: `date "${v.purchased_on}" not understood` });
    if (v.warranty_until && !warranty_until) return Object.assign(plan, { action: 'skip', reason: `date "${v.warranty_until}" not understood` });
    if (price != null || v.store || v.order_ref || purchased_on || warranty_until) {
      const cur = (v.currency ?? /[A-Z]{3}/.exec(v.price ?? '')?.[0] ?? opts.defaultCurrency).toUpperCase().slice(0, 3);
      plan.purchase = Object.fromEntries(
        Object.entries({ price_cents: price, currency: price != null ? cur : null, store: v.store, order_ref: v.order_ref, purchased_on, warranty_until })
          .filter(([, x]) => x != null && x !== ''),
      );
    }

    // Re-importing the same sheet updates instead of duplicating: match on serial, then barcode.
    const key = v.serial ? `s:${v.serial}` : v.barcode && item.tracking === 'stock' ? `b:${v.barcode}` : null;
    if (key) {
      if (seenKeys.has(key)) return Object.assign(plan, { action: 'skip', reason: `duplicate ${v.serial ? 'serial' : 'barcode'} in file` });
      seenKeys.add(key);
      const hit = v.serial
        ? db.get<{ id: string }>('SELECT id FROM items WHERE serial = ?1 AND deleted = 0', [v.serial])
        : db.get<{ id: string }>("SELECT id FROM items WHERE barcode = ?1 AND tracking = 'stock' AND deleted = 0", [v.barcode]);
      if (hit) Object.assign(plan, { action: 'update', itemId: hit.id });
    }
  });

  const counts = { create: 0, update: 0, skip: 0 };
  for (const p of out) counts[p.action]++;
  return { rows: out, newLocations: [...newLocations], newCategories: [...newCategories.values()], counts };
}

export function applyImport(r: Replica, plan: ImportPlan): { created: number; updated: number } {
  const db = r.db;
  let created = 0;
  let updated = 0;
  db.tx(() => {
    const locId = (parts: string[]): string | null => {
      let parent: string | null = null;
      if (parts.length === 1) {
        const leaf = db.all<{ id: string }>('SELECT id FROM locations WHERE deleted = 0 AND lower(name) = lower(?1)', [parts[0]]);
        if (leaf.length === 1) return leaf[0].id;
      }
      for (const name of parts) {
        const hit: { id: string } | undefined = db.get<{ id: string }>(
          `SELECT id FROM locations WHERE deleted = 0 AND lower(name) = lower(?1) AND parent_id IS ?2 ORDER BY id LIMIT 1`,
          [name, parent],
        );
        parent = hit ? hit.id : r.create('location', { name, kind: 'other', ...(parent ? { parent_id: parent } : {}) });
      }
      return parent;
    };
    const catId = (name: string) =>
      db.get<{ id: string }>('SELECT id FROM categories WHERE deleted = 0 AND lower(name) = lower(?1) ORDER BY id LIMIT 1', [name])?.id ??
      r.create('category', { name });

    for (const p of plan.rows) {
      if (p.action === 'skip') continue;
      const fields = { ...p.item };
      if (p.locationPath.length) fields.location_id = locId(p.locationPath);
      if (p.category) fields.category_id = catId(p.category);
      let id: string;
      if (p.action === 'update' && p.itemId) {
        id = p.itemId;
        // Counted stock from a sheet is a recount: it sets the base, like the Recount button.
        r.update('item', id, fields);
        updated++;
      } else {
        id = r.create('item', fields);
        created++;
      }
      if (p.purchase) {
        const same = db.get<{ id: string }>(
          'SELECT id FROM purchases WHERE item_id = ?1 AND deleted = 0 AND purchased_on IS ?2 AND price_cents IS ?3',
          [id, p.purchase.purchased_on ?? null, p.purchase.price_cents ?? null],
        );
        if (same) r.update('purchase', same.id, p.purchase);
        else r.create('purchase', { item_id: id, ...p.purchase });
      }
    }
  });
  return { created, updated };
}
