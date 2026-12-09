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
