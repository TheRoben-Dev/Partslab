// Hybrid logical clock, byte-compatible with shared/core/src/hlc.rs:
// `<ms:13>-<counter:06>-<node>`; string order == logical order.

export const MAX_DRIFT_MS = 5 * 60 * 1000;
const MAX_COUNTER = 999_999;

export interface Hlc {
  ms: number;
  counter: number;
  node: string;
}

export function encode(h: Hlc): string {
  return `${String(h.ms).padStart(13, '0')}-${String(h.counter).padStart(6, '0')}-${h.node}`;
}

export function parse(s: string): Hlc {
  const m = /^(\d{13})-(\d{6})-(.{1,64})$/.exec(s);
  if (!m) throw new Error(`invalid hlc: ${s}`);
  return { ms: Number(m[1]), counter: Number(m[2]), node: m[3] };
}

export function nodeFor(deviceId: string): string {
  return deviceId.replaceAll('-', '');
}

export class Clock {
  private lastMs = 0;
  private counter = 0;
  readonly node: string;

  constructor(deviceId: string, last?: string | null) {
    this.node = nodeFor(deviceId);
    if (last) {
      const h = parse(last);
      this.lastMs = h.ms;
      this.counter = h.counter;
    }
  }

  last(): string {
    return encode({ ms: this.lastMs, counter: this.counter, node: this.node });
  }

  tick(wallMs: number): string {
    if (wallMs > this.lastMs) {
      this.lastMs = wallMs;
      this.counter = 0;
    } else {
      this.counter += 1;
    }
    this.normalize();
    return this.last();
  }

  observe(remote: string, wallMs: number): void {
    const r = parse(remote);
    const newMs = Math.max(wallMs, this.lastMs, r.ms);
    if (newMs === this.lastMs && newMs === r.ms) this.counter = Math.max(this.counter, r.counter) + 1;
    else if (newMs === this.lastMs) this.counter += 1;
    else if (newMs === r.ms) this.counter = r.counter + 1;
    else this.counter = 0;
    this.lastMs = newMs;
    this.normalize();
  }

  private normalize() {
    if (this.counter > MAX_COUNTER) {
      this.lastMs += 1;
      this.counter = 0;
    }
  }
}
