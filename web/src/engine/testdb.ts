// sqlite-wasm in-memory DB for Node tests (same SQLite build the browser uses).
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { WasmDb } from './db';

let sqlite3: Awaited<ReturnType<typeof sqlite3InitModule>> | undefined;

export async function memoryDb(): Promise<WasmDb> {
  sqlite3 ??= await sqlite3InitModule();
  return new WasmDb(new sqlite3.oo1.DB(':memory:'));
}
