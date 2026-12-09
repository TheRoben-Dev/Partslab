<script lang="ts">
  import { db, data } from '../lib/client.svelte';
  import { go } from '../lib/router.svelte';
  import type { Item, Location } from '../worker/queries';

  let { id }: { id: string | null } = $props();

  let all = $state<Location[]>([]);
  let here = $state<{ location?: Location; path: { id: string; name: string | null }[]; children: Location[]; items: Item[] } | null>(null);
  let newName = $state('');
  let newKind = $state('bin');
  let editing = $state(false);
  let edit = $state({ name: '', kind: '', code: '', notes: '' });

  $effect(() => {
    void data.version;
    if (id) db.locationContents(id).then((r) => (here = r));
    else db.listLocations().then((r) => (all = r));
  });

  const tree = $derived.by(() => {
    const kids = new Map<string | null, Location[]>();
    for (const l of all) kids.set(l.parent_id, [...(kids.get(l.parent_id) ?? []), l]);
    const ids = new Set(all.map((l) => l.id));
    const out: { l: Location; depth: number }[] = [];
    const walk = (p: string | null, depth: number) => {
      for (const l of kids.get(p) ?? []) {
        out.push({ l, depth });
        if (depth < 16) walk(l.id, depth + 1);
      }
    };
    walk(null, 0);
    for (const l of all) if (l.parent_id && !ids.has(l.parent_id)) out.push({ l, depth: 0 }); // orphans: parent not synced yet
    return out;
  });

  const kinds = ['site', 'room', 'furniture', 'shelf', 'bin', 'other'];

  async function add(e: SubmitEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    await db.create('location', { name: newName.trim(), kind: newKind, parent_id: id });
    newName = '';
  }

  function startEdit() {
    const l = here?.location;
    if (!l) return;
    edit = { name: l.name ?? '', kind: l.kind ?? 'other', code: l.code ?? '', notes: l.notes ?? '' };
    editing = true;
  }

  async function saveEdit(e: SubmitEvent) {
    e.preventDefault();
    if (!id) return;
    await db.update('location', id, {
      name: edit.name.trim() || null, kind: edit.kind, code: edit.code.trim() || null, notes: edit.notes.trim() || null,
    });
    editing = false;
  }

  async function remove() {
    if (!id || !here) return;
    if (here.children.length || here.items.length) {
      alert('Move or delete what is inside first.');
      return;
    }
    if (confirm('Delete this location?')) {
      await db.remove('location', id);
      go(here.path.length > 1 ? `/loc/${here.path[here.path.length - 2].id}` : '/locations');
    }
  }
</script>

{#if !id}
  <h1>Places</h1>
  {#if tree.length}
    <ul class="list">
      {#each tree as { l, depth } (l.id)}
        <li>
          <a class="item" href="#/loc/{l.id}" style="padding-left: calc(.75rem + {depth * 1.1}rem)">
            <span class="kind">{l.kind ?? ''}</span>
            <span class="grow">{l.name ?? 'Unnamed'}</span>
            {#if l.code}<span class="chip mono">{l.code}</span>{/if}
            <span class="muted count">{l.item_count || ''}</span>
          </a>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">No places yet. Start with a room, then add shelves and bins inside it.</p>
  {/if}
{:else if here?.location}
  <div class="crumbs"><a href="#/locations">Places</a>{#each here.path.slice(0, -1) as p (p.id)}›<a href="#/loc/{p.id}">{p.name}</a>{/each}</div>
  {#if editing}
    <form class="card stack" onsubmit={saveEdit}>
      <div class="grid">
        <div class="field"><label for="ln">Name</label><input id="ln" bind:value={edit.name} /></div>
        <div class="field"><label for="lk">Kind</label><select id="lk" bind:value={edit.kind}>{#each kinds as k (k)}<option>{k}</option>{/each}</select></div>
        <div class="field"><label for="lc">Label code</label><input id="lc" class="mono" bind:value={edit.code} placeholder="B-0042" /></div>
      </div>
      <div class="field"><label for="lno">Notes</label><textarea id="lno" bind:value={edit.notes}></textarea></div>
      <div class="row"><button class="primary">Save</button><button type="button" onclick={() => (editing = false)}>Cancel</button><span class="spacer"></span><button type="button" class="danger" onclick={remove}>Delete</button></div>
    </form>
  {:else}
    <div class="row">
      <h1 class="grow">{here.location.name ?? 'Unnamed'} {#if here.location.code}<span class="chip mono">{here.location.code}</span>{/if}</h1>
      <a class="btn" href="#/labels?loc={id}">Label</a>
      <button onclick={startEdit}>Edit</button>
      <a class="btn primary" href="#/new?loc={id}">Add item here</a>
    </div>
    {#if here.location.notes}<p class="muted">{here.location.notes}</p>{/if}
  {/if}

  {#if here.children.length}
    <h3>Inside</h3>
    <ul class="list">
      {#each here.children as c (c.id)}
        <li><a class="item" href="#/loc/{c.id}"><span class="kind">{c.kind ?? ''}</span><span class="grow">{c.name}</span><span class="muted count">{c.item_count || ''}</span></a></li>
      {/each}
    </ul>
  {/if}

  <h3>Items ({here.items.length})</h3>
  {#if here.items.length}
    <ul class="list">
      {#each here.items as it (it.id)}
        <li><a class="item" href="#/item/{it.id}"><span class="grow">{it.name}</span>{#if it.tracking === 'stock'}<span class="chip">×{it.qty ?? 0}</span>{/if}</a></li>
      {/each}
    </ul>
  {:else}
    <p class="muted">Empty.</p>
  {/if}
{:else if here}
  <p class="empty">This place doesn't exist on this device. <a href="#/locations">Back</a></p>
{/if}

<h3>{id ? 'Add a place inside' : 'Add a place'}</h3>
<form class="row add" onsubmit={add}>
  <select bind:value={newKind} class="kindsel">{#each kinds as k (k)}<option>{k}</option>{/each}</select>
  <input placeholder="Name, e.g. Garage or Bin A3" bind:value={newName} />
  <button class="primary" disabled={!newName.trim()}>Add</button>
</form>

<style>
  .kind { font: 11px var(--mono); color: var(--muted); width: 5.5rem; text-transform: uppercase; }
  .count { font-variant-numeric: tabular-nums; }
  .kindsel { width: 8rem; flex: none; }
  .add input { flex: 1; }
</style>
