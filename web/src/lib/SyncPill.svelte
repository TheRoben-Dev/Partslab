<script lang="ts">
  import { sync, db } from './client.svelte';
  import { timeAgo } from './format';

  let tick = $state(0);
  $effect(() => {
    const t = setInterval(() => tick++, 15_000);
    return () => clearInterval(t);
  });

  const view = $derived.by(() => {
    void tick;
    const s = sync.status;
    if (!s) return { cls: 'idle', text: 'Starting…', title: '' };
    if (!s.paired) return { cls: 'warn', text: 'Not paired', title: 'Pair this device with your server' };
    if (s.syncing) return { cls: 'busy', text: 'Syncing…', title: '' };
    // Before lastError: a sync cut off by losing the connection is not an error to look into.
    if (!s.online) return { cls: 'warn', text: `Offline${s.pending ? ` · ${s.pending} pending` : ''}`, title: 'Changes are saved locally' };
    if (s.lastError) return { cls: 'err', text: 'Sync error', title: s.lastError };
    if (s.pending) return { cls: 'busy', text: `${s.pending} pending`, title: '' };
    return { cls: 'ok', text: 'Synced', title: `Last sync ${timeAgo(s.lastSyncAt)}` };
  });

  function click() {
    if (!sync.status?.paired) location.hash = '/pair';
    else void db.sync();
  }
</script>

<button class="pill {view.cls}" title={view.title} onclick={click} aria-live="polite" data-synced-at={sync.status?.lastSyncAt ?? 0}>
  <span class="dot"></span>{view.text}
</button>

<style>
  .pill { min-height: 30px; padding: 0 .7rem; border-radius: 999px; font-size: .8rem; gap: .45rem; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .ok .dot { background: var(--ok); }
  .warn .dot { background: var(--warn); }
  .err { color: var(--danger); }
  .err .dot { background: var(--danger); }
  .busy .dot { background: var(--accent); animation: pulse 1s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .3; } }
</style>
