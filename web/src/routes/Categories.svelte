<script lang="ts">
  import { db, data, readOnly } from '../lib/client.svelte';
  import type { Category, SpecField } from '../worker/queries';

  let { id }: { id: string | null } = $props();

  let categories = $state<Category[]>([]);
  let fields = $state<SpecField[]>([]);
  let name = $state('');
  let parent = $state('');
  let nf = $state({ label: '', type: 'number', unit: '', options: '' });

  const current = $derived(categories.find((c) => c.id === id) ?? null);
  const own = $derived(fields.filter((f) => f.category_id === id));
  const inherited = $derived(fields.filter((f) => f.category_id !== id));

  $effect(() => {
    void data.version;
    db.listCategories().then((c) => (categories = c));
    if (id) db.specFieldsFor(id).then((f) => (fields = f));
  });

  async function addCategory(e: SubmitEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    const newId = await db.create('category', { name: name.trim(), parent_id: parent || null });
    name = '';
    location.hash = `/categories/${newId}`;
  }

  async function addField(e: SubmitEvent) {
    e.preventDefault();
    if (!id || !nf.label.trim()) return;
    let key = nf.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 34);
    if (nf.type === 'number' && nf.unit.trim()) key = `${key}_${nf.unit.trim().toLowerCase().replace(/[^a-z0-9]/g, '')}`.slice(0, 40);
    await db.create('spec_field', {
      category_id: id, key, label: nf.label.trim(), type: nf.type, unit: nf.unit.trim() || null,
      options: nf.type === 'enum' ? nf.options.split(',').map((s) => s.trim()).filter(Boolean) : null,
    });
    nf = { label: '', type: nf.type, unit: '', options: '' };
  }

  const presets: Record<string, { label: string; type: string; unit?: string; options?: string[] }[]> = {
    Memory: [
      { label: 'Type', type: 'enum', options: ['DDR3', 'DDR4', 'DDR5', 'LPDDR5'] },
      { label: 'Capacity', type: 'number', unit: 'GB' },
      { label: 'Speed', type: 'number', unit: 'MHz' },
      { label: 'Form factor', type: 'enum', options: ['DIMM', 'SO-DIMM'] },
    ],
    Storage: [
      { label: 'Drive type', type: 'enum', options: ['SSD', 'HDD'] },
      { label: 'Interface', type: 'enum', options: ['SATA', 'NVMe', 'USB', 'SAS'] },
      { label: 'Capacity', type: 'number', unit: 'GB' },
      { label: 'Form factor', type: 'enum', options: ['2.5"', '3.5"', 'M.2 2280', 'M.2 2242'] },
    ],
    PSU: [{ label: 'Wattage', type: 'number', unit: 'W' }, { label: 'Rating', type: 'enum', options: ['Bronze', 'Gold', 'Platinum', 'Titanium'] }],
  };

  const unused = $derived(Object.keys(presets).filter((p) => !categories.some((c) => c.name?.toLowerCase() === p.toLowerCase())));

  async function applyPreset(p: string) {
    const catId = await db.create('category', { name: p });
    for (const f of presets[p]) {
      const key = f.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + (f.unit ? `_${f.unit.toLowerCase()}` : '');
      await db.create('spec_field', { category_id: catId, key, label: f.label, type: f.type, unit: f.unit ?? null, options: f.options ?? null });
    }
    location.hash = `/categories/${catId}`;
  }
</script>

<div class="cols">
  <section>
    <h1>Types</h1>
    <ul class="list">
      {#each categories as c (c.id)}
        <li><a class="item" class:active={c.id === id} href="#/categories/{c.id}">
          <span class="grow">{#if c.parent_id}<span class="muted">{categories.find((p) => p.id === c.parent_id)?.name} › </span>{/if}{c.name}</span>
        </a></li>
      {:else}
        <li class="item muted">No categories yet.</li>
      {/each}
    </ul>
    {#if !readOnly()}
    <form class="stack addcat" onsubmit={addCategory}>
      <div class="row">
        <input placeholder="New category, e.g. Cables" bind:value={name} />
        <select bind:value={parent} style="width:10rem"><option value="">top level</option>{#each categories as c (c.id)}<option value={c.id}>in {c.name}</option>{/each}</select>
        <button class="primary" disabled={!name.trim()}>Add</button>
      </div>
    </form>
    {#if unused.length}
      <p class="muted">Or start from a preset: {#each unused as p, i (p)}{i ? ' · ' : ''}<button class="link" onclick={() => applyPreset(p)}>{p}</button>{/each}</p>
    {/if}
    {/if}
  </section>

  {#if current}
    <section>
      <h2>{current.name} spec fields</h2>
      <p class="muted small">Items in this category get these fields. Numbers with a unit become searchable, e.g. <span class="mono">&gt;= 16GB</span>.</p>
      <ul class="list">
        {#each inherited as f (f.id)}
          <li class="item muted"><span class="grow">{f.label} <span class="mono small">({f.key})</span></span><span class="chip">{f.type}{f.unit ? ` · ${f.unit}` : ''}</span><span class="small">inherited</span></li>
        {/each}
        {#each own as f (f.id)}
          <li class="item">
            <span class="grow">{f.label} <span class="mono muted small">({f.key})</span></span>
            {#if f.options.length}<span class="muted small">{f.options.join(', ')}</span>{/if}
            <span class="chip accent">{f.type}{f.unit ? ` · ${f.unit}` : ''}</span>
            {#if !readOnly()}<button class="icon" aria-label="Remove field" onclick={() => db.remove('spec_field', f.id)}>×</button>{/if}
          </li>
        {:else}
          <li class="item muted">No fields yet.</li>
        {/each}
      </ul>
      {#if !readOnly()}<form class="grid addfield" onsubmit={addField}>
        <div class="field"><label for="fl">Label</label><input id="fl" bind:value={nf.label} placeholder="Capacity" /></div>
        <div class="field"><label for="ft">Type</label><select id="ft" bind:value={nf.type}><option value="number">number</option><option value="enum">choice</option><option value="text">text</option><option value="bool">yes/no</option></select></div>
        {#if nf.type === 'number'}<div class="field"><label for="fu">Unit</label><input id="fu" bind:value={nf.unit} placeholder="GB" /></div>{/if}
        {#if nf.type === 'enum'}<div class="field"><label for="fo">Choices (comma separated)</label><input id="fo" bind:value={nf.options} placeholder="DDR4, DDR5" /></div>{/if}
        <div class="field" style="align-self:end"><button class="primary" disabled={!nf.label.trim()}>Add field</button></div>
      </form>{/if}
    </section>
  {/if}
</div>

<style>
  .cols { display: grid; gap: 1.5rem; grid-template-columns: minmax(240px, 1fr) 2fr; }
  @media (max-width: 900px) { .cols { grid-template-columns: 1fr; } }
  .addcat, .addfield { margin-top: .75rem; }
  .small { font-size: .78rem; }
  button.link { all: unset; color: var(--accent); cursor: pointer; }
</style>
