<script lang="ts">
  import { route, go } from './lib/router.svelte';
  import SyncPill from './lib/SyncPill.svelte';
  import Search from './routes/Search.svelte';
  import ItemPage from './routes/Item.svelte';
  import Locations from './routes/Locations.svelte';
  import Categories from './routes/Categories.svelte';
  import Conflicts from './routes/Conflicts.svelte';
  import Pair from './routes/Pair.svelte';
  import Settings from './routes/Settings.svelte';
  import Scan from './routes/Scan.svelte';
  import Labels from './routes/Labels.svelte';
  import Alerts from './routes/Alerts.svelte';
  import Data from './routes/Data.svelte';
  import More from './routes/More.svelte';
  import { sync, db, readOnly } from './lib/client.svelte';
  import { startNotifications } from './lib/notify.svelte';

  startNotifications();

  // #/l/<code>: what our printed QR labels point to.
  $effect(() => {
    if (route.parts[0] === 'l' && route.parts[1]) {
      const code = decodeURIComponent(route.parts[1]);
      db.resolveScan(code).then((r) =>
        history.replaceState(null, '', r.type === 'item' ? `#/item/${r.id}` : r.type === 'location' ? `#/loc/${r.id}` : `#/scan`),
      ).then(() => dispatchEvent(new HashChangeEvent('hashchange')));
    }
  });

  // The phone bar has room for five entries: the rest live behind More.
  const nav: { href: string; label: string; icon: string; match: (p: string) => boolean; primary?: boolean; desktop?: boolean; phone?: boolean }[] = [
    { href: '#/', label: 'Search', icon: '⌕', match: (p: string) => p === '/' },
    { href: '#/locations', label: 'Places', icon: '▦', match: (p: string) => p.startsWith('/loc') },
    { href: '#/new', label: 'Add', icon: '+', match: (p: string) => p === '/new', primary: true },
    { href: '#/scan', label: 'Scan', icon: '⌗', match: (p: string) => p === '/scan' },
    { href: '#/alerts', label: 'Alerts', icon: '!', match: (p: string) => p === '/alerts', desktop: true },
    { href: '#/labels', label: 'Labels', icon: '▤', match: (p: string) => p === '/labels', desktop: true },
    { href: '#/data', label: 'Import/Export', icon: '⇄', match: (p: string) => p === '/data', desktop: true },
    { href: '#/categories', label: 'Types', icon: '◈', match: (p: string) => p.startsWith('/categories'), desktop: true },
    { href: '#/settings', label: 'Sync', icon: '⇅', match: (p: string) => ['/settings', '/pair', '/conflicts'].includes(p), desktop: true },
    { href: '#/more', label: 'More', icon: '≡', match: (p: string) => /^\/(more|alerts|labels|data|categories|settings|pair|conflicts)/.test(p), phone: true },
  ];

  // Last resort for a failed action (say, a role that changed while a page was open): say why.
  let problem = $state('');
  let problemTimer: ReturnType<typeof setTimeout> | undefined;
  function onRejection(e: PromiseRejectionEvent) {
    problem = e.reason instanceof Error ? e.reason.message : String(e.reason);
    clearTimeout(problemTimer);
    problemTimer = setTimeout(() => (problem = ''), 8000);
  }

  function onKey(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable;
    if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) {
      e.preventDefault();
      if (route.path !== '/') go('/');
      queueMicrotask(() => document.querySelector<HTMLInputElement>('#search')?.focus());
    } else if (!typing && e.key === 'n' && !readOnly() && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      go('/new');
    } else if (e.key === 'Escape' && route.path !== '/') {
      if (typing) t.blur();
      else history.back();
    }
  }
</script>

<svelte:window onkeydown={onKey} onunhandledrejection={onRejection} />

<div class="shell">
  <header>
    <a class="brand mono" href="#/">parts<span>lab</span></a>
    <span class="spacer"></span>
    {#if readOnly()}<span class="chip" title="Your account can look but not change things">read only</span>{/if}
    {#if (sync.status?.alerts ?? 0) > 0}
      <a class="chip accent" href="#/alerts">{sync.status?.alerts} alert{sync.status?.alerts === 1 ? '' : 's'}</a>
    {/if}
    {#if (sync.status?.conflicts ?? 0) > 0}
      <a class="chip warn" href="#/conflicts">{sync.status?.conflicts} conflict{sync.status?.conflicts === 1 ? '' : 's'}</a>
    {/if}
    <SyncPill />
  </header>

  <nav>
    {#each nav.filter((n) => !(readOnly() && n.href === '#/new')) as n (n.href)}
      <a href={n.href} class:active={n.match(route.path)} class:primary={n.primary} class:desktop={n.desktop} class:phone={n.phone}>
        <span class="ico" aria-hidden="true">{n.icon}</span><span class="lbl">{n.label}</span>
        {#if n.href === '#/alerts' && (sync.status?.alerts ?? 0) > 0}<span class="badge">{sync.status?.alerts}</span>{/if}
      </a>
    {/each}
  </nav>

  <main>
    {#if route.path === '/'}
      <Search />
    {:else if route.parts[0] === 'item' && route.parts[1]}
      {#key route.parts[1]}<ItemPage id={route.parts[1]} />{/key}
    {:else if route.path === '/new' && readOnly()}
      <p class="empty">Your account is read only. Ask an owner for editor access to add items.</p>
    {:else if route.path === '/new'}
      {#key route.query.toString()}<ItemPage id={null} />{/key}
    {:else if route.parts[0] === 'locations' || route.parts[0] === 'loc'}
      {#key route.parts[1]}<Locations id={route.parts[1] ?? null} />{/key}
    {:else if route.parts[0] === 'categories'}
      <Categories id={route.parts[1] ?? null} />
    {:else if route.path === '/conflicts'}
      <Conflicts />
    {:else if route.path === '/pair'}
      <Pair />
    {:else if route.path === '/settings'}
      <Settings />
    {:else if route.path === '/scan'}
      <Scan />
    {:else if route.path === '/data'}
      <Data />
    {:else if route.path === '/alerts'}
      <Alerts />
    {:else if route.path === '/more'}
      <More />
    {:else if route.path === '/labels'}
      <Labels />
    {:else if route.parts[0] === 'l'}
      <p class="empty">Looking up label…</p>
    {:else}
      <p class="empty">Nothing here. <a href="#/">Back to search</a></p>
    {/if}
  </main>

  {#if problem}<div class="problem" role="alert"><span class="grow">{problem}</span><button onclick={() => (problem = '')}>Dismiss</button></div>{/if}
</div>

<style>
  .shell {
    display: grid; min-height: 100dvh;
    grid-template: 'header header' auto 'nav main' 1fr / 200px minmax(0, 1fr);
  }
  header {
    grid-area: header; position: sticky; top: 0; z-index: 10;
    display: flex; align-items: center; gap: .75rem; padding: calc(.6rem + env(safe-area-inset-top)) 1rem .6rem;
    background: color-mix(in srgb, var(--bg) 85%, transparent); backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
  }
  /* iOS draws white status-bar text over the installed app, in either theme. */
  header::before { content: ''; position: absolute; inset: 0 0 auto; height: env(safe-area-inset-top); background: #0b0e13; }
  /* iOS blurs what lies under its status bar, header text included, unless the bar on top is solid. */
  @media (display-mode: standalone) { header { background: var(--bg); backdrop-filter: none; } }
  .brand { font-weight: 700; font-size: 1.05rem; color: var(--text); letter-spacing: -.02em; }
  .brand span { color: var(--accent); }
  nav { grid-area: nav; display: flex; flex-direction: column; gap: 2px; padding: .75rem .5rem; border-right: 1px solid var(--border); }
  nav a { display: flex; align-items: center; gap: .6rem; padding: .5rem .7rem; border-radius: 8px; color: var(--muted); }
  nav a:hover { background: var(--surface); color: var(--text); text-decoration: none; }
  nav a.active { background: var(--surface-2); color: var(--text); }
  nav a.primary { color: var(--accent); }
  .badge { margin-left: auto; font: 11px/1.5 var(--mono); padding: 0 .4rem; border-radius: 8px; background: var(--warn); color: var(--warn-ink); }
  nav a.phone { display: none; }
  .problem {
    position: fixed; z-index: 30; left: 50%; bottom: calc(5.5rem + env(safe-area-inset-bottom)); transform: translateX(-50%);
    display: flex; align-items: center; gap: .75rem; width: min(34rem, calc(100vw - 1.5rem)); padding: .6rem .75rem;
    background: var(--surface-2); border: 1px solid var(--danger); border-radius: var(--radius); box-shadow: 0 6px 24px #0006;
  }
  .ico { width: 1.2em; text-align: center; font-size: 1.05rem; }
  main { grid-area: main; padding: 1rem clamp(.75rem, 3vw, 2rem) 6rem; max-width: 1100px; width: 100%; }

  @media (max-width: 720px) {
    .shell { grid-template: 'header' auto 'main' 1fr / minmax(0, 1fr); }
    nav {
      position: fixed; bottom: 0; left: 0; right: 0; z-index: 20; flex-direction: row; justify-content: space-around;
      padding: .35rem .25rem calc(.35rem + env(safe-area-inset-bottom)); border: 0; border-top: 1px solid var(--border);
      background: color-mix(in srgb, var(--surface) 92%, transparent); backdrop-filter: blur(10px);
    }
    nav a { flex-direction: column; gap: 0; padding: .3rem .6rem; font-size: .7rem; }
    nav a.desktop { display: none; }
    nav a.phone { display: flex; }
    nav a .ico { font-size: 1.25rem; }
    nav a.primary .ico {
      display: grid; place-items: center; width: 44px; height: 44px; margin-top: -18px; border-radius: 50%;
      background: var(--accent); color: var(--accent-ink); font-size: 1.6rem; box-shadow: 0 4px 16px #0008;
    }
  }
</style>
