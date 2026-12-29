<script lang="ts">
  // Phone only: everything the desktop sidebar shows that doesn't fit in the bottom bar.
  import { sync } from '../lib/client.svelte';

  const links = $derived([
    { href: '#/alerts', icon: '!', label: 'Alerts', about: 'Overdue loans, low stock, warranties and RMAs', count: sync.status?.alerts ?? 0 },
    { href: '#/labels', icon: '▤', label: 'Labels', about: 'Print QR stickers for places and items', count: 0 },
    { href: '#/data', icon: '⇄', label: 'Import/Export', about: 'CSV import and the insurance report', count: 0 },
    { href: '#/categories', icon: '◈', label: 'Types', about: 'Categories and their spec fields', count: 0 },
    { href: '#/settings', icon: '⇅', label: 'Sync & settings', about: 'Sync, people, devices, theme, notifications', count: sync.status?.conflicts ?? 0 },
  ]);
</script>

<h1>More</h1>
<ul class="list">
  {#each links as l (l.href)}
    <li><a class="item" href={l.href}>
      <span class="ico" aria-hidden="true">{l.icon}</span>
      <span class="grow"><span>{l.label}</span><br /><span class="muted about">{l.about}</span></span>
      {#if l.count}<span class="chip warn">{l.count}</span>{/if}
    </a></li>
  {/each}
</ul>

<style>
  .item { min-height: 56px; }
  .ico { width: 1.5rem; text-align: center; font-size: 1.15rem; color: var(--accent); }
  .about { font-size: .8rem; }
</style>
