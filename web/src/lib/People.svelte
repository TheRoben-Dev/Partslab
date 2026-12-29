<script lang="ts">
  // Owner tools: household members, their roles and devices, pairing QR codes and API tokens.
  // These talk to the server directly (they are not synced data), so they need it reachable.
  import QRCode from 'qrcode';
  import { db, sync } from './client.svelte';
  import { timeAgo } from './format';
  import { publicBase } from './platform';

  type User = { id: string; name: string; role: string; disabled: boolean };
  type Device = { id: string; user_id: string; user_name: string; name: string; last_seen_at: number | null; revoked: boolean };

  let users = $state<User[]>([]);
  let devices = $state<Device[]>([]);
  let err = $state('');
  let newName = $state('');
  let newRole = $state('editor');
  let pairing = $state<{ user: string; code: string; link: string; svg: string; expires: number } | null>(null);
  let token = $state<{ name: string; token: string } | null>(null);
  let tokenName = $state('Home Assistant');
  let showRevoked = $state(false);

  async function load() {
    try {
      const [u, d] = await Promise.all([db.serverApi('GET', '/api/v1/users'), db.serverApi('GET', '/api/v1/devices')]);
      users = (u as { data: User[] }).data;
      devices = (d as { data: Device[] }).data;
      err = '';
    } catch (e) {
      err = (e as Error).message;
    }
  }
  $effect(() => void load());

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
      await load();
    } catch (e) {
      err = (e as Error).message;
    }
  }
  const addUser = (e: SubmitEvent) => {
    e.preventDefault();
    if (newName.trim()) void act(async () => (await db.serverApi('POST', '/api/v1/users', { name: newName.trim(), role: newRole }), (newName = '')));
  };
  const setRole = (u: User, role: string) => act(() => db.serverApi('PATCH', `/api/v1/users/${u.id}`, { role }));
  const setDisabled = (u: User, disabled: boolean) => act(() => db.serverApi('PATCH', `/api/v1/users/${u.id}`, { disabled }));
  const revoke = (d: Device) => confirm(`Revoke ${d.name}? It stops syncing immediately.`) && act(() => db.serverApi('POST', `/api/v1/devices/${d.id}/revoke`));

  async function pairFor(u: User) {
    await act(async () => {
      const r = (await db.serverApi('POST', '/api/v1/pairing-codes', { user_id: u.id })) as { code: string; expires_at: number };
      const link = `${publicBase(sync.status?.serverUrl)}/#/pair?code=${r.code}`;
      const svg = await QRCode.toString(link, { type: 'svg', margin: 2, color: { dark: '#000', light: '#fff' } });
      pairing = { user: u.name, code: r.code, link, svg, expires: r.expires_at };
    });
  }
  async function makeToken(e: SubmitEvent) {
    e.preventDefault();
    await act(async () => {
      const r = (await db.serverApi('POST', '/api/v1/tokens', { name: tokenName.trim() || 'API token' })) as { token: string };
      token = { name: tokenName, token: r.token };
    });
  }
  const live = $derived(devices.filter((d) => showRevoked || !d.revoked));
</script>

<h3>People &amp; devices</h3>
<div class="card stack">
  {#if err}<p class="err">{err}</p>{/if}
  <table>
    <thead><tr><th>Person</th><th>Role</th><th>Devices</th><th></th></tr></thead>
    <tbody>
      {#each users as u (u.id)}
        <tr class:off={u.disabled}>
          <td>{u.name}{u.disabled ? ' (disabled)' : ''}</td>
          <td><select aria-label="Role of {u.name}" value={u.role} onchange={(e) => setRole(u, e.currentTarget.value)}>
            <option value="owner">owner</option><option value="editor">editor</option><option value="viewer">viewer</option>
          </select></td>
          <td class="muted">{devices.filter((d) => d.user_id === u.id && !d.revoked).length}</td>
          <td class="acts">
            {#if !u.disabled}<button onclick={() => pairFor(u)}>Pair a device</button>{/if}
            <button class="link" onclick={() => setDisabled(u, !u.disabled)}>{u.disabled ? 'Enable' : 'Disable'}</button>
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
  <form class="row add" onsubmit={addUser}>
    <input placeholder="Name, e.g. Kim" bind:value={newName} aria-label="New person's name" />
    <select bind:value={newRole} aria-label="New person's role"><option value="editor">editor</option><option value="viewer">viewer</option><option value="owner">owner</option></select>
    <button class="primary" disabled={!newName.trim()}>Add person</button>
  </form>
  <p class="muted small">owner: everything, including this panel · editor: add and change things · viewer: look only</p>

  {#if pairing}
    <div class="pairing row">
      <div class="qr" aria-label="Pairing QR code">{@html pairing.svg}</div>
      <div class="stack grow">
        <strong>Pair a device for {pairing.user}</strong>
        <span class="muted small">Scan with the new device's camera, or open the link there. Single use, valid until {new Date(pairing.expires).toLocaleTimeString()}.</span>
        <span class="mono code">{pairing.code}</span>
        <span class="mono small link-text">{pairing.link}</span>
        <div><button onclick={() => (pairing = null)}>Done</button></div>
      </div>
    </div>
  {/if}

  <h4>Devices</h4>
  <ul class="devs">
    {#each live as d (d.id)}
      <li class="row" class:off={d.revoked}>
        <span class="grow">{d.name} <span class="muted">· {d.user_name} · seen {timeAgo(d.last_seen_at)}</span>{#if d.id === sync.status?.deviceId}<span class="chip accent">this device</span>{/if}</span>
        {#if d.revoked}<span class="muted small">revoked</span>{:else if d.id !== sync.status?.deviceId}<button class="link danger" onclick={() => revoke(d)}>Revoke</button>{/if}
      </li>
    {/each}
  </ul>
  {#if devices.some((d) => d.revoked)}<button class="link" onclick={() => (showRevoked = !showRevoked)}>{showRevoked ? 'Hide' : 'Show'} revoked</button>{/if}

  <h4>API tokens</h4>
  <p class="muted small">For scripts and integrations. <a href="/api/docs" target="_blank" rel="noopener">API docs</a>. A token acts as you, and shows up above as a device you can revoke.</p>
  <form class="row add" onsubmit={makeToken}>
    <input bind:value={tokenName} aria-label="Token label" />
    <button>Create token</button>
  </form>
  {#if token}
    <div class="tok"><span class="muted small">Token "{token.name}", shown once. Copy it now:</span><code class="mono">{token.token}</code>
      <button onclick={() => navigator.clipboard?.writeText(token!.token)}>Copy</button> <button class="link" onclick={() => (token = null)}>Hide</button></div>
  {/if}
</div>

<style>
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  th { text-align: left; color: var(--muted); font-weight: 500; font-size: .78rem; padding: .25rem .4rem; }
  td { padding: .3rem .4rem; border-top: 1px solid var(--border); }
  td select { min-height: 32px; padding: .2rem .4rem; width: auto; }
  .acts { text-align: right; white-space: nowrap; }
  .acts button { margin-left: .4rem; }
  .off { opacity: .55; }
  @media (max-width: 720px) {
    .acts { white-space: normal; }
    .add { flex-wrap: wrap; }
    .add input { flex-basis: 100%; }
    .acts button { margin: .15rem 0; }
  }
  .add input { flex: 1; min-width: 0; }
  .add select { width: 7rem; flex: none; }
  .small { font-size: .8rem; }
  .err { color: var(--danger); margin: 0; }
  h4 { margin: .5rem 0 0; font-size: .8rem; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .devs { list-style: none; padding: 0; margin: 0; }
  .devs li { padding: .3rem 0; border-top: 1px solid var(--border); gap: .5rem; }
  .pairing { gap: 1rem; align-items: flex-start; background: var(--surface-2); border-radius: 8px; padding: .75rem; flex-wrap: wrap; }
  .pairing .stack { display: flex; flex-direction: column; gap: .35rem; min-width: 14rem; }
  .pairing .stack > * + * { margin-top: 0; }
  .devs .chip { margin-left: .5rem; }
  .qr { width: 180px; height: 180px; flex: none; background: #fff; border-radius: 6px; }
  .qr :global(svg) { width: 100%; height: 100%; }
  .code { font-size: 1.3rem; letter-spacing: .08em; }
  .link-text { overflow-wrap: anywhere; }
  .tok { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .tok code { overflow-wrap: anywhere; background: var(--surface-2); padding: .3rem .5rem; border-radius: 6px; }
  button.link { all: unset; cursor: pointer; color: var(--accent); font-size: .85rem; }
  button.link.danger { color: var(--danger); }
</style>
