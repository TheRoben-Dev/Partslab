export function timeAgo(ms: number | null): string {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function shortDevice(id: string | null): string {
  if (!id) return '?';
  return id === 'server' ? 'server' : id.replaceAll('-', '').slice(-6);
}

const FIELD_LABEL: Record<string, string> = {
  location_id: 'Place', category_id: 'Type', parent_id: 'Inside', qty: 'Quantity', low_stock_threshold: 'Low-stock alert',
  label_code: 'Label code', price_cents: 'Price (cents)', order_ref: 'Order number', rma_number: 'RMA number',
};

/** "location_id" → "Place", "spec.capacity_gb" → "Capacity gb". */
export function fieldLabel(field: string): string {
  const s = FIELD_LABEL[field] ?? field.replace(/^spec\./, '').replaceAll('_', ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function jsonText(v: string | null): string {
  if (v == null) return '∅';
  try {
    const x = JSON.parse(v);
    return x === null ? '∅' : typeof x === 'string' ? x : JSON.stringify(x);
  } catch {
    return v;
  }
}

const UNIT_LABEL: Record<string, string> = {
  kb: 'KB', mb: 'MB', gb: 'GB', tb: 'TB', hz: 'Hz', khz: 'kHz', mhz: 'MHz', ghz: 'GHz', w: 'W', kw: 'kW', mw: 'mW',
  mm: 'mm', cm: 'cm', m: 'm', in: 'in', v: 'V', mv: 'mV', mah: 'mAh', ah: 'Ah', wh: 'Wh', rpm: 'rpm',
};

/** "capacity_gb", 32 → "32 GB"; "type", "DDR4" → "DDR4"; "ecc", true → "ecc". */
export function specChip(key: string, value: unknown): string {
  const unit = UNIT_LABEL[key.split('_').at(-1) ?? ''];
  if (typeof value === 'number') {
    const n = Number.isInteger(value) ? String(value) : String(+value.toFixed(3));
    return unit ? `${n} ${unit}` : `${key.replaceAll('_', ' ')} ${n}`;
  }
  if (value === 'true' || value === true) return key.replaceAll('_', ' ');
  if (value === 'false' || value === false) return `no ${key.replaceAll('_', ' ')}`;
  return String(value);
}

export function specChips(json: string | null, max = 4): string[] {
  if (!json) return [];
  try {
    return (JSON.parse(json) as [string, unknown][]).slice(0, max).map(([k, v]) => specChip(k, v));
  } catch {
    return [];
  }
}

/** "5499.5" / "5 499,50" → 549950 cents; null when empty or not a number. */
export function parseMoney(s: unknown): number | null {
  const t = String(s ?? '').trim().replace(/[\s ']/g, '');
  if (!t) return null;
  // The last , or . followed by 1-2 digits is the decimal separator; any other separators group thousands.
  const m = /^(.*?)[.,](\d{1,2})$/.exec(t);
  const whole = (m ? m[1] : t).replace(/[.,]/g, '');
  if (!/^-?\d+$/.test(whole)) return null;
  const frac = m ? m[2].padEnd(2, '0') : '00';
  return Number(whole) * 100 + Math.sign(Number(whole) || 1) * Number(frac);
}

export function money(cents: number | null, currency: string | null): string {
  if (cents == null) return '';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'EUR' }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency ?? ''}`.trim();
  }
}

export const today = () => new Date().toISOString().slice(0, 10);

/** ISO date + whole years, e.g. warranty length from the purchase date. */
export function addYears(iso: string, years: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}
