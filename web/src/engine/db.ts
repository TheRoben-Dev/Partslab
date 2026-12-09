// Minimal synchronous SQLite interface the engine needs. Implemented over sqlite-wasm
// (browser worker + Node tests); a Tauri build would use the Rust core instead.

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface Db {
  run(sql: string, params?: unknown[]): number; // returns changes()
  all<T = Row>(sql: string, params?: unknown[]): T[];
  get<T = Row>(sql: string, params?: unknown[]): T | undefined;
  execScript(sql: string): void;
  tx<T>(fn: () => T): T;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Oo1Db = any;

function bindable(params: unknown[] = []): SqlValue[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : (p as SqlValue)));
}

export class WasmDb implements Db {
  private depth = 0;
  constructor(readonly raw: Oo1Db) {}

  run(sql: string, params?: unknown[]): number {
    this.raw.exec({ sql, bind: bindable(params) });
    return this.raw.changes();
  }

  all<T = Row>(sql: string, params?: unknown[]): T[] {
    return this.raw.exec({ sql, bind: bindable(params), rowMode: 'object', returnValue: 'resultRows' }) as T[];
  }

  get<T = Row>(sql: string, params?: unknown[]): T | undefined {
    return this.all<T>(sql, params)[0];
  }

  execScript(sql: string): void {
    this.raw.exec(sql);
  }

  tx<T>(fn: () => T): T {
    const sp = `sp${this.depth++}`;
    this.raw.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      this.raw.exec(`RELEASE ${sp}`);
      return out;
    } catch (e) {
      this.raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    } finally {
      this.depth--;
    }
  }
}
