<script lang="ts">
  // Purchases (price, store, warranty, receipt), loans and RMA cases of one item.
  import { db, data, readOnly } from './client.svelte';
  import { addYears, money, parseMoney, today } from './format';
  import Attachments from './Attachments.svelte';
  import { daysBetween } from '../engine/alerts';
  import type { ItemRecords, Loan, Purchase, Rma } from '../worker/queries';

  let { itemId, stock, onHand }: { itemId: string; stock: boolean; onHand: number } = $props();

  let rec = $state<ItemRecords>({ purchases: [], loans: [], rmas: [] });
  $effect(() => {
    void data.version;
    db.itemRecords(itemId).then((r) => (rec = r));
  });

  const nul = (s: unknown) => (String(s ?? '').trim() === '' ? null : String(s).trim());
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

  // ---- purchases ----
  const CURRENCY_KEY = 'partslab.currency';
  type PForm = { id: string | null; price: string; currency: string; store: string; order_ref: string; purchased_on: string; warranty_until: string; notes: string };
  let pf = $state<PForm | null>(null);
  let receiptFor = $state<string | null>(null);
  const newPurchase = (): PForm => ({
    id: null, price: '', currency: localStorage.getItem(CURRENCY_KEY) ?? 'EUR', store: '', order_ref: '',
    purchased_on: today(), warranty_until: '', notes: '',
  });
  const editPurchase = (p: Purchase): PForm => ({
    id: p.id, price: p.price_cents == null ? '' : (p.price_cents / 100).toFixed(2), currency: p.currency ?? 'EUR',
    store: p.store ?? '', order_ref: p.order_ref ?? '', purchased_on: p.purchased_on ?? '', warranty_until: p.warranty_until ?? '', notes: p.notes ?? '',
  });
  async function savePurchase(e: SubmitEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (!pf) return;
    const currency = (nul(pf.currency) ?? 'EUR').toUpperCase().slice(0, 3);
    localStorage.setItem(CURRENCY_KEY, currency);
    const fields = {
      price_cents: parseMoney(pf.price), currency, store: nul(pf.store), order_ref: nul(pf.order_ref),
      purchased_on: nul(pf.purchased_on), warranty_until: nul(pf.warranty_until), notes: nul(pf.notes),
    };
    if (pf.id) await db.update('purchase', pf.id, fields);
    else await db.create('purchase', { item_id: itemId, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null)) });
    pf = null;
  }
  function warranty(p: Purchase): { text: string; cls: string } | null {
    if (!p.warranty_until) return null;
    const n = daysBetween(today(), p.warranty_until);
    if (n < 0) return { text: `warranty ended ${p.warranty_until}`, cls: '' };
    if (n <= 30) return { text: `warranty ends in ${plural(n, 'day')}`, cls: 'warn' };
    return { text: `warranty until ${p.warranty_until}`, cls: 'ok' };
  }

  // ---- loans ----
  type LForm = { borrower: string; qty: string; due_on: string; remind_at: string; notes: string };
  let lf = $state<LForm | null>(null);
  const openLoans = $derived(rec.loans.filter((l) => !l.returned_on));
  async function saveLoan(e: SubmitEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (!lf || !nul(lf.borrower)) return;
    await db.lend(itemId, {
      borrower: lf.borrower.trim(), qty: stock ? Number(lf.qty) || 1 : null, due_on: nul(lf.due_on),
      // datetime-local is wall-clock time; store it as an absolute instant.
      remind_at: nul(lf.remind_at) ? new Date(lf.remind_at).toISOString() : null, notes: nul(lf.notes),
    });
    lf = null;
  }
  function loanLine(l: Loan): string {
    const parts = [l.qty ? `${l.qty}×` : '', l.borrower ?? 'someone'];
    if (l.returned_on) parts.push(`· ${l.lent_on ?? '?'} → ${l.returned_on}`);
    else {
      if (l.lent_on) parts.push(`· since ${l.lent_on}`);
      if (l.due_on) parts.push(`· due ${l.due_on}`);
      if (l.remind_at) parts.push(`· reminder ${new Date(l.remind_at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}`);
    }
    return parts.filter(Boolean).join(' ');
  }
  const overdue = (l: Loan) => !l.returned_on && !!l.due_on && l.due_on < today();
  let showReturned = $state(false);

  // ---- RMAs ----
  const RMA_STATUS = ['open', 'shipped', 'received', 'replaced', 'refunded', 'denied', 'closed'];
  const RMA_DONE = ['replaced', 'refunded', 'denied', 'closed'];
  type RForm = { vendor: string; rma_number: string; opened_on: string; notes: string };
  let rf = $state<RForm | null>(null);
  async function saveRma(e: SubmitEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (!rf) return;
    const fields = { status: 'open', vendor: nul(rf.vendor), rma_number: nul(rf.rma_number), opened_on: nul(rf.opened_on), notes: nul(rf.notes) };
    await db.create('rma', { item_id: itemId, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null)) });
    rf = null;
  }
  async function setRmaStatus(r: Rma, status: string) {
    const done = RMA_DONE.includes(status);
    await db.update('rma', r.id, { status, closed_on: done ? (r.closed_on ?? today()) : null });
  }
  async function del(entity: string, id: string, what: string) {
    if (confirm(`Delete this ${what}?`)) await db.remove(entity, id);
  }
  const stop = (e: Event) => e.stopPropagation(); // keep the item form from turning dirty
</script>

<!-- Purchases -->
<section class="sect" oninput={stop}>
  <div class="row"><h3>Purchase &amp; warranty</h3><span class="spacer"></span>
    {#if !pf && !readOnly()}<button type="button" onclick={() => (pf = newPurchase())}>Add purchase</button>{/if}
  </div>
  {#each rec.purchases as p (p.id)}
    {@const w = warranty(p)}
    <div class="card rec">
      <div class="row wrap">
        <strong class="mono">{money(p.price_cents, p.currency) || 'No price'}</strong>
        {#if p.store}<span>{p.store}</span>{/if}
        {#if p.purchased_on}<span class="muted">{p.purchased_on}</span>{/if}
        {#if p.order_ref}<span class="muted mono">#{p.order_ref}</span>{/if}
        {#if w}<span class="chip {w.cls}">{w.text}</span>{/if}
        <span class="spacer"></span>
        <button type="button" class="link" onclick={() => (receiptFor = receiptFor === p.id ? null : p.id)}>Receipt</button>
        {#if !readOnly()}<button type="button" class="link" onclick={() => (pf = editPurchase(p))}>Edit</button>
        <button type="button" class="link danger" onclick={() => del('purchase', p.id, 'purchase')}>Delete</button>{/if}
      </div>
      {#if p.notes}<p class="muted small">{p.notes}</p>{/if}
      {#if receiptFor === p.id}<Attachments ownerType="purchase" ownerId={p.id} />{/if}
    </div>
  {/each}
  {#if pf}
    <form class="card grid" onsubmit={savePurchase}>
      <div class="field"><label for="p-price">Price</label>
        <div class="row"><input id="p-price" class="mono" inputmode="decimal" placeholder="5499,00" bind:value={pf.price} />
          <input class="cur mono" aria-label="Currency" maxlength="3" bind:value={pf.currency} /></div>
      </div>
      <div class="field"><label for="p-store">Store</label><input id="p-store" bind:value={pf.store} /></div>
      <div class="field"><label for="p-ref">Order number</label><input id="p-ref" class="mono" bind:value={pf.order_ref} /></div>
      <div class="field"><label for="p-on">Bought on</label><input id="p-on" type="date" bind:value={pf.purchased_on} /></div>
      <div class="field"><label for="p-w">Warranty until</label>
        <input id="p-w" type="date" bind:value={pf.warranty_until} />
        {#if pf.purchased_on}
          <div class="row quick">{#each [1, 2, 3, 5] as y (y)}<button type="button" class="link" onclick={() => pf && (pf.warranty_until = addYears(pf.purchased_on, y))}>+{y}y</button>{/each}</div>
        {/if}
      </div>
      <div class="field"><label for="p-notes">Notes</label><input id="p-notes" bind:value={pf.notes} /></div>
      <div class="row full"><span class="spacer"></span><button type="button" onclick={() => (pf = null)}>Cancel</button><button class="primary">Save purchase</button></div>
    </form>
  {/if}
</section>

<!-- Loans -->
<section class="sect" oninput={stop}>
  <div class="row"><h3>Loans</h3>
    {#if openLoans.length}<span class="chip">{plural(openLoans.length, 'open loan')}</span>{/if}
    <span class="spacer"></span>
    {#if !lf && !readOnly()}<button type="button" disabled={stock && onHand <= 0} onclick={() => (lf = { borrower: '', qty: '1', due_on: '', remind_at: '', notes: '' })}>Lend</button>{/if}
  </div>
  {#each rec.loans.filter((l) => showReturned || !l.returned_on) as l (l.id)}
    <div class="card rec row wrap" class:returned={l.returned_on}>
      <span>{loanLine(l)}</span>
      {#if overdue(l)}<span class="chip warn">overdue</span>{/if}
      <span class="spacer"></span>
      {#if !readOnly()}{#if !l.returned_on}<button type="button" onclick={() => db.returnLoan(l.id)}>Mark returned</button>{/if}
      <button type="button" class="link danger" onclick={() => del('loan', l.id, 'loan record')}>Delete</button>{/if}
    </div>
  {/each}
  {#if rec.loans.length > openLoans.length}
    <button type="button" class="link" onclick={() => (showReturned = !showReturned)}>{showReturned ? 'Hide' : 'Show'} {plural(rec.loans.length - openLoans.length, 'returned loan')}</button>
  {/if}
  {#if lf}
    <form class="card grid" onsubmit={saveLoan}>
      <div class="field"><label for="l-who">Lent to</label><input id="l-who" required bind:value={lf.borrower} /></div>
      {#if stock}<div class="field"><label for="l-qty">How many (of {onHand})</label><input id="l-qty" type="number" min="1" max={onHand} bind:value={lf.qty} /></div>{/if}
      <div class="field"><label for="l-due">Due back</label><input id="l-due" type="date" bind:value={lf.due_on} /></div>
      <div class="field"><label for="l-rem">Remind me</label><input id="l-rem" type="datetime-local" bind:value={lf.remind_at} /></div>
      <div class="field"><label for="l-notes">Notes</label><input id="l-notes" bind:value={lf.notes} /></div>
      <div class="row full"><span class="spacer"></span><button type="button" onclick={() => (lf = null)}>Cancel</button><button class="primary" disabled={!lf.borrower.trim()}>Lend</button></div>
    </form>
  {/if}
</section>

<!-- RMAs -->
<section class="sect" oninput={stop}>
  <div class="row"><h3>RMA</h3><span class="spacer"></span>
    {#if !rf && !readOnly()}<button type="button" onclick={() => (rf = { vendor: '', rma_number: '', opened_on: today(), notes: '' })}>Open RMA</button>{/if}
  </div>
  {#each rec.rmas as r (r.id)}
    <div class="card rec row wrap">
      <strong>{r.vendor ?? 'Vendor?'}</strong>
      {#if r.rma_number}<span class="mono">{r.rma_number}</span>{/if}
      <span class="muted">{r.opened_on ?? ''}{r.closed_on ? ` → ${r.closed_on}` : ''}</span>
      <span class="spacer"></span>
      <select aria-label="RMA status" class="status" disabled={readOnly()} value={r.status ?? 'open'} onchange={(e) => setRmaStatus(r, e.currentTarget.value)}>
        {#each RMA_STATUS as s (s)}<option value={s}>{s}</option>{/each}
      </select>
      {#if !readOnly()}<button type="button" class="link danger" onclick={() => del('rma', r.id, 'RMA case')}>Delete</button>{/if}
      {#if r.notes}<p class="muted small full">{r.notes}</p>{/if}
    </div>
  {/each}
  {#if rf}
    <form class="card grid" onsubmit={saveRma}>
      <div class="field"><label for="r-v">Vendor</label><input id="r-v" bind:value={rf.vendor} placeholder="e.g. Seasonic" /></div>
      <div class="field"><label for="r-n">RMA number</label><input id="r-n" class="mono" bind:value={rf.rma_number} /></div>
      <div class="field"><label for="r-on">Opened</label><input id="r-on" type="date" bind:value={rf.opened_on} /></div>
      <div class="field"><label for="r-notes">Fault / notes</label><input id="r-notes" bind:value={rf.notes} /></div>
      <div class="row full"><span class="spacer"></span><button type="button" onclick={() => (rf = null)}>Cancel</button><button class="primary">Open RMA</button></div>
    </form>
  {/if}
</section>

<style>
  .sect { display: flex; flex-direction: column; gap: .5rem; }
  .sect h3 { margin: 0; }
  .rec { padding: .55rem .75rem; gap: .6rem; }
  .wrap { flex-wrap: wrap; }
  .returned { opacity: .6; }
  .full { grid-column: 1 / -1; }
  .status { width: auto; }
  .cur { width: 4.5rem; text-transform: uppercase; }
  .quick { gap: .5rem; font-size: .8rem; }
  .small { font-size: .82rem; margin: .25rem 0 0; }
  .chip.ok { color: var(--ok, #6c6); }
  button.link { all: unset; cursor: pointer; color: var(--accent); font-size: .85rem; }
  button.link.danger { color: var(--danger); }
</style>
