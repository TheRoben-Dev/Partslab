// Runs inside the desktop app's webview (injected by the `selftest` feature).
// Phase "pair": pair with a real partslabd cross-origin, create an item, check persistent storage.
// Phase "reopen": after a restart, the item is still there (no server needed).
(async () => {
  const log = [];
  const report = (ok) => window.__TAURI_INTERNALS__.invoke('selftest_report', { ok, log: log.join('\n') });
  const step = (m) => log.push(`• ${m}`);
  const until = async (fn, what, ms = 20000) => {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const $ = (s) => document.querySelector(s);
  const fill = (s, v) => {
    const el = $(s);
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const go = (h) => { location.hash = h; };
  window.addEventListener('error', (e) => log.push(`page error: ${e.message}`));
  window.addEventListener('unhandledrejection', (e) => log.push(`unhandled: ${e.reason?.message ?? e.reason}`));
  try {
    step(`webview: ${navigator.userAgent}`);
    await until(() => $('.pill'), 'app shell');
    if ('__SELFTEST_PHASE__' === 'pair') {
      step('pair by pasting the pairing link');
      go('#/pair');
      await until(() => $('#srv'), 'pair form');
      fill('#srv', '__SELFTEST_LINK__');
      await until(() => $('#code').value === '__SELFTEST_CODE__', 'code parsed from link');
      $('form button.primary, form button[type=submit], form button').click();
      await until(() => location.hash === '#/' || location.hash.startsWith('#/?'), 'paired');
      await until(() => $('.pill.ok'), 'first sync', 30000);
      step('create an item');
      go('#/new');
      await until(() => $('#name'), 'item form');
      fill('#name', 'Desktop selftest item');
      const create = await until(() => [...document.querySelectorAll('button')].find((b) => /Create/.test(b.textContent) && !b.disabled), 'Create enabled');
      create.click();
      await until(() => location.hash.startsWith('#/item/'), 'item created');
      $('.pill').click();
      await until(() => $('.pill.ok') && /Synced/.test($('.pill').textContent), 'synced', 30000);
      go('#/settings');
      const storage = await until(() => [...document.querySelectorAll('dt')].find((d) => /Local storage/.test(d.textContent))?.nextElementSibling?.textContent, 'storage line');
      step(`storage: ${storage}`);
      if (!/app data folder/.test(storage)) throw new Error('not using the desktop database file');
    } else {
      step('reopen: data persisted');
      go('#/');
      await until(() => $('#search'), 'search');
      fill('#search', 'selftest');
      await until(() => /1 result/.test($('.meta')?.textContent ?? ''), 'item found after restart');
    }
    report(true);
  } catch (e) {
    log.push(`ERROR ${e.message}`);
    report(false);
  }
})();
