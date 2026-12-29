<script lang="ts">
  import { db, sync } from '../lib/client.svelte';
  import { publicBase } from '../lib/platform';
  import { route } from '../lib/router.svelte';
  import { labelsPdf, PRESETS } from '../lib/labels';
  import type { Location } from '../worker/queries';
  import type { SearchRow } from '../engine/search';

  let locations = $state<Location[]>([]);
  let items = $state<SearchRow[]>([]);
  let q = $state('');
  let selLoc = $state<Record<string, boolean>>(Object.fromEntries((route.query.get('loc') ?? '').split(',').filter(Boolean).map((id) => [id, true])));
  let selItem = $state<Record<string, boolean>>(Object.fromEntries((route.query.get('item') ?? '').split(',').filter(Boolean).map((id) => [id, true])));
  let preset = $state(localStorage.getItem('labels.preset') ?? PRESETS[0].id);
  let skip = $state(0);
  let offX = $state(Number(localStorage.getItem('labels.offX') ?? 0));
  let offY = $state(Number(localStorage.getItem('labels.offY') ?? 0));
  let pdfUrl = $state<string | null>(null);
  let busy = $state(false);
  let err = $state('');

  $effect(() => {
    db.listLocations().then((l) => (locations = l));
  });
  $effect(() => {
    const query = q;
    db.search(query).then((r) => query === q && (items = r));
  });

  const filteredLocs = $derived(locations.filter((l) => !q || (l.name ?? '').toLowerCase().includes(q.toLowerCase()) || (l.code ?? '').toLowerCase().includes(q.toLowerCase())));
  const nLoc = $derived(Object.values(selLoc).filter(Boolean).length);
  const nItem = $derived(Object.values(selItem).filter(Boolean).length);
  const p = $derived(PRESETS.find((x) => x.id === preset) ?? PRESETS[0]);

  async function generate() {
    busy = true;
    err = '';
    try {
      localStorage.setItem('labels.preset', preset);
      localStorage.setItem('labels.offX', String(offX));
      localStorage.setItem('labels.offY', String(offY));
      const entries = await db.labelEntries(
        Object.keys(selLoc).filter((k) => selLoc[k]),
        Object.keys(selItem).filter((k) => selItem[k]),
      );
      const bytes = await labelsPdf(
        entries.map((e) => ({ ...e, url: `${publicBase(sync.status?.serverUrl)}/#/l/${encodeURIComponent(e.code)}` })),
        { preset: p, skip, offsetX: offX, offsetY: offY },
      );
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      pdfUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
    } catch (e) {
      err = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<h1>Labels</h1>
<p class="muted">Pick places and items, choose your A4 sticker sheet, and print the PDF at 100 % (actual size). Missing codes are assigned automatically.</p>

<div class="cols">
  <section class="stack">
    <input placeholder="Filter places and items…" bind:value={q} />
    <h3>Places ({nLoc} selected)</h3>
    <ul class="list pick">
      {#each filteredLocs as l (l.id)}
        <li><label class="item"><input type="checkbox" bind:checked={selLoc[l.id]} /> <span class="grow">{l.name}</span>{#if l.code}<span class="chip mono">{l.code}</span>{/if}</label></li>
      {:else}<li class="item muted">No places.</li>{/each}
    </ul>
    <h3>Items ({nItem} selected)</h3>
    <ul class="list pick">
      {#each items as it (it.id)}
        <li><label class="item"><input type="checkbox" bind:checked={selItem[it.id]} /> <span class="grow">{it.name}</span><span class="muted small">{it.location_name ?? ''}</span></label></li>
      {:else}<li class="item muted">No items.</li>{/each}
    </ul>
  </section>

  <section class="card stack">
    <div class="field"><label for="preset">Sheet</label>
      <select id="preset" bind:value={preset}>{#each PRESETS as x (x.id)}<option value={x.id}>{x.name}</option>{/each}</select>
    </div>
    <div class="field"><label for="skip">Skip already-used labels on the first sheet</label><input id="skip" type="number" min="0" max={p.cols * p.rows - 1} bind:value={skip} /></div>
    <div class="row">
      <div class="field grow"><label for="ox">Nudge right (mm)</label><input id="ox" type="number" step="0.5" bind:value={offX} /></div>
      <div class="field grow"><label for="oy">Nudge down (mm)</label><input id="oy" type="number" step="0.5" bind:value={offY} /></div>
    </div>
    <div class="sheet" style="--cols:{p.cols};--rows:{p.rows}" aria-hidden="true">
      {#each Array(p.cols * p.rows) as _, i (i)}<span class:used={i < skip} class:fill={i >= skip && i < skip + nLoc + nItem}></span>{/each}
    </div>
    <button class="primary" disabled={busy || nLoc + nItem === 0} onclick={generate}>{busy ? 'Generating…' : `Generate PDF (${nLoc + nItem})`}</button>
    {#if err}<p class="err">{err}</p>{/if}
    {#if pdfUrl}
      <div class="row"><a class="btn" href={pdfUrl} target="_blank" rel="noopener">Open PDF</a><a class="btn" href={pdfUrl} download="partslab-labels.pdf">Download</a></div>
      <p class="muted small">Tip: test-print on plain paper and hold it against a sheet; use the nudge fields if it's off.</p>
    {/if}
  </section>
</div>

<style>
  .cols { display: grid; gap: 1.25rem; grid-template-columns: 1.3fr 1fr; align-items: start; }
  @media (max-width: 900px) { .cols { grid-template-columns: 1fr; } }
  .pick { max-height: 40vh; overflow: auto; }
  .pick label.item { margin: 0; font-size: .9rem; color: var(--text); cursor: pointer; }
  .pick input { width: auto; min-height: 0; }
  .err { color: var(--danger); }
  .small { font-size: .78rem; }
  .sheet { display: grid; grid-template-columns: repeat(var(--cols), 1fr); gap: 2px; aspect-ratio: 210 / 297; max-height: 240px; padding: 6px; background: color-mix(in srgb, var(--muted) 20%, transparent); border-radius: 4px; }
  .sheet span { background: var(--surface-2); border-radius: 2px; }
  .sheet .used { background: repeating-linear-gradient(45deg, var(--border) 0 3px, transparent 3px 6px); }
  .sheet .fill { background: var(--accent); }
</style>
