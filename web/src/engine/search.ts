// Local spec search: "DDR4 >= 16GB", "SATA SSD in garage", "3200MHz", "m.2 in desk drawer".
// Parses the query into free-text terms, numeric spec filters and a location scope, and runs
// one SQL statement against the local replica (FTS5 + indexed item_specs).
import type { Db } from './db';

/** Unit → (family, factor to the family's base unit). */
const UNITS: Record<string, [string, number]> = {
  kb: ['bytes', 1 / 1024 / 1024], mb: ['bytes', 1 / 1024], gb: ['bytes', 1], tb: ['bytes', 1024],
  hz: ['freq', 1e-6], khz: ['freq', 1e-3], mhz: ['freq', 1], ghz: ['freq', 1000],
  mw: ['power', 1e-3], w: ['power', 1], kw: ['power', 1000],
  mm: ['length', 1], cm: ['length', 10], m: ['length', 1000], in: ['length', 25.4],
  mv: ['volt', 1e-3], v: ['volt', 1],
  mah: ['charge', 1], ah: ['charge', 1000], wh: ['energy', 1],
  rpm: ['rpm', 1], ms: ['time', 1], s: ['time', 1000],
};

export type Cmp = '>=' | '<=' | '>' | '<' | '=';

export interface ParsedQuery {
  terms: string[];
  numeric: { cmp: Cmp; value: number; unit: string }[];
  location?: string;
  /** `is:low`, `is:lent`, `is:rma`, `is:warranty` (under warranty), `is:expired` (warranty ended). */
  flags?: string[];
}

export const FLAGS: Record<string, string> = {
  low: `i.tracking = 'stock' AND i.low_stock_threshold IS NOT NULL AND COALESCE(i.qty, 0) <= i.low_stock_threshold`,
  lent: `EXISTS (SELECT 1 FROM loans x WHERE x.item_id = i.id AND x.deleted = 0 AND x.returned_on IS NULL)`,
  rma: `EXISTS (SELECT 1 FROM rmas x WHERE x.item_id = i.id AND x.deleted = 0
          AND COALESCE(x.status, 'open') NOT IN ('closed', 'refunded', 'replaced', 'denied'))`,
  warranty: `EXISTS (SELECT 1 FROM purchases x WHERE x.item_id = i.id AND x.deleted = 0 AND x.warranty_until >= date('now'))`,
  expired: `EXISTS (SELECT 1 FROM purchases x WHERE x.item_id = i.id AND x.deleted = 0 AND x.warranty_until < date('now'))
            AND NOT EXISTS (SELECT 1 FROM purchases x WHERE x.item_id = i.id AND x.deleted = 0 AND x.warranty_until >= date('now'))`,
};

export function parseQuery(q: string): ParsedQuery {
  let s = q.trim().toLowerCase();
  s = s.replace(/(>=|<=|>|<|=)\s+(?=\d)/g, '$1'); // ">= 16GB" → ">=16GB"
  // "16 GB" → "16gb", but only for a standalone number ("ddr4 in desk" must keep its "in"),
  // and never for "in", which is far more often the location keyword than inches.
  s = s.replace(/(^|[\s<>=])(\d+(?:\.\d+)?)\s+([a-z]+)\b/g, (m, pre, d, u) =>
    u in UNITS && u !== 'in' ? `${pre}${d}${u}` : m,
  );
  const tokens = s.split(/\s+/).filter(Boolean);
  const out: ParsedQuery = { terms: [], numeric: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'in' && i < tokens.length - 1) {
      out.location = tokens.slice(i + 1).join(' ');
      break;
    }
    const f = /^is:([a-z]+)$/.exec(t);
    if (f && f[1] in FLAGS) {
      (out.flags ??= []).push(f[1]);
      continue;
    }
    const m = /^(>=|<=|>|<|=)?(\d+(?:\.\d+)?)([a-z]+)$/.exec(t);
    if (m && m[3] in UNITS) {
      out.numeric.push({ cmp: (m[1] as Cmp) ?? '=', value: Number(m[2]), unit: m[3] });
      continue;
    }
    out.terms.push(t);
  }
  return out;
}

export interface SearchRow {
  id: string;
  name: string | null;
  tracking: string | null;
  qty: number | null;
  low_stock_threshold: number | null;
  location_id: string | null;
  location_name: string | null;
  category_name: string | null;
  /** JSON array of [key, value] pairs. */
  specs: string | null;
}

/** Unit of each spec key: from spec_fields definitions, else inferred from a `_gb`-style suffix. */
function specKeyUnits(db: Db): Map<string, string> {
  const units = new Map<string, string>();
  for (const r of db.all<{ key: string }>('SELECT DISTINCT key FROM item_specs')) {
    const suffix = r.key.split('_').at(-1)!;
    if (suffix in UNITS) units.set(r.key, suffix);
  }
  for (const r of db.all<{ key: string; unit: string }>(
    'SELECT key, lower(unit) AS unit FROM spec_fields WHERE deleted = 0 AND unit IS NOT NULL',
  )) {
    if (r.unit in UNITS) units.set(r.key, r.unit);
  }
  return units;
}

function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"*`;
}

/** Drives are often filed as "Storage" with only an interface and a size, so "ssd" and "hdd" are
 * also inferred from those: NVMe and M.2 are SSDs, SAS and 3.5" are hard drives. A 2.5" SATA or USB
 * drive could be either, so it matches both. An explicit drive type, or the other word anywhere on
 * the item, wins over the guess. */
const DRIVE: Record<string, { other: string; guess: string }> = {
  ssd: { other: 'hdd', guess: `(d.interface = 'nvme' OR d.form LIKE 'm.2%' OR d.form LIKE '2.5%')` },
  hdd: { other: 'ssd', guess: `(d.interface = 'sas' OR d.form LIKE '3.5%' OR (d.form LIKE '2.5%' AND d.interface <> 'nvme'))` },
};

function driveGuess(term: string, bind: (v: unknown) => string): string {
  const d = DRIVE[term];
  if (!d) return '';
  return ` OR (i.id IN (
      SELECT d.item_id FROM (
        SELECT item_id, lower(max(CASE WHEN key = 'interface' THEN text_value END)) AS interface,
               COALESCE(lower(max(CASE WHEN key = 'form_factor' THEN text_value END)), '') AS form
          FROM item_specs WHERE key IN ('interface', 'form_factor') GROUP BY item_id) d
       WHERE d.interface IN ('sata', 'nvme', 'sas', 'usb') AND ${d.guess}
         AND NOT EXISTS (SELECT 1 FROM item_specs t WHERE t.item_id = d.item_id AND t.key = 'drive_type'))
    AND i.id NOT IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ${bind(ftsPhrase(d.other))}))`;
}

export function search(db: Db, q: string, limit = 200): SearchRow[] {
  const p = parseQuery(q);
  const where: string[] = ['i.deleted = 0'];
  const params: unknown[] = [];
  const bind = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };

  for (const f of p.flags ?? []) where.push(`(${FLAGS[f]})`);

  for (const term of p.terms) {
    const fts = bind(ftsPhrase(term));
    const like = bind(`${term.replace(/[%_]/g, '')}%`);
    where.push(`(i.id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ${fts})
      OR c.name LIKE ${like} OR pc.name LIKE ${like}${driveGuess(term, bind)})`);
  }

  if (p.numeric.length) {
    const units = specKeyUnits(db);
    for (const n of p.numeric) {
      const [family, factor] = UNITS[n.unit];
      const keys = [...units].filter(([, u]) => UNITS[u][0] === family);
      if (keys.length === 0) {
        where.push('0');
        continue;
      }
      const ors = keys.map(([key, u]) => {
        // Convert the query value into the key's unit; small epsilon for unit round-trips.
        const v = (n.value * factor) / UNITS[u][1];
        const cmp = n.cmp === '=' ? `BETWEEN ${bind(v - 1e-9)} AND ${bind(v + 1e-9)}` : `${n.cmp} ${bind(v)}`;
        return `(s.key = ${bind(key)} AND s.num_value ${cmp})`;
      });
      where.push(`EXISTS (SELECT 1 FROM item_specs s WHERE s.item_id = i.id AND (${ors.join(' OR ')}))`);
    }
  }

  let cte = '';
  if (p.location) {
    const loc = bind(`%${p.location.replace(/[%_]/g, '')}%`);
    cte = `WITH RECURSIVE scope(id) AS (
      SELECT id FROM locations WHERE deleted = 0 AND (name LIKE ${loc} OR code LIKE ${loc})
      UNION SELECT l.id FROM locations l JOIN scope ON l.parent_id = scope.id WHERE l.deleted = 0)`;
    where.push('i.location_id IN (SELECT id FROM scope)');
  }

  const sql = `${cte}
    SELECT i.id, i.name, i.tracking, i.qty, i.low_stock_threshold, i.location_id,
           l.name AS location_name, c.name AS category_name,
           (SELECT json_group_array(json_array(s.key, COALESCE(s.text_value, s.num_value)))
              FROM item_specs s WHERE s.item_id = i.id) AS specs
      FROM items i
      LEFT JOIN locations l ON l.id = i.location_id
      LEFT JOIN categories c ON c.id = i.category_id
      LEFT JOIN categories pc ON pc.id = c.parent_id
     WHERE ${where.join(' AND ')}
     ORDER BY ${p.terms.length || p.numeric.length || p.location ? 'i.name COLLATE NOCASE' : 'i.id DESC'}
     LIMIT ${bind(limit)}`;
  return db.all<SearchRow>(sql, params);
}
