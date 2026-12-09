<script lang="ts">
  import { db, data } from '../lib/client.svelte';
  import { jsonText, shortDevice } from '../lib/format';
  import type { Conflict } from '../worker/queries';

  let rows = $state<Conflict[]>([]);
  $effect(() => {
    void data.version;
    db.listConflicts().then((r) => (rows = r));
  });

  const link = (c: Conflict) => (c.entity === 'item' ? `#/item/${c.entity_id}` : c.entity === 'location' ? `#/loc/${c.entity_id}` : null);
</script>

<h1>Conflicts</h1>
<p class="muted">The same field was changed on two devices while they couldn't see each other. The newest edit is already applied everywhere. Keep it, or switch to the other value.</p>

{#each rows as c (c.id)}
  <div class="card conflict">
    <div class="row">
      <div class="grow">
        {#if link(c)}<a href={link(c)}>{c.subject ?? c.entity}</a>{:else}{c.subject ?? c.entity}{/if}
        <span class="chip mono">{c.field}</span>
      </div>
    </div>
    <div class="vals">
      <div><span class="lbl">Current (device {shortDevice(c.winner_device)})</span><div class="val mono">{jsonText(c.winner_value)}</div></div>
      <div><span class="lbl">Other (device {shortDevice(c.loser_device)})</span><div class="val mono">{jsonText(c.loser_value)}</div></div>
    </div>
    <div class="row"><button class="primary" onclick={() => db.resolveConflict(c.id, false)}>Keep current</button><button onclick={() => db.resolveConflict(c.id, true)}>Use other</button></div>
  </div>
{:else}
  <p class="empty">No conflicts. ✓</p>
{/each}

<style>
  .conflict { margin-bottom: .75rem; display: grid; gap: .75rem; }
  .vals { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; }
  .lbl { display: block; font-size: .78rem; color: var(--muted); margin-bottom: .2rem; }
  .val { background: var(--surface-2); border-radius: 6px; padding: .4rem .6rem; overflow-wrap: anywhere; }
  @media (max-width: 600px) { .vals { grid-template-columns: 1fr; } }
</style>
