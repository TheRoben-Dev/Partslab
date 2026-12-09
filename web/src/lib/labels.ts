// A4 sticker-sheet label PDFs with vector QR codes. Generated on the device, works offline.
import QRCode from 'qrcode';

export interface SheetPreset {
  id: string;
  name: string;
  cols: number;
  rows: number;
  /** mm */
  width: number;
  height: number;
  top: number;
  left: number;
  pitchX: number;
  pitchY: number;
}

// Avery/Zweckform-compatible A4 layouts (210 × 297 mm). Print at 100 % ("actual size").
export const PRESETS: SheetPreset[] = [
  { id: 'L7651', name: '65 per sheet · 38.1 × 21.2 mm (L7651)', cols: 5, rows: 13, width: 38.1, height: 21.2, top: 10.7, left: 4.75, pitchX: 40.6, pitchY: 21.2 },
  { id: 'L7159', name: '24 per sheet · 63.5 × 33.9 mm (L7159)', cols: 3, rows: 8, width: 63.5, height: 33.9, top: 12.9, left: 7.2, pitchX: 66.0, pitchY: 33.9 },
  { id: 'L7160', name: '21 per sheet · 63.5 × 38.1 mm (L7160)', cols: 3, rows: 7, width: 63.5, height: 38.1, top: 15.15, left: 7.2, pitchX: 66.0, pitchY: 38.1 },
  { id: 'L7163', name: '14 per sheet · 99.1 × 38.1 mm (L7163)', cols: 2, rows: 7, width: 99.1, height: 38.1, top: 15.15, left: 4.65, pitchX: 101.6, pitchY: 38.1 },
];

export interface LabelEntry {
  code: string;
  title: string;
  subtitle?: string;
  url: string;
}

export interface LayoutOptions {
  preset: SheetPreset;
  /** Skip this many labels on the first sheet (partly used sheet). */
  skip?: number;
  /** Printer calibration in mm. */
  offsetX?: number;
  offsetY?: number;
}

export const A4 = { width: 210, height: 297 };

/** Position (mm from the top-left of the page) of every label, across as many pages as needed. */
export function layout(count: number, o: LayoutOptions) {
  const per = o.preset.cols * o.preset.rows;
  const skip = Math.max(0, Math.min(o.skip ?? 0, per - 1));
  return Array.from({ length: count }, (_, i) => {
    const slot = i + skip;
    const page = Math.floor(slot / per);
    const s = slot % per;
    const col = s % o.preset.cols;
    const row = Math.floor(s / o.preset.cols);
    return {
      page,
      x: o.preset.left + col * o.preset.pitchX + (o.offsetX ?? 0),
      y: o.preset.top + row * o.preset.pitchY + (o.offsetY ?? 0),
    };
  });
}

/** Helvetica in pdf-lib only encodes WinAnsi: keep Latin-1 text (åäöüé…), replace the rest. */
export function winAnsi(s: string): string {
  // WinAnsi also has – — ’ “ ” … € which pdf-lib encodes fine; everything else becomes '?'.
  return s.normalize('NFC').replace(/[^\x20-\x7e\xa0-\xff–—‘’“”…€]/gu, '?');
}

export async function labelsPdf(entries: LabelEntry[], o: LayoutOptions): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const mm = (v: number) => (v * 72) / 25.4;
  const doc = await PDFDocument.create();
  doc.setTitle('Partslab labels');
  doc.setProducer('Partslab');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const pages: ReturnType<typeof doc.addPage>[] = [];
  const pos = layout(entries.length, o);
  const p = o.preset;
  const pad = Math.min(1.6, p.height * 0.08);
  const qrSize = p.height - 2 * pad;

  const wrap = (text: string, f: typeof font, size: number, max: number, maxLines: number) => {
    const words = winAnsi(text).split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (f.widthOfTextAtSize(next, size) <= max || !cur) cur = next;
      else {
        lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
    const truncated = lines.length > maxLines || lines.some((l) => f.widthOfTextAtSize(l, size) > max);
    const kept = lines.slice(0, maxLines);
    if (truncated) kept[kept.length - 1] = fit(lines.slice(maxLines - 1).join(' '), f, size, max);
    return { lines: kept, truncated };
  };
  const fit = (text: string, f: typeof font, size: number, max: number) => {
    let t = winAnsi(text);
    while (t.length > 1 && f.widthOfTextAtSize(t, size) > max) t = `${t.replace(/…$/, '').slice(0, -1)}…`;
    return t;
  };

  entries.forEach((e, i) => {
    const { page, x, y } = pos[i];
    while (pages.length <= page) pages.push(doc.addPage([mm(A4.width), mm(A4.height)]));
    const pg = pages[page];
    const top = A4.height - y; // pdf origin is bottom-left
    // QR code as vector modules (crisp at any printer resolution).
    const qr = QRCode.create(e.url, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size;
    const quiet = 1; // modules; label edge supplies the rest of the quiet zone
    const cell = qrSize / (n + 2 * quiet);
    const qx = x + pad + quiet * cell;
    const qy = top - pad - quiet * cell;
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++)
        if (qr.modules.get(r, c))
          pg.drawRectangle({ x: mm(qx + c * cell), y: mm(qy - (r + 1) * cell), width: mm(cell) + 0.05, height: mm(cell) + 0.05, color: rgb(0, 0, 0) });
    // Text block to the right of the QR.
    const tx = x + pad + qrSize + pad;
    const tw = p.width - (tx - x) - pad;
    // Title: wrap onto up to 2 lines on taller labels before shrinking or truncating.
    const maxLines = p.height >= 30 ? 2 : 1;
    let titleSize = Math.min(11, p.height * 0.3);
    let lines = wrap(e.title, bold, titleSize, mm(tw), maxLines);
    while (titleSize > Math.min(8, p.height * 0.3) && lines.truncated) {
      titleSize -= 0.5;
      lines = wrap(e.title, bold, titleSize, mm(tw), maxLines);
    }
    lines.lines.forEach((line, li) =>
      pg.drawText(line, { x: mm(tx), y: mm(top - pad) - titleSize * (li + 1) - li * 1, size: titleSize, font: bold }),
    );
    const codeSize = Math.max(6, Math.min(10, p.height * 0.24));
    const titleBottom = mm(top - pad) - lines.lines.length * (titleSize + 1);
    const mid = mm(top - p.height / 2) - codeSize / 3;
    pg.drawText(winAnsi(e.code), { x: mm(tx), y: Math.min(mid, titleBottom - codeSize - 1), size: codeSize, font: mono });
    if (e.subtitle) {
      const subSize = Math.max(5, Math.min(7, p.height * 0.16));
      pg.drawText(fit(e.subtitle, font, subSize, mm(tw)), { x: mm(tx), y: mm(top - p.height + pad) + 1, size: subSize, font, color: rgb(0.3, 0.3, 0.3) });
    }
  });
  if (!pages.length) doc.addPage([mm(A4.width), mm(A4.height)]);
  return doc.save();
}
