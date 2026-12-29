<script lang="ts">
  import { db, sync } from '../lib/client.svelte';
  import { timeAgo } from '../lib/format';
  import { notify } from '../lib/notify.svelte';
  import { setTheme, theme, type Theme } from '../lib/theme.svelte';
  import People from '../lib/People.svelte';
  import ServerInfo from '../lib/ServerInfo.svelte';

  const s = $derived(sync.status);
  let persisted = $state<boolean | null>(null);
  $effect(() => {
    navigator.storage?.persisted?.().then((p) => (persisted = p));
  });
</script>

<h1>Sync</h1>
{#if s}
  <div class="card">
    <dl>
      <dt>Status</dt><dd>{!s.paired ? 'Not paired' : s.syncing ? 'Syncing…' : s.lastError ? 'Error' : s.online ? 'Online' : 'Offline'}</dd>
      {#if s.userName}<dt>Account</dt><dd>{s.userName} · {s.role}{s.role === 'viewer' ? ' (read only)' : ''}</dd>{/if}
      <dt>Server</dt><dd class="mono">{s.serverUrl ?? '—'}</dd>
      <dt>Last sync</dt><dd>{timeAgo(s.lastSyncAt)}</dd>
      <dt>Pending changes</dt><dd>{s.pending}</dd>
      <dt>Open conflicts</dt><dd>{#if s.conflicts}<a href="#/conflicts">{s.conflicts} to review</a>{:else}0{/if}</dd>
      <dt>Device id</dt><dd class="mono small">{s.deviceId}</dd>
      <dt>Local storage</dt><dd>{s.storage}{persisted === false ? ' · browser may evict it under pressure' : ''}</dd>
    </dl>
    {#if s.lastError}<p class="err">{s.lastError}</p>{/if}
    <div class="row wrap">
      <button class="primary" disabled={!s.paired || s.syncing} onclick={() => db.sync()}>Sync now</button>
      <a class="btn" href="#/pair">{s.paired ? 'Re-pair' : 'Pair with server'}</a>
      {#if persisted === false}<button onclick={async () => (persisted = (await navigator.storage.persist()) ?? false)}>Keep data permanently</button>{/if}
    </div>
  </div>
{/if}

{#if s?.role === 'owner' && s.online}<People /><ServerInfo />{/if}

<h3>Data</h3>
<p><a href="#/data">Import from CSV, export for insurance (CSV + PDF)</a></p>

<h3>Appearance</h3>
<div class="card row">
  <label for="theme" class="grow">Theme on this device</label>
  <select id="theme" value={theme.choice} onchange={(e) => setTheme(e.currentTarget.value as Theme)}>
    <option value="dark">Dark</option><option value="light">Light</option><option value="system">Follow the system</option>
  </select>
</div>

<h3>Notifications</h3>
<div class="card">
  {#if !notify.supported}
    <p class="muted">This browser has no notification support.</p>
  {:else}
    <label class="row"><input type="checkbox" checked={notify.enabled} disabled={notify.permission === 'denied'}
      onchange={(e) => (e.currentTarget.checked ? notify.enable() : notify.disable())} />
      Notify me about overdue loans, reminders, warranties ending and low stock</label>
    <p class="muted small">Computed on this device, no push service involved. Notifications fire while Partslab is open (a tab or the installed app).
      {#if notify.permission === 'denied'}Blocked in this browser's site settings.{/if}</p>
  {/if}
</div>

<h3 class="keys">Keyboard</h3>
<p class="muted keys"><kbd>/</kbd> or <kbd>Ctrl K</kbd> search · <kbd>↑</kbd><kbd>↓</kbd> <kbd>Enter</kbd> open result · <kbd>n</kbd> new item · <kbd>Ctrl S</kbd> save · <kbd>Esc</kbd> back</p>

<style>
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .4rem 1rem; margin: 0 0 1rem; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; }
  .wrap { flex-wrap: wrap; }
  #theme { width: auto; }
  .small { font-size: .78rem; }
  .err { color: var(--danger); }
</style>
