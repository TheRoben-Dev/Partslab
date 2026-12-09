// Alerts computed locally from the replica, so they work offline on every device:
// overdue/due loans and reminders, warranties about to expire, low stock, open RMAs.
import type { Db } from './db';

export type AlertKind = 'loan_overdue' | 'loan_due' | 'loan_reminder' | 'warranty_expiring' | 'warranty_expired' | 'low_stock' | 'rma_open';

export interface Alert {
  /** Stable key, used to notify once per alert. */
  key: string;
  kind: AlertKind;
  severity: 'high' | 'medium' | 'low';
  item_id: string;
  item_name: string | null;
  text: string;
  date: string | null;
}

export const WARRANTY_WINDOW_DAYS = 30;
export const LOAN_DUE_SOON_DAYS = 3;

const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

const RMA_CLOSED = ['closed', 'refunded', 'replaced', 'denied'];

export function computeAlerts(db: Db, now: Date = new Date()): Alert[] {
  const today = day(now);
  const out: Alert[] = [];

  for (const l of db.all<{ id: string; item_id: string; name: string | null; borrower: string | null; due_on: string | null; remind_at: string | null }>(
    `SELECT l.id, l.item_id, i.name, l.borrower, l.due_on, l.remind_at FROM loans l
       LEFT JOIN items i ON i.id = l.item_id
      WHERE l.deleted = 0 AND l.returned_on IS NULL AND COALESCE(i.deleted, 0) = 0`,
  )) {
    const who = l.borrower || 'someone';
    if (l.due_on && l.due_on < today) {
      const n = daysBetween(l.due_on, today);
      out.push({ key: `loan_overdue:${l.id}`, kind: 'loan_overdue', severity: 'high', item_id: l.item_id, item_name: l.name, date: l.due_on, text: `${who} is ${n} day${n === 1 ? '' : 's'} late returning it` });
    } else if (l.due_on && l.due_on <= day(addDays(now, LOAN_DUE_SOON_DAYS))) {
      out.push({ key: `loan_due:${l.id}:${l.due_on}`, kind: 'loan_due', severity: 'medium', item_id: l.item_id, item_name: l.name, date: l.due_on, text: l.due_on === today ? `${who} should return it today` : `${who} should return it by ${l.due_on}` });
    }
    if (l.remind_at && l.remind_at <= now.toISOString()) {
      out.push({ key: `loan_reminder:${l.id}:${l.remind_at}`, kind: 'loan_reminder', severity: 'medium', item_id: l.item_id, item_name: l.name, date: l.remind_at.slice(0, 10), text: `Reminder: lent to ${who}` });
    }
  }

  for (const p of db.all<{ id: string; item_id: string; name: string | null; warranty_until: string }>(
    `SELECT p.id, p.item_id, i.name, p.warranty_until FROM purchases p JOIN items i ON i.id = p.item_id
      WHERE p.deleted = 0 AND i.deleted = 0 AND p.warranty_until IS NOT NULL
        AND p.warranty_until BETWEEN ?1 AND ?2`,
    [day(addDays(now, -WARRANTY_WINDOW_DAYS)), day(addDays(now, WARRANTY_WINDOW_DAYS))],
  )) {
    const n = daysBetween(today, p.warranty_until);
    if (n >= 0) out.push({ key: `warranty_expiring:${p.id}:${p.warranty_until}`, kind: 'warranty_expiring', severity: n <= 7 ? 'high' : 'medium', item_id: p.item_id, item_name: p.name, date: p.warranty_until, text: n === 0 ? 'Warranty ends today' : `Warranty ends in ${n} day${n === 1 ? '' : 's'}` });
    else out.push({ key: `warranty_expired:${p.id}:${p.warranty_until}`, kind: 'warranty_expired', severity: 'low', item_id: p.item_id, item_name: p.name, date: p.warranty_until, text: `Warranty ended ${-n} day${n === -1 ? '' : 's'} ago` });
  }

  for (const i of db.all<{ id: string; name: string | null; qty: number; low_stock_threshold: number }>(
    `SELECT id, name, COALESCE(qty, 0) AS qty, low_stock_threshold FROM items
      WHERE deleted = 0 AND tracking = 'stock' AND low_stock_threshold IS NOT NULL AND COALESCE(qty, 0) <= low_stock_threshold`,
  )) {
    out.push({ key: `low_stock:${i.id}`, kind: 'low_stock', severity: i.qty <= 0 ? 'high' : 'medium', item_id: i.id, item_name: i.name, date: null, text: i.qty <= 0 ? 'Out of stock' : `Only ${i.qty} left (alert at ${i.low_stock_threshold})` });
  }

  for (const r of db.all<{ id: string; item_id: string; name: string | null; vendor: string | null; status: string | null; opened_on: string | null }>(
    `SELECT r.id, r.item_id, i.name, r.vendor, r.status, r.opened_on FROM rmas r LEFT JOIN items i ON i.id = r.item_id
      WHERE r.deleted = 0 AND COALESCE(r.status, 'open') NOT IN (${RMA_CLOSED.map((s) => `'${s}'`).join(',')})`,
  )) {
    const age = r.opened_on ? daysBetween(r.opened_on, today) : null;
    out.push({ key: `rma_open:${r.id}`, kind: 'rma_open', severity: age != null && age > 30 ? 'medium' : 'low', item_id: r.item_id, item_name: r.name, date: r.opened_on, text: `RMA ${r.status ?? 'open'}${r.vendor ? ` with ${r.vendor}` : ''}${age != null ? `, ${age} days` : ''}` });
  }

  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.date ?? '9').localeCompare(b.date ?? '9'));
}
