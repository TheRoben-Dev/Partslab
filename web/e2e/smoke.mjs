// End-to-end smoke test: real partslabd + built PWA + two headless Chrome profiles.
// Usage: node e2e/smoke.mjs <path-to-partslabd> [--screens <dir>]
// Covers: pairing, OPFS persistence, category presets, item create with specs, spec search,
// two-device sync, offline edits with concurrent qty deltas, reconnect, purchases/warranty,
// stock loans and returns, alerts, is: search filters, moving a place, CSV import, insurance export,
// users/roles (viewer → editor), REST API + OpenAPI.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import QRCode from 'qrcode';

const bin = resolve(process.argv[2] ?? '../target/debug/partslabd');
const screens = process.argv.includes('--screens') ? process.argv[process.argv.indexOf('--screens') + 1] : null;
const chrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const data = mkdtempSync(join(tmpdir(), 'partslab-e2e-'));
const webDir = resolve(import.meta.dirname, '../dist');

const server = spawn(bin, ['--data-dir', data, 'serve', '--listen', `127.0.0.1:${port}`, '--web-dir', webDir], {
  stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, RUST_LOG: 'warn' },
});
const pairCode = () => {
  const out = execFileSync(bin, ['--data-dir', data, 'pair', '--url', base], { env: { ...process.env, RUST_LOG: 'warn' } }).toString();
  return /Code: (\S+)/.exec(out)[1];
};

const errors = [];
const step = (msg) => console.log(`• ${msg}`);
let browser;

try {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch({
    executablePath: chrome,
    args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const external = [];

  async function device(name, viewport, code = pairCode(), hasTouch = false) {
    const ctx = await browser.newContext({ viewport, hasTouch, colorScheme: 'dark' });
    const page = await ctx.newPage();
    page.on('console', (m) => m.type() === 'error' && errors.push(`[${name}] ${m.text()}`));
    page.on('pageerror', (e) => errors.push(`[${name}] ${e.message}`));
    // Self-hosted means self-hosted: no request may leave the server's origin (no CDNs).
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['blob:', 'data:'].includes(u.protocol) && u.origin !== base) external.push(`[${name}] ${r.url()}`);
    });
    await page.goto(`${base}/#/pair?code=${code}`);
    await page.getByRole('button', { name: 'Pair' }).click();
    await page.waitForFunction(() => location.hash === '#/' || location.hash.startsWith('#/?'));
    await page.locator('.pill.ok').waitFor({ timeout: 15_000 });
    return { ctx, page };
  }
  // A full round trip that *started* after this call: wait for a newer last-sync stamp, not just a green pill.
  const synced = async (page) => {
    const before = Number(await page.locator('.pill').getAttribute('data-synced-at'));
    await page.locator('.pill').click();
    await page.waitForFunction((b) => {
      const p = document.querySelector('.pill');
      return p?.classList.contains('ok') && Number(p.getAttribute('data-synced-at')) > b;
    }, before, { timeout: 15_000 });
  };
  const shot = async (page, name) => screens && (mkdirSync(screens, { recursive: true }), await page.screenshot({ path: join(screens, `${name}.png`), fullPage: true }));

  // Nothing may be wider than the screen: that shifts the bottom bar and cuts buttons off.
  const fits = async (page, hash) => {
    await page.goto(`${base}/#${hash}`);
    await page.waitForTimeout(300);
    const [need, have, who] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth,
      [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > innerWidth).map((e) => `${e.tagName}.${e.className}`).slice(0, 4).join(' > ')]);
    if (need > have) throw new Error(`#${hash} is ${need}px wide on a ${have}px screen: ${who}`);
    // iOS zooms in on focus when a field's text is under 16px.
    const [touch, small] = await page.evaluate(() => [matchMedia('(pointer: coarse)').matches,
      [...document.querySelectorAll('input:not([type=checkbox], [type=radio], [type=file]), select, textarea')]
        .filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => e.id || e.placeholder || e.ariaLabel || e.tagName)]);
    if (!touch) throw new Error('the phone profile is not emulating a touch screen');
    if (small.length) throw new Error(`#${hash} has fields iOS would zoom in on: ${small.join(', ')}`);
    if (await page.locator('kbd:visible, .keys:visible').count()) throw new Error(`#${hash} shows keyboard shortcuts on a touch screen`);
  };

  step('pair device A (desktop)');
  const A = await device('A', { width: 1280, height: 800 });

  step('A: Memory preset, a place, two items');
  await A.page.goto(`${base}/#/categories`);
  await A.page.getByRole('button', { name: 'Memory' }).click();
  await A.page.getByText('Memory spec fields').waitFor();
  await shot(A.page, 'categories');
  await A.page.goto(`${base}/#/locations`);
  await A.page.getByPlaceholder('Name, e.g.').fill('Desk');
  await A.page.getByRole('button', { name: 'Add', exact: true }).click();
  await A.page.locator('.list a', { hasText: 'Desk' }).click();
  await A.page.waitForFunction(() => location.hash.startsWith('#/loc/'));
  const deskId = new URL(A.page.url()).hash.split('/')[2];

  await A.page.goto(`${base}/#/new`);
  await A.page.locator('#name').fill('Corsair Vengeance 2x16GB');
  await A.page.locator('#cat').selectOption({ label: 'Memory' });
  await A.page.locator('#spec-type').waitFor();
  await A.page.locator('#loc').selectOption({ label: 'Desk' });
  await A.page.locator('#spec-type').selectOption('DDR4');
  await A.page.locator('#spec-capacity_gb').fill('32');
  await A.page.locator('#spec-speed_mhz').fill('3600');
  await A.page.getByRole('button', { name: /Create/ }).click();
  await A.page.waitForFunction(() => location.hash.startsWith('#/item/'));
  const ramUrl = A.page.url();

  step('A: attach a photo to the RAM');
  await A.page.locator('input[type=file][multiple]').setInputFiles(resolve(import.meta.dirname, '../public/icon-512.png'));
  await A.page.locator('figure img').waitFor({ timeout: 10_000 });

  await A.page.goto(`${base}/#/new`);
  await A.page.locator('#name').fill('M.2 standoff screws');
  await A.page.locator('#tracking').selectOption('stock');
  await A.page.locator('#qty').fill('20');
  await A.page.getByRole('button', { name: /Create/ }).click();
  await A.page.waitForFunction(() => location.hash.startsWith('#/item/'));
  const screwsUrl = A.page.url();
  await shot(A.page, 'item-stock');

  step('A: spec search "DDR4 >= 16GB"');
  await A.page.goto(`${base}/#/`);
  await A.page.locator('#search').fill('DDR4 >= 16GB');
  await A.page.locator('.meta', { hasText: '1 result' }).waitFor({ timeout: 5000 });
  await A.page.locator('.list .title', { hasText: 'Corsair Vengeance' }).waitFor();
  await shot(A.page, 'search');

  step('A: label PDF for the Desk (assigns a short code)');
  await A.page.goto(`${base}/#/labels?loc=${deskId}`);
  await A.page.getByRole('button', { name: /Generate PDF \(1\)/ }).click();
  const pdfHref = await A.page.getByRole('link', { name: 'Open PDF' }).getAttribute('href');
  const head = await A.page.evaluate(async (u) => new TextDecoder().decode((await (await fetch(u)).arrayBuffer()).slice(0, 5)), pdfHref);
  if (head !== '%PDF-') throw new Error(`label PDF starts with ${head}`);
  await shot(A.page, 'labels');
  await A.page.goto(`${base}/#/loc/${deskId}`);
  const deskCode = (await A.page.locator('h1 .chip').textContent()).trim();
  if (!/^L-[0-9A-Z]{6}$/.test(deskCode)) throw new Error(`unexpected desk code ${deskCode}`);
  await synced(A.page);

  step('pair device B (phone) and receive everything');
  const B = await device('B', { width: 390, height: 844 }, undefined, true);
  // Wait for the search for *this* query (not the stale recent-items list).
  const searchFor = async (page, q, n) => {
    await page.locator('#search').fill(q);
    await page.locator('.meta', { hasText: `${n} result` }).waitFor({ timeout: 15_000 })
      .catch(async () => { throw new Error(`"${q}": ${await page.locator('.meta').textContent()}`); });
  };
  await searchFor(B.page, 'ddr4 in desk', 1);
  await B.page.locator('.list .title', { hasText: 'Corsair Vengeance' }).waitFor();
  await shot(B.page, 'phone-search');

  step('B: photo synced as a blob');
  await B.page.goto(ramUrl.replace(/^.*#/, `${base}/#`));
  await B.page.locator('figure img').waitFor({ timeout: 15_000 });
  if (!(await B.page.locator('figure img').evaluate((img) => img.complete && img.naturalWidth > 0))) throw new Error('photo did not render on B');

  step('B: scan the Desk label QR from a photo → opens the Desk');
  const qrPng = join(data, 'desk-qr.png');
  await QRCode.toFile(qrPng, `${base}/#/l/${deskCode}`, { width: 600, margin: 4 });
  await B.page.goto(`${base}/#/scan`);
  await B.page.locator('.more input[type=file]').setInputFiles(qrPng);
  await B.page.waitForFunction((id) => location.hash === `#/loc/${id}`, deskId, { timeout: 15_000 });
  await B.page.getByRole('heading', { name: /Desk/ }).waitFor();

  step('B: unknown barcode → new item prefilled');
  await B.page.goto(`${base}/#/scan`);
  await B.page.getByLabel('Code').fill('4006381333931');
  await B.page.getByRole('button', { name: 'Go' }).click();
  await B.page.getByRole('link', { name: 'New item with this barcode' }).click();
  await B.page.waitForFunction(() => document.querySelector('#barcode')?.value === '4006381333931');

  step('B: opening a label URL directly resolves it');
  await B.page.goto(`${base}/#/l/${deskCode.toLowerCase()}`);
  await B.page.waitForFunction((id) => location.hash === `#/loc/${id}`, deskId, { timeout: 10_000 });

  step('offline: A uses 2 screws while offline, B adds 1 online');
  // Drop the connection in the middle of a sync: the pill must say Offline, not stay on the failed sync.
  let cut, reached;
  const dropped = new Promise((r) => (cut = r));
  const midSync = new Promise((r) => (reached = r));
  await A.ctx.route('**/api/v1/sync/pull*', async (r) => { reached(); await dropped; await r.abort('internetdisconnected'); });
  await A.page.locator('.pill').click();
  await midSync;
  await A.ctx.setOffline(true);
  cut();
  await A.page.locator('.pill', { hasText: /^\s*(Offline|Sync error)/ }).waitFor();
  await A.ctx.unroute('**/api/v1/sync/pull*');
  await A.page.goto(screwsUrl);
  await A.page.getByRole('button', { name: 'Use one' }).click();
  await A.page.getByRole('button', { name: 'Use one' }).click();
  await A.page.locator('.pill', { hasText: /Offline · 2 pending/ }).waitFor();
  await B.page.goto(screwsUrl.replace(/^.*#/, `${base}/#`));
  await B.page.getByRole('button', { name: 'Add one' }).click();
  await synced(B.page);
  await shot(B.page, 'phone-item');

  step('A reconnects; both converge on 20 - 2 + 1 = 19');
  await A.ctx.setOffline(false);
  await A.page.locator('.pill.ok').waitFor({ timeout: 15_000 });
  await synced(B.page);
  for (const [n, p] of [['A', A.page], ['B', B.page]]) {
    await p.locator('.qty', { hasText: /^19$/ }).waitFor({ timeout: 10_000 }).catch(async () => {
      throw new Error(`${n} shows qty ${await p.locator('.qty').textContent()}`);
    });
  }

  step('A reload: data persists in OPFS');
  await A.page.reload();
  await A.page.locator('.qty', { hasText: /^19$/ }).waitFor();

  step('A: purchase with a warranty ending soon, lend 3 screws (overdue)');
  const isoIn = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  await A.page.goto(ramUrl);
  await A.page.getByRole('button', { name: 'Add purchase' }).click();
  await A.page.locator('#p-price').fill('1299,90');
  await A.page.locator('#p-store').fill('Local shop');
  await A.page.locator('#p-w').fill(isoIn(10));
  await A.page.getByRole('button', { name: 'Save purchase' }).click();
  await A.page.locator('.chip', { hasText: 'warranty ends in 10 days' }).waitFor();
  await A.page.goto(screwsUrl);
  await A.page.getByRole('button', { name: 'Lend' }).click();
  await A.page.locator('#l-who').fill('Alex');
  await A.page.locator('#l-qty').fill('3');
  await A.page.locator('#l-due').fill(isoIn(-1));
  await A.page.locator('form button.primary', { hasText: 'Lend' }).click();
  await A.page.locator('.qty', { hasText: /^16$/ }).waitFor();
  await A.page.locator('.chip', { hasText: 'overdue' }).waitFor();
  await shot(A.page, 'item-loan');
  await synced(A.page);

  step('B: alerts and is:lent search after sync');
  await synced(B.page);
  await B.page.goto(`${base}/#/alerts`);
  await B.page.getByText('Alex is 1 day late returning it').waitFor({ timeout: 15_000 });
  await B.page.getByText('Warranty ends in 10 days').waitFor();
  await B.page.locator('header .chip', { hasText: '2 alerts' }).waitFor();
  await shot(B.page, 'phone-alerts');
  await B.page.goto(`${base}/#/`);
  await searchFor(B.page, 'is:lent', 1);
  await B.page.locator('.list .title', { hasText: 'standoff screws' }).waitFor();

  step('B: screws returned → both back at 19');
  await B.page.goto(screwsUrl.replace(/^.*#/, `${base}/#`));
  await B.page.getByRole('button', { name: 'Mark returned' }).click();
  await synced(B.page);
  await synced(A.page);
  for (const [n, p] of [['A', A.page], ['B', B.page]]) {
    await p.locator('.qty', { hasText: /^19$/ }).waitFor({ timeout: 10_000 }).catch(async () => {
      throw new Error(`${n} shows qty ${await p.locator('.qty').textContent()} after return`);
    });
  }

  step('A: move the Desk (with the RAM inside) into a new Office place');
  await A.page.goto(`${base}/#/locations`);
  await A.page.getByPlaceholder('Name, e.g.').fill('Office');
  await A.page.getByRole('button', { name: 'Add', exact: true }).click();
  await A.page.locator('.list a', { hasText: 'Office' }).waitFor();
  await A.page.goto(`${base}/#/loc/${deskId}`);
  await A.page.getByRole('button', { name: 'Move', exact: true }).click();
  await A.page.locator('#moveto').selectOption({ label: 'Office' });
  await A.page.locator('form.move button.primary').click();
  await A.page.locator('.crumbs', { hasText: 'Office' }).waitFor();
  await synced(A.page);

  step('B: CSV import (semicolon, Excel style) with preview, then search finds it in the moved Desk');
  await synced(B.page);
  await B.page.goto(`${base}/#/loc/${deskId}`);
  await B.page.locator('.crumbs', { hasText: 'Office' }).waitFor({ timeout: 10_000 });
  await B.page.goto(`${base}/#/data`);
  const csv = 'Name;Place;Serial;Price;Warranty\nSamsung 990 Pro 2TB;Office / Desk;S6Z2NJ0W;"1 899,00";2029-06-01\nTP-Link switch;Office / Rack;;349;\n';
  await B.page.locator('input[type=file]').setInputFiles({ name: 'items.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await B.page.locator('.summary', { hasText: '2 new' }).waitFor();
  await B.page.locator('.summary', { hasText: '1 new place' }).waitFor(); // Office/Desk exist; only Office/Rack is new
  await shot(B.page, 'phone-import');
  await B.page.getByRole('button', { name: /Import 2 rows/ }).click();
  await B.page.getByText('Imported: 2 new, 0 updated.').waitFor();
  await B.page.goto(`${base}/#/`);
  await searchFor(B.page, 'in office', 3);
  await synced(B.page);

  step('A: insurance export (CSV + PDF)');
  await synced(A.page);
  await A.page.goto(`${base}/#/data`);
  await A.page.locator('.summary', { hasText: /\d+ items/ }).waitFor();
  const dl = A.page.waitForEvent('download');
  await A.page.getByRole('button', { name: 'Download CSV' }).click();
  const csvOut = await (await dl).path().then((p) => import('node:fs').then((fs) => fs.readFileSync(p, 'utf8')));
  if (!csvOut.includes('Samsung 990 Pro 2TB') || !csvOut.includes('Office / Desk')) throw new Error(`export CSV missing rows:\n${csvOut}`);
  await A.page.getByRole('button', { name: 'Build PDF' }).click();
  const invHref = await A.page.getByRole('link', { name: 'Open PDF' }).getAttribute('href');
  const invHead = await A.page.evaluate(async (u) => new TextDecoder().decode((await (await fetch(u)).arrayBuffer()).slice(0, 5)), invHref);
  if (invHead !== '%PDF-') throw new Error(`insurance PDF starts with ${invHead}`);
  await shot(A.page, 'export');

  step('A (owner): add Kim as a viewer and show a pairing QR for her');
  await A.page.goto(`${base}/#/settings`);
  await A.page.getByLabel("New person's name").fill('Kim');
  await A.page.getByLabel("New person's role").selectOption('viewer');
  await A.page.getByRole('button', { name: 'Add person' }).click();
  await A.page.locator('tr', { hasText: 'Kim' }).getByRole('button', { name: 'Pair a device' }).click();
  const kimCode = (await A.page.locator('.pairing .code').textContent()).trim();
  await shot(A.page, 'people');

  step("C (Kim's tablet) pairs, sees everything, but is read only");
  const C = await device('C', { width: 820, height: 1180 }, kimCode);
  await C.page.locator('header .chip', { hasText: 'read only' }).waitFor({ timeout: 15_000 });
  if (await C.page.locator('nav a[href="#/new"]').count()) throw new Error('viewer should not see Add');
  for (const url of [screwsUrl, `${base}/#/loc/${deskId}`, `${base}/#/categories`, `${base}/#/data`]) {
    await C.page.goto(url.replace(/^.*#/, `${base}/#`));
    await C.page.waitForTimeout(400);
    const names = await C.page.locator('main button:visible, main a.btn:visible').allInnerTexts();
    const writes = names.filter((n) => /^(Save|−1|\+1|Set|Lend|Move|Edit|Delete|Add|Open RMA|Import|Empty)/.test(n.trim()));
    if (writes.length) throw new Error(`viewer sees ${writes.join(', ')} on ${url}`);
  }
  await C.page.goto(screwsUrl.replace(/^.*#/, `${base}/#`));
  await C.page.locator('#name:disabled').waitFor();
  await shot(C.page, 'viewer-item');
  await C.page.goto(`${base}/#/`);
  await searchFor(C.page, 'samsung', 1);

  step('A promotes Kim to editor; C can add after its next sync');
  await A.page.locator('tr', { hasText: 'Kim' }).getByLabel('Role of Kim').selectOption('editor');
  for (let i = 0; ; i++) {
    const users = execFileSync(bin, ['--data-dir', data, 'user', 'list'], { env: { ...process.env, RUST_LOG: 'warn' } }).toString();
    if (/Kim\s+editor/.test(users)) break;
    if (i > 50) throw new Error(`Kim was not promoted:\n${users}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  await synced(C.page);
  await C.page.locator('header .chip', { hasText: 'read only' }).waitFor({ state: 'detached', timeout: 10_000 });
  await C.page.locator('nav a[href="#/new"]').waitFor();

  step('REST API: token from the CLI, take one screw via /adjust → apps show 18');
  const tokOut = execFileSync(bin, ['--data-dir', data, 'token', 'create', '--name', 'e2e'], { env: { ...process.env, RUST_LOG: 'warn' } }).toString();
  const apiToken = /^\s+([0-9a-f]{64})$/m.exec(tokOut)[1];
  const H = { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' };
  const found = await (await fetch(`${base}/api/v1/items?q=standoff`, { headers: H })).json();
  if (found.total !== 1) throw new Error(`API search: ${JSON.stringify(found)}`);
  const screwId = found.data[0].id;
  const adj = await (await fetch(`${base}/api/v1/items/${screwId}/adjust`, { method: 'POST', headers: H, body: '{"delta":-1}' })).json();
  if (adj.qty !== 18) throw new Error(`API adjust: ${JSON.stringify(adj)}`);
  await A.page.goto(screwsUrl);
  await synced(A.page);
  await A.page.locator('.qty', { hasText: /^18$/ }).waitFor({ timeout: 10_000 });
  for (const path of ['/api/docs', '/api/v1/openapi.json']) {
    const r = await fetch(`${base}${path}`);
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
  }

  step('phone: every screen fits, no field triggers the iOS zoom, no shortcut hints, More links to the rest, light theme sticks');
  const deskPath = `/loc/${deskId}`;
  for (const h of ['/', '/locations', deskPath, '/new', new URL(ramUrl).hash.slice(1), '/scan', '/more', '/alerts', '/labels', '/data', '/categories', '/settings', '/conflicts']) await fits(B.page, h);
  await B.page.goto(`${base}/#${deskPath}`);
  await shot(B.page, 'phone-place');
  await B.page.locator('nav a', { hasText: 'More' }).click();
  await shot(B.page, 'phone-more');
  await B.page.locator('main a', { hasText: 'Types' }).click();
  await B.page.getByRole('heading', { name: 'Types' }).waitFor();
  await B.page.goto(`${base}/#/settings`);
  await B.page.getByLabel('Theme on this device').selectOption('light');
  await B.page.reload();
  await B.page.locator('html.light').waitFor();
  await B.page.goto(`${base}/#/`);
  await shot(B.page, 'phone-light');

  step('both move the same item offline → the conflict names the places');
  await synced(A.page);
  await synced(B.page);
  const ramHash = new URL(ramUrl).hash;
  const moveTo = async (d, label) => {
    await d.page.goto(`${base}/${ramHash}`);
    await d.page.waitForFunction(() => document.querySelector('#name')?.value); // the item has loaded
    const value = await d.page.locator('#loc option', { hasText: label }).first().getAttribute('value');
    await d.page.locator('#loc').selectOption(value);
    await d.page.getByRole('button', { name: 'Save', exact: true }).click();
    await d.page.locator('.crumbs', { hasText: label }).waitFor();
  };
  await A.ctx.setOffline(true);
  await B.ctx.setOffline(true);
  await moveTo(A, 'Rack');
  await moveTo(B, 'Office');
  await A.ctx.setOffline(false);
  await A.page.locator('.pill.ok').waitFor({ timeout: 15_000 });
  await B.ctx.setOffline(false);
  await B.page.locator('.pill.ok').waitFor({ timeout: 15_000 });
  await synced(A.page);
  await A.page.goto(`${base}/#/conflicts`);
  await A.page.locator('.conflict .val', { hasText: 'Office / Rack' }).waitFor();
  await A.page.locator('.conflict .val', { hasText: /^Office$/ }).waitFor();
  await shot(A.page, 'conflict-places');

  if (external.length) throw new Error(`requests left the server origin:\n${external.join('\n')}`);
  const real = errors.filter((e) => !/Failed to load resource|ERR_INTERNET_DISCONNECTED|Failed to fetch/.test(e));
  if (real.length) throw new Error(`console errors:\n${real.join('\n')}`);
  console.log('✓ e2e smoke passed');
} catch (e) {
  console.error('console errors so far:', errors);
  throw e;
} finally {
  await browser?.close();
  server.kill();
}
