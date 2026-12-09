// Local alert notifications via the Notification API. Alerts are computed on this device from
// its own replica, so this works on LAN/Tailscale with no push service (no Google/Apple relay).
// The trade-off: notifications only fire while Partslab is open (a tab or the installed app).
import { db, data } from './client.svelte';
import type { Alert } from '../engine/alerts';

const ENABLED = 'partslab.notify';
const SEEN = 'partslab.notified';
const supported = typeof Notification !== 'undefined';

export const notify = $state({
  supported,
  permission: (supported ? Notification.permission : 'denied') as NotificationPermission,
  enabled: supported && localStorage.getItem(ENABLED) === '1' && Notification.permission === 'granted',
  async enable() {
    if (!supported) return;
    notify.permission = await Notification.requestPermission();
    notify.enabled = notify.permission === 'granted';
    localStorage.setItem(ENABLED, notify.enabled ? '1' : '0');
    if (notify.enabled) await check(true);
  },
  disable() {
    notify.enabled = false;
    localStorage.setItem(ENABLED, '0');
  },
});

function seen(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(SEEN) ?? '[]'));
  } catch {
    return new Set();
  }
}

async function show(title: string, body: string, url: string, tag: string) {
  const opts: NotificationOptions = { body, tag, icon: '/icon-192.png', data: { url } };
  // Android only allows notifications through the service worker.
  const reg = await Promise.race([navigator.serviceWorker?.ready, new Promise<undefined>((r) => setTimeout(r, 1500))]).catch(() => undefined);
  if (reg) return reg.showNotification(title, opts);
  const n = new Notification(title, opts);
  n.onclick = () => {
    focus();
    location.hash = url.slice(url.indexOf('#'));
    n.close();
  };
}

let running = false;
async function check(summary = false) {
  if (!notify.enabled || running) return;
  running = true;
  try {
    const alerts: Alert[] = (await db.alerts()).filter((a) => a.severity !== 'low');
    const done = seen();
    const fresh = alerts.filter((a) => !done.has(a.key));
    if (fresh.length > 3 || (summary && fresh.length > 1)) {
      await show('Partslab', `${fresh.length} things need attention`, '/#/alerts', 'partslab-summary');
    } else {
      for (const a of fresh) await show(a.item_name ?? 'Partslab', a.text, `/#/item/${a.item_id}`, a.key);
    }
    // Remember only keys that are still live, so the list can't grow forever.
    localStorage.setItem(SEEN, JSON.stringify(alerts.map((a) => a.key)));
  } finally {
    running = false;
  }
}

let started = false;
/** Call once from the app shell: re-checks on data changes and every minute (for reminders). */
export function startNotifications() {
  if (started || !supported) return;
  started = true;
  $effect.root(() => {
    $effect(() => {
      void data.version;
      void check();
    });
  });
  setInterval(() => void check(), 60_000);
}
