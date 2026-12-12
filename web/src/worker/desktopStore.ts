// Desktop (Tauri) storage: the database and photo blobs live as ordinary files in the app's
// data folder, served to this worker by the app's `partslab:` protocol. OPFS isn't available
// in every desktop webview (WebKitGTK on Linux/SteamOS has none), and a plain file is easier to
// back up anyway. The worker keeps working in memory and writes the database back after every
// change, before the change is acknowledged to the UI, so nothing confirmed is ever lost.

/** Base URL of the app protocol, or null outside the desktop app. */
export const desktopBase: string | null = (() => {
  const l = (globalThis as { location?: Location }).location;
  if (!l) return null;
  if (l.protocol === 'tauri:') return 'partslab://localhost';
  if (l.hostname === 'tauri.localhost') return `${l.protocol}//partslab.localhost`; // Windows/WebView2
  return null;
})();

export async function loadDbFile(): Promise<Uint8Array | null> {
  const res = await fetch(`${desktopBase}/db`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`could not read the database file (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

export async function saveDbFile(bytes: Uint8Array): Promise<void> {
  const res = await fetch(`${desktopBase}/db`, { method: 'PUT', body: bytes as BlobPart, headers: { 'content-type': 'application/octet-stream' } });
  if (!res.ok) throw new Error(`could not save the database file (${res.status}: ${await res.text()})`);
}

export async function listBlobFiles(): Promise<string[]> {
  const res = await fetch(`${desktopBase}/blobs`);
  return res.ok ? (await res.text()).split('\n').filter(Boolean) : [];
}

export async function readBlobFile(sha: string): Promise<ArrayBuffer | null> {
  const res = await fetch(`${desktopBase}/blob/${sha}`);
  return res.ok ? res.arrayBuffer() : null;
}

export async function writeBlobFile(sha: string, bytes: ArrayBuffer): Promise<void> {
  const res = await fetch(`${desktopBase}/blob/${sha}`, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
  if (!res.ok) throw new Error(`could not save a photo (${res.status})`);
}
