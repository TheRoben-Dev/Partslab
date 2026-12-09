<script lang="ts">
  import { db, data } from '../lib/client.svelte';
  import { go, route } from '../lib/router.svelte';
  import { shortDevice } from '../lib/format';
  import Attachments from '../lib/Attachments.svelte';
  import ItemRecords from '../lib/ItemRecords.svelte';
  import type { Category, ItemDetail, Location, SpecField } from '../worker/queries';

  let { id }: { id: string | null } = $props();

  type Form = {
    name: string; category_id: string; location_id: string; tracking: string; serial: string; barcode: string;
    manufacturer: string; model: string; condition: string; low_stock_threshold: string; notes: string; qty: string;
  };
  const blank = (): Form => ({
    name: '', category_id: route.query.get('cat') ?? '', location_id: route.query.get('loc') ?? '', tracking: 'unit',
    serial: '', barcode: route.query.get('barcode') ?? '', manufacturer: '', model: '', condition: 'new',
    low_stock_threshold: '', notes: '', qty: '1',
  });

  let detail = $state<ItemDetail | null>(null);
  let form = $state<Form>(blank());
  let specs = $state<Record<string, string>>({});
  let fields = $state<SpecField[]>([]);
  let categories = $state<Category[]>([]);
  let locations = $state<Location[]>([]);
  let dirty = $state(false);
  let notFound = $state(false);
  let newKey = $state('');
  let recount = $state('');
  let saving = $state(false);

  const str = (v: unknown) => (v == null ? '' : String(v));

  async function load() {
    [categories, locations] = await Promise.all([db.listCategories(), db.listLocations()]);
    if (!id) {
      fields = await db.specFieldsFor(form.category_id || null);
      return;
    }
    const d = await db.getItem(id);
    if (!d) { notFound = true; return; }
    detail = d;
    if (dirty) return; // keep unsaved edits; stock qty still refreshes via `detail`
    const i = d.item;
    form = {
      name: str(i.name), category_id: str(i.category_id), location_id: str(i.location_id), tracking: i.tracking ?? 'unit',
      serial: str(i.serial), barcode: str(i.barcode), manufacturer: str(i.manufacturer), model: str(i.model),
      condition: i.condition ?? '', low_stock_threshold: str(i.low_stock_threshold), notes: str(i.notes), qty: str(i.qty),
    };
    specs = Object.fromEntries(Object.entries(d.specs).map(([k, v]) => [k, String(v)]));
    fields = d.fields;
  }

  $effect(() => {
    void data.version;
    void load();
  });

  async function onCategory() {
    dirty = true;
    fields = await db.specFieldsFor(form.category_id || null);
  }

  /** Locations as an indented, path-ordered list for the picker. */
  const locationOptions = $derived.by(() => {
    const kids = new Map<string | null, Location[]>();
    for (const l of locations) kids.set(l.parent_id, [...(kids.get(l.parent_id) ?? []), l]);
    const ids = new Set(locations.map((l) => l.id));
    const out: { id: string; label: string }[] = [];
    const walk = (p: string | null, depth: number) => {
      for (const l of kids.get(p) ?? []) {
        out.push({ id: l.id, label: `${'  '.repeat(depth)}${l.name ?? 'Unnamed'}${l.code ? `  (${l.code})` : ''}` });
        if (depth < 16) walk(l.id, depth + 1);
      }
    };
    walk(null, 0);
    for (const l of locations) if (l.parent_id && !ids.has(l.parent_id) && !out.some((o) => o.id === l.id)) out.push({ id: l.id, label: l.name ?? '' });
    return out;
  });

  const extraKeys = $derived(Object.keys(specs).filter((k) => !fields.some((f) => f.key === k)));

  function typed(f: SpecField | undefined, raw: unknown): unknown {
    const v = String(raw ?? '').trim(); // number inputs bind numbers
    if (v === '') return null;
    if (f?.type === 'number' || (!f && /^-?\d+(\.\d+)?$/.test(v))) return Number(v);
    if (f?.type === 'bool') return v === 'true';
    return v;
  }

  async function save() {
    if (!form.name.trim()) return;
    saving = true;
    const out: Record<string, unknown> = {
      name: form.name.trim(), category_id: nul(form.category_id), location_id: nul(form.location_id),
      tracking: form.tracking, serial: nul(form.serial), barcode: nul(form.barcode), manufacturer: nul(form.manufacturer),
      model: nul(form.model), condition: nul(form.condition), notes: nul(form.notes),
      low_stock_threshold: form.tracking === 'stock' && nul(form.low_stock_threshold) !== null ? Math.trunc(Number(form.low_stock_threshold)) : null,
    };
    for (const [k, raw] of Object.entries(specs)) out[`spec.${k}`] = typed(fields.find((f) => f.key === k), raw);
    if (detail) for (const k of Object.keys(detail.specs)) if (!(k in specs)) out[`spec.${k}`] = null;
    try {
      if (id) {
        await db.update('item', id, out);
        dirty = false;
        await load();
      } else {
        if (form.tracking === 'stock') out.qty = Math.trunc(Number(form.qty) || 0);
        // Only send fields that have a value: an unset field needs no op.
        const newId = await db.create('item', Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null)));
        go(`/item/${newId}`);
      }
    } finally {
      saving = false;
    }
  }

  const nul = (s: unknown) => (String(s ?? '').trim() === '' ? null : String(s).trim());

  async function adjust(n: number) {
    if (id) await db.adjustQty(id, n);
  }
  async function doRecount() {
    if (id && nul(recount) !== null) await db.update('item', id, { qty: Math.trunc(Number(recount)) });
    recount = '';
  }
  async function remove() {
    if (id && confirm('Delete this item? It can be restored from history later.')) {
      await db.remove('item', id);
      history.back();
    }
  }
  function addSpec() {
    const k = newKey.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
    if (k && !(k in specs)) specs[k] = '';
    newKey = '';
    dirty = true;
  }
  function removeSpec(k: string) {
    delete specs[k];
    dirty = true;
  }
  function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    void save();
  }
  function onFormKey(e: KeyboardEvent) {
    if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
  }
</script>

<svelte:window onkeydown={onFormKey} />

{#if notFound}
  <p class="empty">This item doesn't exist on this device (yet). <a href="#/">Back</a></p>
{:else}
  <form class="stack" onsubmit={onSubmit} oninput={() => (dirty = true)}>
    <div class="row head">
      <div class="grow">
        {#if detail?.locationPath.length}
          <div class="crumbs">{#each detail.locationPath as p, i (p.id)}{i ? '›' : ''}<a href="#/loc/{p.id}">{p.name}</a>{/each}</div>
        {/if}
        <h1>{id ? form.name || 'Untitled' : 'New item'}</h1>
      </div>
      {#if detail?.item.deleted}
        <button type="button" onclick={() => id && db.restore('item', id)}>Restore</button>
      {:else if id}
        <a class="btn" href="#/labels?item={id}" title="Print a QR label">Label{detail?.item.label_code ? ` ${detail.item.label_code}` : ''}</a>
      {/if}
      <button class="primary" title="Ctrl/⌘ + S" disabled={saving || !form.name.trim() || (!!id && !dirty)}>{id ? 'Save' : 'Create'}</button>
    </div>
    {#if detail?.item.deleted}<p class="chip warn">This item is deleted.</p>{/if}

    {#if id && form.tracking === 'stock'}
      <div class="card row qtybar">
        <span class="muted">In stock</span>
        <span class="qty mono" class:low={detail?.item.low_stock_threshold != null && (detail?.item.qty ?? 0) <= detail.item.low_stock_threshold}>{detail?.item.qty ?? 0}</span>
        <button type="button" class="icon" onclick={() => adjust(-1)} aria-label="Use one">−1</button>
        <button type="button" class="icon" onclick={() => adjust(1)} aria-label="Add one">+1</button>
        <span class="spacer"></span>
        <input class="recount" type="number" inputmode="numeric" placeholder="Recount" bind:value={recount} oninput={(e) => e.stopPropagation()} />
        <button type="button" onclick={doRecount} disabled={nul(recount) === null}>Set</button>
      </div>
    {/if}

    <div class="grid">
      <div class="field wide"><label for="name">Name</label><input id="name" bind:value={form.name} required placeholder="e.g. Kingston Fury Beast 2x16GB" /></div>
      <div class="field"><label for="cat">Category</label>
        <select id="cat" bind:value={form.category_id} onchange={onCategory}>
          <option value="">—</option>
          {#each categories as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
        </select>
      </div>
      <div class="field"><label for="loc">Location</label>
        <select id="loc" bind:value={form.location_id}>
          <option value="">—</option>
          {#each locationOptions as l (l.id)}<option value={l.id}>{l.label}</option>{/each}
        </select>
      </div>
      <div class="field"><label for="tracking">Tracking</label>
        <select id="tracking" bind:value={form.tracking}>
          <option value="unit">Single unit (serial)</option>
          <option value="stock">Counted stock (qty)</option>
        </select>
      </div>
      {#if form.tracking === 'stock'}
        {#if !id}<div class="field"><label for="qty">Quantity</label><input id="qty" type="number" inputmode="numeric" bind:value={form.qty} /></div>{/if}
        <div class="field"><label for="low">Low-stock alert at</label><input id="low" type="number" inputmode="numeric" bind:value={form.low_stock_threshold} /></div>
      {:else}
        <div class="field"><label for="serial">Serial</label><input id="serial" class="mono" bind:value={form.serial} /></div>
        <div class="field"><label for="cond">Condition</label>
          <select id="cond" bind:value={form.condition}>
            {#each ['new', 'used', 'faulty', 'rma', 'retired'] as c (c)}<option value={c}>{c}</option>{/each}
          </select>
        </div>
      {/if}
      <div class="field"><label for="mfr">Manufacturer</label><input id="mfr" bind:value={form.manufacturer} /></div>
      <div class="field"><label for="model">Model</label><input id="model" class="mono" bind:value={form.model} /></div>
      <div class="field"><label for="barcode">Barcode</label><input id="barcode" class="mono" bind:value={form.barcode} inputmode="numeric" /></div>
    </div>

    <h3>Specs</h3>
    <div class="grid">
      {#each fields as f (f.id)}
        <div class="field">
          <label for="spec-{f.key}">{f.label || f.key}{f.unit ? ` (${f.unit})` : ''}</label>
          {#if f.type === 'enum'}
            <select id="spec-{f.key}" bind:value={specs[f.key]}>
              <option value="">—</option>
              {#each f.options as o (o)}<option value={o}>{o}</option>{/each}
            </select>
          {:else if f.type === 'bool'}
            <select id="spec-{f.key}" bind:value={specs[f.key]}><option value="">—</option><option value="true">Yes</option><option value="false">No</option></select>
          {:else}
            <input id="spec-{f.key}" bind:value={specs[f.key]} type={f.type === 'number' ? 'number' : 'text'} step="any" inputmode={f.type === 'number' ? 'decimal' : 'text'} />
          {/if}
        </div>
      {/each}
      {#each extraKeys as k (k)}
        <div class="field">
          <label for="spec-{k}" class="row">{k}<span class="spacer"></span><button type="button" class="x" onclick={() => removeSpec(k)} aria-label="Remove {k}">×</button></label>
          <input id="spec-{k}" bind:value={specs[k]} />
        </div>
      {/each}
      <div class="field">
        <label for="newspec">Add spec</label>
        <div class="row"><input id="newspec" class="mono" placeholder="capacity_gb" bind:value={newKey} onkeydown={(e) => e.key === 'Enter' && (e.preventDefault(), addSpec())} /><button type="button" onclick={addSpec}>Add</button></div>
      </div>
    </div>

    <div class="field"><label for="notes">Notes</label><textarea id="notes" bind:value={form.notes}></textarea></div>
  </form>

  {#if id}
    <div class="stack after">
      <ItemRecords itemId={id} stock={form.tracking === 'stock'} onHand={detail?.item.qty ?? 0} />

      <h3>Photos &amp; files</h3>
      <Attachments ownerType="item" ownerId={id} />

      <h3>Recent changes</h3>
      <ul class="hist mono muted">
        {#each detail?.history ?? [] as h (h.field)}
          <li>{new Date(Number(h.hlc.slice(0, 13))).toLocaleString()} · {h.field} · {shortDevice(h.device_id)}</li>
        {/each}
      </ul>
      <div class="row"><span class="spacer"></span><button type="button" class="danger" onclick={remove}>Delete item</button></div>
    </div>
  {/if}
{/if}

<style>
  .head { align-items: flex-end; }
  .after { margin-top: 1rem; }
  .wide { grid-column: 1 / -1; }
  .qtybar { gap: .5rem; padding: .6rem .75rem; flex-wrap: wrap; }
  .qty { font-size: 1.6rem; font-weight: 700; min-width: 3ch; }
  .qty.low { color: var(--warn); }
  .recount { width: 7rem; }
  .x { all: unset; cursor: pointer; color: var(--muted); padding: 0 .25rem; }
  .hist { list-style: none; padding: 0; margin: 0; font-size: .75rem; }
  @media (max-width: 720px) { .recount { width: 5.5rem; } .qtybar .spacer { display: none; } }
</style>
