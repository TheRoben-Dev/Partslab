import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { InventoryRow } from '../engine/inventory';
import { insurancePdf } from './insurance';

const row = (i: number, extra: Partial<InventoryRow> = {}): InventoryRow => ({
  id: `i${i}`, name: `Item ${i} with a rather long name that must be cut to fit the column of the report`, category: 'Tools',
  location: i < 20 ? 'Garage / Shelf 2' : 'Office', manufacturer: 'Bosch', model: 'GSR 18V', serial: `SN${i}`, qty: null,
  condition: 'used', price_cents: 129900, currency: 'SEK', purchased_on: '2024-01-02', store: 'Jula', warranty_until: null,
  photo: null, receipts: 0, ...extra,
});

describe('insurance pdf', () => {
  it('renders summary + paged rows with photos, non-Latin text and locale money', async () => {
    const png = readFileSync(new URL('../../public/icon-192.png', import.meta.url));
    const rows = [row(0, { photo: 'p', name: 'Säg 雪 ✓ “Hitachi”' }), ...Array.from({ length: 40 }, (_, i) => row(i + 1))];
    const pdf = await insurancePdf(rows, {
      title: 'Hemförsäkring – inventarielista', scope: 'Everything', photos: true,
      getPhoto: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
    });
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(5); // summary + 41 rows at ~8 per page
  });
});
