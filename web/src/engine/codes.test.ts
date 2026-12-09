import { describe, expect, it } from 'vitest';
import { assignCodes, normalizeCode, resolveScan, shortCode } from './codes';
import { Replica } from './replica';
import { memoryDb } from './testdb';

describe('label codes + scan resolution', () => {
  it('short codes are stable, 6 Crockford chars', () => {
    const id = '0193a4c2-7e1f-7abc-9def-0123456789ab';
    expect(shortCode('L', id)).toMatch(/^L-[0-9A-HJKMNP-TV-Z]{6}$/);
    expect(shortCode('L', id)).toBe(shortCode('L', id));
    expect(shortCode('L', id, 1)).not.toBe(shortCode('L', id));
    expect(normalizeCode(' l-7kq2mo ')).toBe('L-7KQ2M0');
  });

  it('resolves our QR payloads, label codes and manufacturer barcodes', async () => {
    const r = Replica.open(await memoryDb());
    const bin = r.create('location', { name: 'Bin A3' });
    const item = r.create('item', { name: 'Noctua NF-A12', barcode: '9010018100014' });
    const codes = assignCodes(r.db, 'location', [bin]);
    const code = codes.get(bin)!;
    r.update('location', bin, { code });
    expect(assignCodes(r.db, 'location', [bin]).size).toBe(0); // keeps existing code
    expect(resolveScan(r.db, `https://pl.example.ts.net/#/l/${code}`)).toEqual({ type: 'location', id: bin });
    expect(resolveScan(r.db, code.toLowerCase())).toEqual({ type: 'location', id: bin });
    expect(resolveScan(r.db, '9010018100014')).toEqual({ type: 'item', id: item });
    expect(resolveScan(r.db, '4006381333931')).toEqual({ type: 'barcode', code: '4006381333931', items: [] });
  });
});
