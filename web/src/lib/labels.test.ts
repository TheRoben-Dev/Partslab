import { describe, expect, it } from 'vitest';
import { A4, labelsPdf, layout, PRESETS, winAnsi } from './labels';

describe('labels', () => {
  it('every preset fits on A4', () => {
    for (const p of PRESETS) {
      const right = p.left + (p.cols - 1) * p.pitchX + p.width;
      const bottom = p.top + (p.rows - 1) * p.pitchY + p.height;
      expect(right, p.id).toBeLessThanOrEqual(A4.width + 0.01);
      expect(bottom, p.id).toBeLessThanOrEqual(A4.height + 0.01);
    }
  });

  it('skips used labels and flows onto new pages', () => {
    const p = PRESETS.find((x) => x.id === 'L7160')!; // 3 × 7 = 21
    const pos = layout(25, { preset: p, skip: 20 });
    expect(pos[0]).toMatchObject({ page: 0, x: p.left + 2 * p.pitchX });
    expect(pos[1]).toMatchObject({ page: 1, x: p.left, y: p.top });
    expect(pos.at(-1)!.page).toBe(2); // slots 20..44 of 21 per page
  });

  it('keeps Nordic characters, replaces what Helvetica cannot encode', () => {
    expect(winAnsi('Förråd – hylla 2 🔧 ✓')).toBe('Förråd – hylla 2 ? ?');
  });

  it('renders a PDF', async () => {
    const bytes = await labelsPdf(
      [{ code: 'L-7KQ2MX', title: 'Garage › Shelf 2 › Bin A3', subtitle: 'House / Garage', url: 'https://pl.example.ts.net/#/l/L-7KQ2MX' }],
      { preset: PRESETS[0] },
    );
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(1000);
  });
});
