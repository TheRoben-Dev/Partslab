// Short human-readable label codes (printed under QR codes) and resolving scanned text.
import type { Db } from './db';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 6 Crockford base32 chars from the random tail of a UUIDv7 (30 bits). */
export function shortCode(prefix: 'I' | 'L', id: string, salt = 0): string {
  const hex = id.replaceAll('-', '');
  let n = (parseInt(hex.slice(-8), 16) + salt * 0x9e3779b1) >>> 0;
  let out = '';
  for (let i = 0; i < 6; i++) {
    out = CROCKFORD[n & 31] + out;
    n >>>= 5;
  }
  return `${prefix}-${out}`;
}

/** Normalizes what a person types or a scanner reads: case, Crockford look-alikes, spaces. */
export function normalizeCode(s: string): string {
  return s.trim().toUpperCase().replace(/\s+/g, '').replace(/O/g, '0').replace(/[IL]/g, (c, i) => (i === 0 ? c : '1'));
}

export type Resolved =
  | { type: 'item'; id: string }
  | { type: 'location'; id: string }
  | { type: 'barcode'; code: string; items: { id: string; name: string | null }[] };

/** Extracts a label code from our own QR payload (`…/#/l/<code>`) or returns the raw text. */
export function payloadCode(text: string): string | null {
  const m = /#\/l\/([A-Za-z0-9-]+)\s*$/.exec(text.trim());
  return m ? decodeURIComponent(m[1]) : null;
}

export function resolveScan(db: Db, text: string): Resolved {
  const raw = text.trim();
  const code = payloadCode(raw) ?? raw;
  const norm = normalizeCode(code);
  const loc = db.get<{ id: string }>(
    'SELECT id FROM locations WHERE deleted = 0 AND (upper(code) = ?1 OR upper(code) = ?2) LIMIT 1',
    [code.toUpperCase(), norm],
  );
  if (loc) return { type: 'location', id: loc.id };
  const item = db.get<{ id: string }>(
    'SELECT id FROM items WHERE deleted = 0 AND (upper(label_code) = ?1 OR upper(label_code) = ?2) LIMIT 1',
    [code.toUpperCase(), norm],
  );
  if (item) return { type: 'item', id: item.id };
  const items = db.all<{ id: string; name: string | null }>(
    'SELECT id, name FROM items WHERE deleted = 0 AND (barcode = ?1 OR serial = ?1) ORDER BY name LIMIT 20',
    [raw],
  );
  if (items.length === 1) return { type: 'item', id: items[0].id };
  return { type: 'barcode', code: raw, items };
}

/** Codes that are free to assign for the given entity ids (existing codes are kept). */
export function assignCodes(db: Db, entity: 'item' | 'location', ids: string[]): Map<string, string> {
  const table = entity === 'item' ? 'items' : 'locations';
  const col = entity === 'item' ? 'label_code' : 'code';
  const taken = new Set(
    db
      .all<{ c: string }>(`SELECT upper(label_code) AS c FROM items WHERE label_code IS NOT NULL
         UNION SELECT upper(code) FROM locations WHERE code IS NOT NULL`)
      .map((r) => r.c),
  );
  const out = new Map<string, string>();
  for (const id of ids) {
    const existing = db.get<{ c: string | null }>(`SELECT ${col} AS c FROM ${table} WHERE id = ?1`, [id])?.c;
    if (existing) continue;
    let salt = 0;
    let code = shortCode(entity === 'item' ? 'I' : 'L', id);
    while (taken.has(code)) code = shortCode(entity === 'item' ? 'I' : 'L', id, ++salt);
    taken.add(code);
    out.set(id, code);
  }
  return out;
}
