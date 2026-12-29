<script lang="ts">
  import { db, data, sync, readOnly } from '../lib/client.svelte';
  import { route, go } from '../lib/router.svelte';
  import type { SearchRow } from '../engine/search';
  import { specChips } from '../lib/format';

  let q = $state(route.query.get('q') ?? '');
  let rows = $state<SearchRow[]>([]);
  let ms = $state(0);
  let active = $state(0);
  let input: HTMLInputElement;

  $effect(() => {
    void data.version;
    const query = q;
    const t = performance.now();
    db.search(query).then((r) => {
      if (query !== q) return;
      rows = r;
      ms = performance.now() - t;
      active = Math.min(active, Math.max(0, r.length - 1));
    });
    const url = `#/${query ? `?q=${encodeURIComponent(query)}` : ''}`;
    if (location.hash !== url) history.replaceState(null, '', url);
  });

  $effect(() => {
    if (matchMedia('(min-width: 721px)').matches) input?.focus();
  });

  function onKey(e: KeyboardEvent) {
    if (e.key === 'ArrowDown') { active = Math.min(active + 1, rows.length - 1); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); e.preventDefault(); }
    else if (e.key === 'Enter' && rows[active]) go(`/item/${rows[active].id}`);
    else if (e.key === 'Escape') { q = ''; }
  }

  const examples = ['DDR4 >= 16GB', 'SATA SSD in garage', '>= 3200MHz', 'usb-c cable'];

</script>

<div class="search">
  <input id="search" bind:this={input} bind:value={q} onkeydown={onKey} placeholder="Search parts, specs, places…  e.g. DDR4 >= 16GB in desk"
    autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" />
  <kbd class="hint">/</kbd>
</div>

<div class="meta row muted">
  <span>{rows.length}{rows.length === 200 ? '+' : ''} {q ? (rows.length === 1 ? 'result' : 'results') : 'recent items'}</span>
  <span class="mono">{ms.toFixed(0)} ms</span>
  <span class="spacer"></span>
  {#if !readOnly()}<a href="#/new">New item <kbd>n</kbd></a>{/if}
</div>

{#if rows.length}
  <ul class="list">
    {#each rows as r, i (r.id)}
      <li>
        <a class="item" class:active={i === active} href="#/item/{r.id}" onmouseenter={() => (active = i)}>
          <div class="grow name">
            <div class="title">{r.name || 'Untitled'}</div>
            <div class="sub muted">
              {#if r.category_name}<span>{r.category_name}</span>{/if}
              {#if r.location_name}<span>· {r.location_name}</span>{/if}
            </div>
          </div>
          <div class="chips">
            {#each specChips(r.specs) as c, ci (ci)}<span class="chip">{c}</span>{/each}
          </div>
          {#if r.tracking === 'stock'}
            <span class="chip qty" class:warn={r.low_stock_threshold != null && (r.qty ?? 0) <= r.low_stock_threshold}>×{r.qty ?? 0}</span>
          {/if}
        </a>
      </li>
    {/each}
  </ul>
{:else if q}
  <p class="empty">No matches. Try {#each examples as ex, i (ex)}{i ? ', ' : ''}<button class="link" onclick={() => (q = ex)}>{ex}</button>{/each}.</p>
{:else}
  <div class="empty stack">
    <p>Your inventory is empty on this device.</p>
    <div class="row" style="justify-content:center">
      {#if !readOnly()}<a class="btn primary" href="#/new">Add an item</a>{/if}
      {#if !sync.status?.paired}<a class="btn" href="#/pair">Pair with server</a>{/if}
    </div>
  </div>
{/if}

<style>
  .search { position: relative; }
  .search input { min-height: 46px; font-size: 1rem; padding-right: 2.5rem; }
  .hint { position: absolute; right: .75rem; top: 50%; transform: translateY(-50%); }
  @media (pointer: coarse) { .search input { padding-right: .65rem; } }
  .meta { font-size: .8rem; margin: .5rem .15rem .6rem; }
  .title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { font-size: .78rem; display: flex; gap: .3rem; }
  .name { min-width: 0; }
  .chips { display: flex; gap: .3rem; flex-wrap: wrap; justify-content: flex-end; }
  .qty { min-width: 3rem; text-align: right; color: var(--text); }
  button.link { all: unset; color: var(--accent); cursor: pointer; }
  @media (max-width: 720px) {
    .chips { display: none; }
    .search { position: sticky; top: calc(52px + env(safe-area-inset-top)); z-index: 5; }
  }
</style>
