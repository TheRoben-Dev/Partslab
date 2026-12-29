<script lang="ts">
  import { db, data, readOnly } from '../lib/client.svelte';
  import { go } from '../lib/router.svelte';
  import type { Item, Location } from '../worker/queries';
  import { descendants, locationTree, optionLabel } from '../lib/tree';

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
    db.listLocations().then((r) => (all = r));
  });

  const tree = $derived(locationTree(all));
  // Move targets: anything except this place and what's inside it.
  const targets = $derived.by(() => {
    if (!id) return [];
    const inside = descendants(all, id);
    return locationTree(all).filter(({ l }) => !inside.has(l.id));
  });
  let moving = $state<'place' | 'contents' | null>(null);
  let moveTo = $state('');
  let moveMsg = $state('');

  async function doMove(e: SubmitEvent) {
    e.preventDefault();
    if (!id || !moving) return;
    try {
      if (moving === 'place') {
        await db.moveLocation(id, moveTo || null);
        moveMsg = '';
      } else {
        if (!moveTo) return;
        const n = await db.moveContents(id, moveTo);
        moveMsg = `Moved ${n.items} item${n.items === 1 ? '' : 's'} and ${n.places} place${n.places === 1 ? '' : 's'}.`;
      }
      moving = null;
      moveTo = '';
    } catch (err) {
      moveMsg = (err as Error).message;
    }
  }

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
    <div class="row head">
      <h1 class="grow">{here.location.name ?? 'Unnamed'} {#if here.location.code}<span class="chip mono">{here.location.code}</span>{/if}</h1>
      {#if !readOnly() || here.location.code}<a class="btn" href="#/labels?loc={id}">Label</a>{/if}
      {#if !readOnly()}
      <button onclick={() => ((moving = moving === 'place' ? null : 'place'), (moveTo = here?.location?.parent_id ?? ''))}>Move</button>
      <button onclick={startEdit}>Edit</button>
      <a class="btn primary" href="#/new?loc={id}">Add item here</a>
      {/if}
    </div>
    {#if here.location.notes}<p class="muted">{here.location.notes}</p>{/if}
  {/if}

  {#if moving}
    <form class="card row move" onsubmit={doMove}>
      <label for="moveto">{moving === 'place' ? `Move ${here.location.name ?? 'this place'} and everything in it into` : 'Move everything inside into'}</label>
      <select id="moveto" bind:value={moveTo}>
        <option value="">{moving === 'place' ? '(top level)' : '—'}</option>
        {#each targets as { l, depth } (l.id)}<option value={l.id}>{optionLabel(l, depth)}</option>{/each}
      </select>
      <button class="primary" disabled={moving === 'contents' && !moveTo}>Move</button>
      <button type="button" onclick={() => (moving = null)}>Cancel</button>
    </form>
  {/if}
  {#if moveMsg}<p class="muted">{moveMsg}</p>{/if}

  {#if here.children.length}
    <h3>Inside</h3>
    <ul class="list">
      {#each here.children as c (c.id)}
        <li><a class="item" href="#/loc/{c.id}"><span class="kind">{c.kind ?? ''}</span><span class="grow">{c.name}</span><span class="muted count">{c.item_count || ''}</span></a></li>
      {/each}
    </ul>
  {/if}

  <div class="row"><h3 class="grow">Items ({here.items.length})</h3>
    {#if !readOnly() && (here.items.length || here.children.length)}<button class="link" onclick={() => ((moving = 'contents'), (moveTo = ''))}>Empty into…</button>{/if}
  </div>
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

{#if !readOnly()}
<h3>{id ? 'Add a place inside' : 'Add a place'}</h3>
<form class="row add" onsubmit={add}>
  <select bind:value={newKind} class="kindsel">{#each kinds as k (k)}<option>{k}</option>{/each}</select>
  <input placeholder="Name, e.g. Garage or Bin A3" bind:value={newName} />
  <button class="primary" disabled={!newName.trim()}>Add</button>
</form>
{/if}

<style>
  .kind { font: 11px var(--mono); color: var(--muted); width: 5.5rem; text-transform: uppercase; }
  .count { font-variant-numeric: tabular-nums; }
  .kindsel { width: 8rem; flex: none; }
  .add input { flex: 1; min-width: 0; }
  .move { flex-wrap: wrap; gap: .5rem; padding: .6rem .75rem; }
  .move select { flex: 1; min-width: 12rem; }
  @media (max-width: 720px) {
    .head { flex-wrap: wrap; }
    .head h1 { flex: 1 0 100%; }
    .head > :is(button, a) { flex: 1 1 auto; padding: 0 .7rem; }
  }
  button.link { all: unset; cursor: pointer; color: var(--accent); font-size: .85rem; }
</style>
