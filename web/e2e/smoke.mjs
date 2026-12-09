// End-to-end smoke test: real partslabd + built PWA + two headless Chrome profiles.
// Usage: node e2e/smoke.mjs <path-to-partslabd> [--screens <dir>]
// Covers: pairing, OPFS persistence, category presets, item create with specs, spec search,
// two-device sync, offline edits with concurrent qty deltas, reconnect.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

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
  browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox'] });

  async function device(name, viewport) {
    const ctx = await browser.newContext({ viewport, colorScheme: 'dark' });
    const page = await ctx.newPage();
    page.on('console', (m) => m.type() === 'error' && errors.push(`[${name}] ${m.text()}`));
    page.on('pageerror', (e) => errors.push(`[${name}] ${e.message}`));
    await page.goto(`${base}/#/pair?code=${pairCode()}`);
    await page.getByRole('button', { name: 'Pair' }).click();
    await page.waitForFunction(() => location.hash === '#/' || location.hash.startsWith('#/?'));
    await page.locator('.pill.ok').waitFor({ timeout: 15_000 });
    return { ctx, page };
  }
  const synced = async (page) => {
    await page.locator('.pill').click();
    await page.locator('.pill.ok').waitFor({ timeout: 15_000 });
  };
  const shot = async (page, name) => screens && (mkdirSync(screens, { recursive: true }), await page.screenshot({ path: join(screens, `${name}.png`), fullPage: true }));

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
  await A.page.locator('.list a', { hasText: 'Desk' }).waitFor();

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
  await synced(A.page);

  step('pair device B (phone) and receive everything');
  const B = await device('B', { width: 390, height: 844 });
  // Wait for the search for *this* query (not the stale recent-items list).
  const searchFor = async (page, q, n) => {
    await page.locator('#search').fill(q);
    await page.locator('.meta', { hasText: `${n} result` }).waitFor({ timeout: 15_000 })
      .catch(async () => { throw new Error(`"${q}": ${await page.locator('.meta').textContent()}`); });
  };
  await searchFor(B.page, 'ddr4 in desk', 1);
  await B.page.locator('.list .title', { hasText: 'Corsair Vengeance' }).waitFor();
  await shot(B.page, 'phone-search');

  step('offline: A uses 2 screws while offline, B adds 1 online');
  await A.ctx.setOffline(true);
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
