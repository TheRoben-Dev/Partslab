import { describe, expect, it } from 'vitest';
import { addYears, parseMoney } from './format';

describe('money parsing', () => {
  it('handles both decimal separators and grouping', () => {
    expect(parseMoney('5499')).toBe(549900);
    expect(parseMoney('5 499,50')).toBe(549950);
    expect(parseMoney('1,299.9')).toBe(129990);
    expect(parseMoney('1.299,95')).toBe(129995);
    expect(parseMoney('')).toBeNull();
    expect(parseMoney('abc')).toBeNull();
    expect(addYears('2024-02-29', 1)).toBe('2025-03-01');
    expect(addYears('2026-03-01', 2)).toBe('2028-03-01');
  });
});
