// RFC 4180 CSV, tolerant of what spreadsheets actually export: BOM, CRLF, `;` or tab
// separators (Excel in comma-decimal locales), quoted fields with embedded newlines.

export function detectDelimiter(text: string): string {
  const head = text.slice(0, 4096).split(/\r?\n/).slice(0, 5);
  let best = ',';
  let score = 0;
  for (const d of [',', ';', '\t', '|']) {
    const counts = head.map((l) => splitLine(l, d).length);
    const s = counts.every((c) => c === counts[0]) && counts[0] > 1 ? counts[0] * 10 : Math.max(...counts);
    if (s > score) (score = s), (best = d);
  }
  return best;
}

function splitLine(line: string, d: string): string[] {
  return parseCsv(line, d)[0] ?? [];
}

export function parseCsv(text: string, delimiter?: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const d = delimiter ?? detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') (field += '"'), i++;
        else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === d) row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

const needsQuote = /[",\r\n;]|^\s|\s$/;
/** CSV with a header row; `;`-safe quoting so it opens cleanly in Excel everywhere. */
export function toCsv(rows: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined) => {
    const s = v == null ? '' : String(v);
    // Leading = + - @ would be run as a formula by spreadsheets (CSV injection).
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return needsQuote.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
