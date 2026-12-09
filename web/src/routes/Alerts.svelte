<script lang="ts">
  import { db, data } from '../lib/client.svelte';
  import { notify } from '../lib/notify.svelte';
  import type { Alert } from '../engine/alerts';

  let alerts = $state<Alert[]>([]);
  let loaded = $state(false);
  $effect(() => {
    void data.version;
    db.alerts().then((a) => {
      alerts = a;
      loaded = true;
    });
  });

  const GROUPS: { title: string; kinds: Alert['kind'][]; search?: string }[] = [
    { title: 'Loans', kinds: ['loan_overdue', 'loan_due', 'loan_reminder'], search: 'is:lent' },
    { title: 'Low stock', kinds: ['low_stock'], search: 'is:low' },
    { title: 'Warranty', kinds: ['warranty_expiring', 'warranty_expired'], search: 'is:warranty' },
    { title: 'Open RMAs', kinds: ['rma_open'], search: 'is:rma' },
  ];
</script>

<div class="row head"><h1>Alerts</h1><span class="spacer"></span>
  {#if notify.supported && notify.permission !== 'granted'}
    <button onclick={() => notify.enable()} disabled={notify.permission === 'denied'} title={notify.permission === 'denied' ? 'Blocked in the browser’s site settings' : ''}>Turn on notifications</button>
  {/if}
</div>

{#if loaded && !alerts.length}
  <p class="empty">Nothing needs attention. Overdue loans, reminders, warranties ending within 30 days, low stock and open RMAs show up here.</p>
{/if}

{#each GROUPS as g (g.title)}
  {@const list = alerts.filter((a) => g.kinds.includes(a.kind))}
  {#if list.length}
    <div class="row"><h3>{g.title}</h3><span class="spacer"></span>{#if g.search}<a class="small" href="#/?q={encodeURIComponent(g.search)}">All {g.search}</a>{/if}</div>
    <ul class="list">
      {#each list as a (a.key)}
        <li><a class="card row" href="#/item/{a.item_id}">
          <span class="dot {a.severity}" aria-label="{a.severity} priority"></span>
          <span class="grow"><strong>{a.item_name ?? 'Unnamed item'}</strong><br /><span class="muted">{a.text}</span></span>
          {#if a.date}<span class="mono muted small">{a.date}</span>{/if}
        </a></li>
      {/each}
    </ul>
  {/if}
{/each}

<style>
  .head { align-items: center; }
  .list { list-style: none; padding: 0; margin: 0 0 1rem; display: flex; flex-direction: column; gap: .4rem; }
  .list a { gap: .75rem; padding: .6rem .8rem; color: var(--text); }
  .list a:hover { text-decoration: none; border-color: var(--accent); }
  .dot { width: .6rem; height: .6rem; border-radius: 50%; flex: none; }
  .dot.high { background: var(--danger); }
  .dot.medium { background: var(--warn); }
  .dot.low { background: var(--muted); }
  .small { font-size: .8rem; }
</style>
