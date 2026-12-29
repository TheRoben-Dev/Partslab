<script lang="ts">
  import { db, readOnly } from '../lib/client.svelte';
  import { go } from '../lib/router.svelte';
  import type { Resolved } from '../engine/codes';

  let video = $state<HTMLVideoElement>();
  let stream: MediaStream | null = null;
  let status = $state('Starting camera…');
  let manual = $state('');
  let result = $state<Extract<Resolved, { type: 'barcode' }> | null>(null);
  let busy = false;
  let engine = $state<'native' | 'zxing'>('zxing');

  type Detector = { detect: (src: CanvasImageSource | Blob) => Promise<string[]> };
  let detector: Detector | null = null;

  async function makeDetector(): Promise<Detector> {
    // Native BarcodeDetector (Chrome on Android/macOS) is fastest; zxing-wasm (self-hosted, no CDN)
    // covers iOS Safari, Firefox and desktop Linux.
    const BD = (globalThis as unknown as { BarcodeDetector?: { new (o: object): { detect: (s: unknown) => Promise<{ rawValue: string }[]> }; getSupportedFormats(): Promise<string[]> } }).BarcodeDetector;
    if (BD) {
      try {
        const formats = await BD.getSupportedFormats();
        if (formats.includes('qr_code')) {
          const d = new BD({ formats: formats.filter((f) => /qr|ean|upc|code_128|code_39|data_matrix/.test(f)) });
          engine = 'native';
          return { detect: async (s) => (await d.detect(s)).map((r) => r.rawValue) };
        }
      } catch { /* fall through */ }
    }
    const { readBarcodes, prepareZXingModule } = await import('zxing-wasm/reader');
    const wasmUrl = (await import('zxing-wasm/reader/zxing_reader.wasm?url')).default;
    prepareZXingModule({ overrides: { locateFile: (p: string, prefix: string) => (p.endsWith('.wasm') ? wasmUrl : prefix + p) } });
    engine = 'zxing';
    return {
      detect: async (s) => {
        let input: Blob | ImageData;
        if (s instanceof Blob) input = s;
        else {
          const v = s as HTMLVideoElement;
          const c = new OffscreenCanvas(v.videoWidth, v.videoHeight);
          const ctx = c.getContext('2d')!;
          ctx.drawImage(v, 0, 0);
          input = ctx.getImageData(0, 0, c.width, c.height);
        }
        const res = await readBarcodes(input, { tryHarder: true, maxNumberOfSymbols: 1, formats: ['QRCode', 'DataMatrix', 'EAN-13', 'EAN-8', 'UPC-A', 'UPC-E', 'Code128', 'Code39'] });
        return res.filter((r) => r.isValid).map((r) => r.text);
      },
    };
  }

  async function handle(text: string) {
    if (!text) return;
    navigator.vibrate?.(30);
    const r = await db.resolveScan(text);
    if (r.type === 'item') go(`/item/${r.id}`);
    else if (r.type === 'location') go(`/loc/${r.id}`);
    else result = r;
  }

  async function loop() {
    while (stream && video && !result) {
      if (!busy && video.readyState >= 2) {
        busy = true;
        try {
          const [hit] = await detector!.detect(video);
          if (hit) await handle(hit);
        } catch { /* keep scanning */ }
        busy = false;
      }
      await new Promise((r) => setTimeout(r, engine === 'native' ? 120 : 250));
    }
  }

  async function start() {
    result = null;
    try {
      detector ??= await makeDetector();
      if (!navigator.mediaDevices?.getUserMedia) throw new Error(isSecureContext ? 'no camera API' : 'Camera needs HTTPS (use tailscale serve).');
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
      video!.srcObject = stream;
      await video!.play();
      status = 'Point at a QR code or barcode';
      void loop();
    } catch (e) {
      status = `Camera unavailable: ${(e as Error).message}. Use a photo or type the code.`;
    }
  }

  function stop() {
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  $effect(() => {
    void start();
    return stop;
  });

  async function fromFile(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    detector ??= await makeDetector();
    status = 'Reading photo…';
    const [hit] = await detector.detect(f).catch(() => []);
    if (hit) await handle(hit);
    else status = 'No code found in that photo.';
  }
</script>

<h1>Scan</h1>
<div class="viewfinder">
  <video bind:this={video} playsinline muted></video>
  <div class="frame"></div>
</div>
<p class="muted status" aria-live="polite">{status} <span class="chip">{engine}</span></p>

{#if result}
  <div class="card stack">
    <div><span class="muted">Scanned</span> <span class="mono">{result.code}</span></div>
    {#if result.items.length}
      <ul class="list">{#each result.items as it (it.id)}<li><a class="item" href="#/item/{it.id}">{it.name}</a></li>{/each}</ul>
    {:else}
      <p class="muted">Not in your inventory yet.</p>
    {/if}
    <div class="row">
      {#if !readOnly()}<a class="btn primary" href="#/new?barcode={encodeURIComponent(result.code)}">New item with this barcode</a>{/if}
      <button onclick={start}>Scan again</button>
    </div>
  </div>
{/if}

<div class="row more">
  <label class="btn">Scan from photo<input type="file" accept="image/*" onchange={(e) => fromFile(e.currentTarget.files)} /></label>
  <form class="row grow" onsubmit={(e) => { e.preventDefault(); void handle(manual.trim()); }}>
    <input class="mono" placeholder="…or type a code, e.g. L-7KQ2MX" bind:value={manual} aria-label="Code" />
    <button disabled={!manual.trim()}>Go</button>
  </form>
</div>

<style>
  .viewfinder { position: relative; border-radius: var(--radius); overflow: hidden; background: #000; aspect-ratio: 4 / 3; max-height: 60vh; margin: 0 auto; }
  video { width: 100%; height: 100%; object-fit: cover; }
  .frame { position: absolute; inset: 18% 22%; border: 3px solid var(--accent); border-radius: 14px; box-shadow: 0 0 0 100vmax #0006; }
  .status { margin: .5rem 0 1rem; }
  .more { margin-top: 1rem; flex-wrap: wrap; }
  .more label.btn { margin: 0; color: var(--text); font-size: .9rem; }
  .more input[type='file'] { display: none; }
</style>
