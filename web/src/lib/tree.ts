import type { Location } from '../worker/queries';

/** Places in tree order with depth. Anything not reachable from the top (parent not synced yet,
 * or a cycle from concurrent offline moves) is appended at depth 0 so it is never hidden. */
export function locationTree(all: Location[]): { l: Location; depth: number }[] {
  const kids = new Map<string | null, Location[]>();
  const ids = new Set(all.map((l) => l.id));
  for (const l of all) {
    const p = l.parent_id && ids.has(l.parent_id) ? l.parent_id : null;
    kids.set(p, [...(kids.get(p) ?? []), l]);
  }
  const out: { l: Location; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (p: string | null, depth: number) => {
    for (const l of kids.get(p) ?? []) {
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      out.push({ l, depth });
      walk(l.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const l of all) {
    if (!seen.has(l.id)) {
      seen.add(l.id);
      out.push({ l, depth: 0 });
      walk(l.id, 1);
    }
  }
  return out;
}

/** A place and everything under it, from the flat list. */
export function descendants(all: Location[], id: string): Set<string> {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of all) if (l.parent_id && out.has(l.parent_id) && !out.has(l.id)) (out.add(l.id), (grew = true));
  }
  return out;
}

export const optionLabel = (l: Location, depth: number) =>
  `${'  '.repeat(depth)}${l.name ?? 'Unnamed'}${l.code ? `  (${l.code})` : ''}`;
