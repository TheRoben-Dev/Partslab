<script lang="ts">
  // Server version and what its updater last did. Read live from the server, not synced.
  import { db } from './client.svelte';
  import { timeAgo } from './format';

  type Info = {
    version: string;
    update: {
      checked_at: number;
      mode: 'yes' | 'check' | 'no';
      result: 'current' | 'available' | 'updated' | 'rolled_back' | 'error';
      message: string;
      last_update: { from: string; to: string; at: number } | null;
    } | null;
  };
  let info = $state<Info | null>(null);
  // Older servers have no such endpoint: show nothing.
  $effect(() => void db.serverApi('GET', '/api/v1/server').then((r) => (info = r as Info), () => {}));
  const u = $derived(info?.update);
  const bad = $derived(u?.result === 'rolled_back' || u?.result === 'error');
</script>

{#if info}
  <h3>Server</h3>
  <div class="card">
    <dl>
      <dt>Version</dt><dd>{info.version}</dd>
      {#if u}
        <dt>Updates</dt><dd class:bad>{u.message}</dd>
        <dt>Last check</dt><dd>{timeAgo(u.checked_at)}{u.mode === 'yes' ? '' : ' · automatic install is off'}</dd>
        {#if u.last_update}<dt>Last update</dt><dd>{u.last_update.from} to {u.last_update.to}, {timeAgo(u.last_update.at)}</dd>{/if}
      {/if}
    </dl>
  </div>
{/if}

<style>
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .4rem 1rem; margin: 0; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; }
  .bad { color: var(--danger); }
</style>
