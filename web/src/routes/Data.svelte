<script lang="ts">
  // Import items from CSV, export the inventory for insurance (CSV + PDF).
  import { db, data, readOnly } from '../lib/client.svelte';
  import { locationTree, optionLabel } from '../lib/tree';
  import { money } from '../lib/format';
  import { TARGETS, type Target } from '../engine/importer';
  import { totals, type InventoryRow } from '../engine/inventory';
  import type { Location } from '../worker/queries';

  type Preview = Awaited<ReturnType<typeof db.importPreview>>;

  let locations = $state<Location[]>([]);
  $effect(() => {
    void data.version;
    db.listLocations().then((l) => (locations = l));
  });

  // ---- import ----
  const CURRENCY_KEY = 'partslab.currency';
  let fileName = $state('');
  let text = $state('');
  let hasHeader = $state(true);
  let currency = $state(localStorage.getItem(CURRENCY_KEY) ?? 'EUR');
  let mapping = $state<Target[] | null>(null);
  let preview = $state<Preview | null>(null);
  let importErr = $state('');
  let importDone = $state('');
  let importing = $state(false);
  let specCols = $state<Record<number, string>>({});

  const LABELS: Record<string, string> = {
    name: 'Name', category: 'Category', location: 'Place (A / B / C)', qty: 'Quantity (counted stock)', low_stock_threshold: 'Low-stock alert at',
    serial: 'Serial', barcode: 'Barcode', manufacturer: 'Manufacturer', model: 'Model', condition: 'Condition', notes: 'Notes',
    price: 'Price', currency: 'Currency', store: 'Store', order_ref: 'Order number', purchased_on: 'Purchase date', warranty_until: 'Warranty until',
  };

  async function onFile(e: Event) {
    const f = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!f) return;
    fileName = f.name;
    const buf = await f.arrayBuffer();
    // Excel "CSV" on Windows is often Windows-1252, not UTF-8.
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      text = new TextDecoder('windows-1252').decode(buf);
    }
    mapping = null;
    importDone = '';
    await refresh();
  }

  async function refresh() {
    if (!text) return;
    importErr = '';
    try {
      preview = await db.importPreview(text, mapping ? $state.snapshot(mapping) : null, { hasHeader, defaultCurrency: currency.toUpperCase() });
      mapping = preview.mapping;
      specCols = Object.fromEntries(preview.mapping.map((m, i) => [i, m.startsWith('spec.') ? m.slice(5) : '']).filter(([, v]) => v));
    } catch (err) {
      importErr = (err as Error).message;
      preview = null;
    }
  }

  function setMap(i: number, v: string) {
    if (!mapping) return;
    const next = [...mapping];
    next[i] = (v === 'spec' ? `spec.${(preview?.headers[i] ?? `col${i + 1}`).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')}` : v) as Target;
    mapping = next;
    void refresh();
  }

  async function runImport() {
    if (!mapping || !preview) return;
    importing = true;
    localStorage.setItem(CURRENCY_KEY, currency.toUpperCase());
    try {
      const r = await db.importApply(text, $state.snapshot(mapping), { hasHeader, defaultCurrency: currency.toUpperCase() });
      importDone = `Imported: ${r.created} new, ${r.updated} updated.`;
      text = '';
      preview = null;
      mapping = null;
      fileName = '';
    } catch (err) {
      importErr = (err as Error).message;
    } finally {
      importing = false;
    }
  }

  // ---- export ----
  let scope = $state('');
  let withPhotos = $state(true);
  let title = $state('Home inventory');
  let rows = $state<InventoryRow[] | null>(null);
  let pdfUrl = $state<string | null>(null);
  let exporting = $state(false);
  $effect(() => {
    void data.version;
    db.inventory(scope || null).then((r) => (rows = r));
  });
  const tot = $derived(rows ? totals(rows) : null);
  const scopeName = $derived(scope ? (locations.find((l) => l.id === scope)?.name ?? 'Selected place') : 'Everything');
  const stamp = () => new Date().toISOString().slice(0, 10);
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'inventory';

  function download(blob: Blob, name: string) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }
  async function exportCsv() {
    const csv = await db.inventoryCsv(scope || null);
    download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `partslab-${slug(scopeName)}-${stamp()}.csv`);
  }
  async function exportPdf() {
    if (!rows) return;
    exporting = true;
    try {
      const { insurancePdf } = await import('../lib/insurance');
      const bytes = await insurancePdf($state.snapshot(rows) as InventoryRow[], {
        title, scope: scopeName, photos: withPhotos, getPhoto: (sha) => db.readBlob(sha),
      });
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      pdfUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
    } finally {
      exporting = false;
    }
  }
</script>

<h1>Import &amp; export</h1>

{#if !readOnly()}
<section class="card stack">
  <h3>Import items from CSV</h3>
  <p class="muted small">Any spreadsheet saved as CSV (comma, semicolon or tab). Headers like Name, Category, Place, Qty, Serial,
    Price, Warranty are recognised; other columns become specs. Places like <span class="mono">Garage / Shelf 2 / Bin A3</span> are
    created as needed. Rows with a serial already in Partslab update that item instead of adding a copy.</p>
  <div class="row wrap">
    <input type="file" accept=".csv,.tsv,.txt,text/csv" onchange={onFile} aria-label="CSV file" />
    <label class="row"><input type="checkbox" bind:checked={hasHeader} onchange={() => ((mapping = null), refresh())} /> First row is headers</label>
    <label class="row">Default currency <input class="cur mono" maxlength="3" bind:value={currency} onchange={refresh} /></label>
  </div>
  {#if importErr}<p class="err">{importErr}</p>{/if}
  {#if importDone}<p class="ok">{importDone}</p>{/if}

  {#if preview && mapping}
    <div class="scroll">
      <table>
        <thead>
          <tr>{#each preview.headers as h, i (i)}<th>
            <div class="mono small muted">{h}</div>
            <select aria-label="Column {h}" value={mapping[i]?.startsWith('spec.') ? 'spec' : (mapping[i] ?? '')} onchange={(e) => setMap(i, e.currentTarget.value)}>
              <option value="">(ignore)</option>
              {#each TARGETS as t (t)}<option value={t}>{LABELS[t]}</option>{/each}
              <option value="spec">Spec{specCols[i] ? `: ${specCols[i]}` : ''}</option>
            </select>
          </th>{/each}</tr>
        </thead>
        <tbody>
          {#each preview.sample as r, ri (ri)}<tr>{#each preview.headers as _, i (i)}<td>{r[i] ?? ''}</td>{/each}</tr>{/each}
        </tbody>
      </table>
    </div>
    <p class="summary">
      <strong>{preview.counts.create}</strong> new · <strong>{preview.counts.update}</strong> updated · <strong>{preview.counts.skip}</strong> skipped
      {#if preview.newLocations.length} · {preview.newLocations.length} new place{preview.newLocations.length === 1 ? '' : 's'}{/if}
      {#if preview.newCategories.length} · new categories: {preview.newCategories.join(', ')}{/if}
    </p>
    {#if preview.newLocations.length}<p class="muted small">New places: {preview.newLocations.slice(0, 12).join(' · ')}{preview.newLocations.length > 12 ? ' …' : ''}</p>{/if}
    {#if preview.skipped.length}
      <details><summary class="muted small">Skipped rows</summary>
        <ul class="small">{#each preview.skipped as s (s.line)}<li>Line {s.line}: {s.reason}</li>{/each}</ul>
      </details>
    {/if}
    <div class="row"><span class="spacer"></span>
      <button onclick={() => ((preview = null), (text = ''), (fileName = ''))}>Cancel</button>
      <button class="primary" disabled={importing || !mapping.includes('name') || !(preview.counts.create + preview.counts.update)} onclick={runImport}>
        Import {preview.counts.create + preview.counts.update} row{preview.counts.create + preview.counts.update === 1 ? '' : 's'}{fileName ? ` from ${fileName}` : ''}
      </button>
    </div>
    {#if !mapping.includes('name')}<p class="err small">Pick which column is the item name.</p>{/if}
  {/if}
</section>
{/if}

<section class="card stack">
  <h3>Insurance export</h3>
  <p class="muted small">Every item with its place, serial, photo and latest purchase (price, date, store, warranty). Made on this device; nothing leaves it.</p>
  <div class="grid">
    <div class="field"><label for="x-scope">What</label>
      <select id="x-scope" bind:value={scope}>
        <option value="">Everything</option>
        {#each locationTree(locations) as { l, depth } (l.id)}<option value={l.id}>{optionLabel(l, depth)}</option>{/each}
      </select>
    </div>
    <div class="field"><label for="x-title">Report title</label><input id="x-title" bind:value={title} /></div>
    <label class="row"><input type="checkbox" bind:checked={withPhotos} /> Include photos in the PDF</label>
  </div>
  {#if rows && tot}
    <p class="summary">
      <strong>{rows.length}</strong> item{rows.length === 1 ? '' : 's'}
      {#each tot.byCurrency as [cur, cents] (cur)} · <strong>{money(cents, cur)}</strong>{/each}
      {#if tot.unpriced} · <span class="warn">{tot.unpriced} without a price</span>{/if}
    </p>
  {/if}
  <div class="row wrap">
    <button onclick={exportCsv} disabled={!rows?.length}>Download CSV</button>
    <button class="primary" onclick={exportPdf} disabled={!rows?.length || exporting}>{exporting ? 'Building PDF…' : 'Build PDF'}</button>
    {#if pdfUrl}<a class="btn" href={pdfUrl} target="_blank" rel="noopener" download="partslab-{slug(scopeName)}-{stamp()}.pdf">Open PDF</a>{/if}
  </div>
</section>

<style>
  section { margin-bottom: 1rem; }
  section h3 { margin: 0; }
  .wrap { flex-wrap: wrap; gap: .75rem; }
  .small { font-size: .82rem; }
  .cur { width: 4.5rem; text-transform: uppercase; }
  .scroll { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
  table { border-collapse: collapse; font-size: .82rem; min-width: 100%; }
  th, td { padding: .35rem .5rem; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; white-space: nowrap; max-width: 16rem; overflow: hidden; text-overflow: ellipsis; }
  th select { min-width: 9rem; font-size: .8rem; }
  .summary { margin: 0; }
  .err { color: var(--danger); margin: 0; }
  .ok { color: var(--ok); margin: 0; }
  .warn { color: var(--warn); }
</style>
