// Content-addressed blob store for photos/receipts: OPFS directory `blobs/`, falling back to
// memory. Bytes move to/from partslabd separately from ops (PUT/GET /api/v1/blobs/<sha256>).

import { desktopBase, listBlobFiles, readBlobFile, writeBlobFile } from './desktopStore';

let dir: FileSystemDirectoryHandle | null = null;
const memory = new Map<string, ArrayBuffer>();
const present = new Set<string>();

export async function initBlobs(): Promise<boolean> {
  if (desktopBase) {
    for (const sha of await listBlobFiles()) present.add(sha);
    return true;
  }
  try {
    const root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle('blobs', { create: true });
    for await (const name of dir.keys()) present.add(name);
    return true;
  } catch {
    dir = null;
    return false;
  }
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function hasBlob(sha: string): boolean {
  return present.has(sha) || memory.has(sha);
}

export async function putBlob(sha: string, bytes: ArrayBuffer): Promise<void> {
  if (hasBlob(sha)) return;
  if (desktopBase) {
    await writeBlobFile(sha, bytes);
    present.add(sha);
  } else if (dir) {
    const fh = await dir.getFileHandle(sha, { create: true });
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
    present.add(sha);
  } else memory.set(sha, bytes);
}

export async function getBlob(sha: string): Promise<ArrayBuffer | null> {
  if (memory.has(sha)) return memory.get(sha)!;
  if (desktopBase) return present.has(sha) ? readBlobFile(sha) : null;
  if (!dir || !present.has(sha)) return null;
  const f = await (await dir.getFileHandle(sha)).getFile();
  return f.arrayBuffer();
}
