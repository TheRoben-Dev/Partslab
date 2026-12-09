// Lending. For counted stock the lent quantity leaves the shelf as a qty delta and comes back
// as the opposite delta on return, so concurrent use/lend/return on other devices still adds up.
import type { Replica } from './replica';

export interface LendFields {
  borrower: string;
  qty?: number | null;
  due_on?: string | null;
  remind_at?: string | null;
  notes?: string | null;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export function lend(r: Replica, itemId: string, fields: LendFields, now = new Date()): string {
  const item = r.db.get<{ tracking: string | null; deleted: number }>('SELECT tracking, deleted FROM items WHERE id = ?1', [itemId]);
  if (!item || item.deleted) throw new Error('no such item');
  if (!fields.borrower?.trim()) throw new Error('who is borrowing it?');
  const qty = item.tracking === 'stock' ? Math.max(1, Math.trunc(fields.qty ?? 1)) : null;
  const clean = Object.fromEntries(Object.entries({ ...fields, borrower: fields.borrower.trim(), qty }).filter(([, v]) => v != null && v !== ''));
  return r.db.tx(() => {
    const id = r.create('loan', { item_id: itemId, lent_on: isoDay(now), ...clean });
    if (qty) r.delta('item', itemId, 'qty', -qty);
    return id;
  });
}

/** Returns false when the loan is unknown or already returned on this device. */
export function returnLoan(r: Replica, loanId: string, now = new Date()): boolean {
  const l = r.db.get<{ item_id: string; qty: number | null; returned_on: string | null }>(
    'SELECT item_id, qty, returned_on FROM loans WHERE id = ?1 AND deleted = 0',
    [loanId],
  );
  if (!l || l.returned_on) return false;
  r.db.tx(() => {
    r.set('loan', loanId, 'returned_on', isoDay(now));
    if (l.qty) r.delta('item', l.item_id, 'qty', l.qty);
  });
  return true;
}
