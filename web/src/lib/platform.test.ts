import { describe, expect, it } from 'vitest';
import { parsePairLink, publicBase } from './platform';

describe('platform', () => {
  it('parses pasted pairing links', () => {
    expect(parsePairLink('https://box.tail1.ts.net/#/pair?code=K7PQ-M2XD-9H')).toEqual({ server: 'https://box.tail1.ts.net', code: 'K7PQ-M2XD-9H' });
    expect(parsePairLink('  https://box:8443/#/pair?code=AB  ')).toEqual({ server: 'https://box:8443', code: 'AB' });
    expect(parsePairLink('K7PQ-M2XD-9H')).toBeNull();
    expect(parsePairLink('https://box/#/settings')).toBeNull();
  });
  it('links always point at the server', () => {
    expect(publicBase('https://box.ts.net/')).toBe('https://box.ts.net');
  });
});
