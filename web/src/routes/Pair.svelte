<script lang="ts">
  import { db, sync } from '../lib/client.svelte';
  import { route, go } from '../lib/router.svelte';
  import { isDesktop, parsePairLink } from '../lib/platform';

  function guessName() {
    const ua = navigator.userAgent;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
    const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    return `${os} ${br}`;
  }

  let server = $state(sync.status?.serverUrl ?? (isDesktop ? '' : location.origin));
  let code = $state(route.query.get('code') ?? '');
  let name = $state(guessName());
  let busy = $state(false);
  let error = $state('');

  // Pasting the whole pairing link (from partslab-pair or another device) fills both fields.
  function onPaste(e: Event) {
    const t = e.currentTarget as HTMLInputElement;
    const link = parsePairLink(t.value);
    if (link) {
      server = link.server;
      code = link.code;
    }
  }

  async function pair(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = '';
    try {
      await db.pair(server, code, name);
      await navigator.storage?.persist?.();
      go('/');
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<h1>Pair this device</h1>
{#if isDesktop}<p class="muted">Paste the pairing link from <span class="mono">sudo partslab-pair</span> (or from Sync → People &amp; devices on another device) into either field.</p>{/if}
<p class="muted">On the server run <span class="mono">sudo partslab-pair</span> and scan the QR code with this device's camera, or type the code below. Everything you've added on this device so far will sync once paired.</p>

<form class="card stack" onsubmit={pair}>
  <div class="field"><label for="srv">Server</label><input id="srv" class="mono" bind:value={server} oninput={onPaste} inputmode="url" placeholder="https://myserver.tailnet.ts.net" /></div>
  <div class="field"><label for="code">Pairing code</label><input id="code" class="mono code" bind:value={code} oninput={onPaste} placeholder="XXXX-XXXX-XX" autocapitalize="characters" autocomplete="one-time-code" /></div>
  <div class="field"><label for="dn">Device name</label><input id="dn" bind:value={name} /></div>
  {#if error}<p class="err">{error}</p>{/if}
  <div class="row"><button class="primary" disabled={busy || !code.trim() || !server.trim()}>{busy ? 'Pairing…' : 'Pair'}</button></div>
</form>

<style>
  .code { font-size: 1.2rem; letter-spacing: .08em; text-transform: uppercase; }
  .err { color: var(--danger); margin: 0; }
</style>
