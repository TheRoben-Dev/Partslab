// The same UI runs as the PWA (served by partslabd, same origin as the API) and inside the
// Tauri desktop app (its own origin; talks to the server cross-origin, CORS allowed).
export const isDesktop = typeof globalThis !== 'undefined' && '__TAURI_INTERNALS__' in globalThis;

/** Base URL for links other devices open (label QR codes, pairing links): always the server. */
export function publicBase(serverUrl: string | null | undefined): string {
  return (serverUrl ?? (isDesktop ? '' : location.origin)).replace(/\/$/, '');
}

/** Accepts a pairing link (https://host/#/pair?code=XXXX) pasted anywhere and splits it. */
export function parsePairLink(text: string): { server: string; code: string } | null {
  try {
    const u = new URL(text.trim());
    const code = new URLSearchParams(u.hash.split('?')[1] ?? '').get('code');
    return code ? { server: u.origin, code } : null;
  } catch {
    return null;
  }
}
