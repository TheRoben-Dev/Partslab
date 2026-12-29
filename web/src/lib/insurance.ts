// Insurance inventory PDF, generated on the device (pdf-lib): a summary page with totals per
// currency, then one row per item with identifiers, purchase details and its first photo, if any.
import type { InventoryRow } from '../engine/inventory';
import { totals } from '../engine/inventory';
import { winAnsi } from './labels';
import { money } from './format';

const MM = 72 / 25.4;
const W = 210 * MM;
const H = 297 * MM;
const M = 15 * MM;
const PHOTO_ROW = 30 * MM; // rows without a photo are only as tall as their text
const THUMB = 26 * MM;

export interface InsuranceOptions {
  title: string;
  scope: string; // "Everything" or a place path
  owner?: string;
  photos: boolean;
  getPhoto: (sha256: string) => Promise<ArrayBuffer | null>;
}

export async function insurancePdf(rows: InventoryRow[], o: InsuranceOptions): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  doc.setTitle(winAnsi(o.title));
  doc.setCreator('Partslab');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const grey = rgb(0.4, 0.4, 0.45);
  const line = rgb(0.82, 0.82, 0.85);
  const now = new Date();
  // Intl uses thin/narrow no-break spaces as group separators; WinAnsi has neither.
  const t = (s: string | null | undefined) => winAnsi((s ?? '').replace(/[\u2009\u202f]/g, '\u00a0'));
  const fit = (s: string, f = font, size = 9, max = 100 * MM) => {
    const full = t(s);
    if (f.widthOfTextAtSize(full, size) <= max) return full;
    let x = full;
    while (x && f.widthOfTextAtSize(`${x}…`, size) > max) x = x.slice(0, -1);
    return `${x.trimEnd()}…`;
  };

  // Summary page
  let page = doc.addPage([W, H]);
  let y = H - M - 10;
  page.drawText(t(o.title), { x: M, y, size: 22, font: bold });
  y -= 22;
  page.drawText(t(`Generated ${now.toISOString().slice(0, 10)} ${now.toTimeString().slice(0, 5)} · ${o.scope}`), { x: M, y, size: 10, font, color: grey });
  if (o.owner) page.drawText(t(o.owner), { x: M, y: (y -= 14), size: 10, font, color: grey });
  y -= 34;
  const tot = totals(rows);
  const stat = (label: string, value: string) => {
    page.drawText(t(label), { x: M, y, size: 10, font, color: grey });
    page.drawText(t(value), { x: M + 60 * MM, y, size: 12, font: bold });
    y -= 20;
  };
  stat('Items', String(rows.length));
  for (const [cur, cents] of tot.byCurrency) stat(`Purchase value (${cur})`, money(cents, cur));
  if (tot.unpriced) stat('Items without a price', String(tot.unpriced));
  stat('Items with a photo', String(rows.filter((r) => r.photo).length));
  stat('Items with a receipt', String(rows.filter((r) => r.receipts).length));
  y -= 10;
  for (const s of [
    'Values are recorded purchase prices, not replacement values.',
    'Receipts and photos are stored in Partslab and can be exported on request.',
  ]) page.drawText(t(s), { x: M, y: (y -= 13), size: 9, font, color: grey });

  // Item rows
  const footer = () => {
    const n = doc.getPageCount();
    page.drawText(t(`${o.title} · page ${n}`), { x: M, y: M / 2, size: 8, font, color: grey });
  };
  footer();
  page = doc.addPage([W, H]);
  y = H - M;
  let lastLoc: string | null = null;
  for (const r of rows) {
    const bytes = o.photos && r.photo ? await o.getPhoto(r.photo).catch(() => null) : null;
    let img = null;
    if (bytes) {
      const b = new Uint8Array(bytes);
      try {
        img = b[0] === 0xff && b[1] === 0xd8 ? await doc.embedJpg(b) : b[0] === 0x89 && b[1] === 0x50 ? await doc.embedPng(b) : null;
      } catch {
        img = null;
      }
    }
    const textW = W - 2 * M - 40 * MM - (img ? THUMB + 5 * MM : 0);
    const missing = o.photos && r.photo && !img ? 'Photo not on this device' : '';
    const details = [
      { s: [r.manufacturer, r.model, r.category].filter(Boolean).join(' · '), f: font, size: 9, grey: false },
      { s: [r.serial ? `S/N ${r.serial}` : '', r.qty != null ? `Qty ${r.qty}` : '', r.condition ?? ''].filter(Boolean).join('   '), f: mono, size: 8.5, grey: false },
      {
        s: [r.purchased_on ? `Bought ${r.purchased_on}` : '', r.store ?? '', r.warranty_until ? `Warranty to ${r.warranty_until}` : '',
          r.receipts ? 'Receipt on file' : '', missing].filter(Boolean).join(' · '),
        f: font, size: 8.5, grey: true,
      },
    ].filter((d) => d.s);
    const ROW = Math.max(img ? PHOTO_ROW : 0, 13 + details.length * 13 + 12);
    const needHeader = r.location !== lastLoc;
    if (y - ROW - (needHeader ? 18 : 0) < M) {
      footer();
      page = doc.addPage([W, H]);
      y = H - M;
      lastLoc = null;
    }
    if (r.location !== lastLoc) {
      page.drawText(fit(r.location || 'No place', bold, 11, W - 2 * M), { x: M, y: y - 12, size: 11, font: bold });
      y -= 18;
      lastLoc = r.location;
    }
    const top = y;
    page.drawText(fit(r.name || 'Unnamed', bold, 11, textW), { x: M, y: top - 13, size: 11, font: bold });
    details.forEach((d, i) =>
      page.drawText(fit(d.s, d.f, d.size, textW), { x: M, y: top - 26 - i * 13, size: d.size, font: d.f, ...(d.grey ? { color: grey } : {}) }));
    if (img) {
      const s = Math.min(THUMB / img.width, THUMB / img.height);
      page.drawImage(img, {
        x: M + textW + 5 * MM + (THUMB - img.width * s) / 2, y: top - 2 - THUMB + (THUMB - img.height * s) / 2,
        width: img.width * s, height: img.height * s,
      });
    }
    const price = r.price_cents != null ? t(money(r.price_cents, r.currency)) : '-';
    page.drawText(price, { x: W - M - bold.widthOfTextAtSize(price, 11), y: top - 13, size: 11, font: bold });
    y -= ROW;
    page.drawLine({ start: { x: M, y: y + 2 }, end: { x: W - M, y: y + 2 }, thickness: 0.4, color: line });
  }
  if (!rows.length) page.drawText('No items.', { x: M, y: y - 14, size: 11, font });
  footer();
  return doc.save();
}
