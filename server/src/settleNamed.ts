/**
 * Receipts that name the invoice they paid, set against that invoice.
 *
 * A receipt request carries a reason, and when the committee's collection
 * list is uploaded the reason names the bill ("... as per committee
 * collection list (MVRA/TI/2026-27/012)"). Until the receipt was allocated to
 * the named bill, the money went oldest-first as at the date it was
 * received. At MVRA the October bills became tax invoices on 7 December, after
 * the 13 November receipts, so none of them was reached: the money went to
 * the opening arrears or sat as an advance, and every member's portal showed
 * October unpaid.
 *
 * `namedInvoice` is what a receipt request now uses when it is approved.
 * `settleNamedInvoices` corrects receipts already recorded, one payment at a
 * time: it moves what the payment put on other documents (or holds as an
 * advance) onto the named invoice, up to what that invoice still owes. The
 * flat's total owed does not change; the other documents go back to owing
 * what they owed before. Each move is one balanced journal entry dated the
 * day of the correction, keyed on the payment so it is never made twice, and
 * audited.
 */

import type { Queryable } from './pg';
import { A, accountBalance, outstandingDocuments, postEntry, type Leg } from './posting';
import { lockFlatBalance } from './series';
import { audit } from './audit';

/**
 * The flat's open tax invoice named in `reason`, matched as a whole number so
 * /1 does not match /12. Null when none or more than one is named.
 */
export async function namedInvoice(
  tx: Queryable, societyId: string, flatId: string, reason: string,
): Promise<string | null> {
  const open = await outstandingDocuments(tx, { societyId, flatId });
  const hits = open.filter(d => namesNumber(reason, d.taxInvoiceNo));
  return hits.length === 1 ? hits[0].documentId : null;
}

export function namesNumber(text: string, number: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(number, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : text.charAt(at - 1);
    const after = text.charAt(at + number.length);
    if (!/[A-Za-z0-9/-]/.test(before) && !/[A-Za-z0-9]/.test(after)) return true;
    from = at + 1;
  }
}

export interface SettleLine {
  readonly flatNo: string;
  readonly receiptNo: string;
  readonly paymentId: string;
  readonly invoiceNo: string | null;
  /** What moves onto the named invoice, by where it was. */
  readonly fromAdvance: number;
  readonly fromDocuments: ReadonlyArray<{ docRef: string; amount: number }>;
  readonly outcome: 'moved' | 'would-move' | 'already-settled' | 'no-invoice-named' | 'nothing-to-move';
}

/** The approved receipt requests whose payment still stands, oldest first. */
async function candidates(tx: Queryable, societyId: string) {
  const r = await tx.query<{
    payment_id: string; receipt_no: string; flat_id: string; flat_no: string; reason: string; amount: string;
  }>(
    `SELECT p.id AS payment_id, p.receipt_no, p.flat_id, f.flat_no, rr.reason, p.amount::text
       FROM receipt_requests rr
       JOIN payments p ON p.id = rr.result_payment_id
       JOIN flats f ON f.id = p.flat_id
       JOIN journal_entries e ON e.id = p.posted_entry_id
      WHERE rr.society_id = $1 AND rr.kind = 'add' AND rr.decision = 'approved'
        AND e.reversed_by IS NULL
      ORDER BY p.received_on, p.receipt_no`,
    [societyId],
  );
  return r.rows;
}

/**
 * One payment. Takes the flat's balance lock; the caller owns the
 * transaction. With `apply` false nothing is written.
 */
async function settleOne(
  tx: Queryable,
  input: {
    societyId: string; on: string; apply: boolean; label: string; requestId: string;
    payment: { payment_id: string; receipt_no: string; flat_id: string; flat_no: string; reason: string };
  },
): Promise<SettleLine> {
  const p = input.payment;
  const base = { flatNo: p.flat_no, receiptNo: p.receipt_no, paymentId: p.payment_id };
  // The lock writes a row, which a read-only dry run cannot; it reads only.
  if (input.apply) await lockFlatBalance(tx, { societyId: input.societyId, flatId: p.flat_id });

  const named = await namedInvoice(tx, input.societyId, p.flat_id, p.reason);
  if (named === null) {
    const anyNamed = (await tx.query<{ tax_invoice_no: string }>(
      `SELECT tax_invoice_no FROM billing_documents
        WHERE society_id = $1 AND flat_id = $2 AND state = 'tax-invoice' AND tax_invoice_no IS NOT NULL`,
      [input.societyId, p.flat_id],
    )).rows.find(d => namesNumber(p.reason, d.tax_invoice_no));
    return {
      ...base, invoiceNo: anyNamed?.tax_invoice_no ?? null, fromAdvance: 0, fromDocuments: [],
      outcome: anyNamed === undefined ? 'no-invoice-named' : 'already-settled',
    };
  }
  const invoice = (await outstandingDocuments(tx, { societyId: input.societyId, flatId: p.flat_id }))
    .find(d => d.documentId === named);
  const owed = invoice?.outstanding ?? 0;
  const invoiceNo = invoice?.taxInvoiceNo ?? null;

  const rows = (await tx.query<{ id: string; document_id: string | null; amount: string; doc_ref: string | null }>(
    `SELECT a.id::text, a.document_id, a.amount::text, d.tax_invoice_no AS doc_ref
       FROM receipt_allocations a LEFT JOIN billing_documents d ON d.id = a.document_id
      WHERE a.payment_id = $1 AND (a.document_id IS NULL OR a.document_id <> $2)
      ORDER BY (a.document_id IS NOT NULL), a.id`,
    [p.payment_id, named],
  )).rows;

  // An advance slice moves only as far as the flat still holds the advance:
  // some of it may have been applied to another bill since.
  let advanceHeld = await accountBalance(tx, {
    societyId: input.societyId, code: A.MEMBER_ADVANCE, party: p.flat_no,
  });
  let left = owed;
  const moves: Array<{ rowId: string; whole: boolean; amount: number; documentId: string | null; docRef: string | null }> = [];
  for (const row of rows) {
    if (left <= 0) break;
    const amount = Number(row.amount);
    const cap = row.document_id === null ? Math.min(amount, Math.max(advanceHeld, 0)) : amount;
    const take = Math.min(cap, left);
    if (take <= 0) continue;
    if (row.document_id === null) advanceHeld -= take;
    moves.push({ rowId: row.id, whole: take === amount, amount: take, documentId: row.document_id, docRef: row.doc_ref });
    left -= take;
  }
  const fromAdvance = moves.filter(m => m.documentId === null).reduce((s, m) => s + m.amount, 0);
  const byDoc = new Map<string, number>();
  for (const m of moves) {
    if (m.documentId !== null) byDoc.set(m.docRef as string, (byDoc.get(m.docRef as string) ?? 0) + m.amount);
  }
  const fromDocuments = [...byDoc].map(([docRef, amount]) => ({ docRef, amount }));
  const total = fromAdvance + fromDocuments.reduce((s, d) => s + d.amount, 0);
  if (total === 0) {
    return { ...base, invoiceNo, fromAdvance: 0, fromDocuments: [], outcome: owed === 0 ? 'already-settled' : 'nothing-to-move' };
  }
  if (!input.apply) return { ...base, invoiceNo, fromAdvance, fromDocuments, outcome: 'would-move' };

  const legs: Leg[] = [];
  if (fromAdvance > 0) {
    legs.push({
      accountCode: A.MEMBER_ADVANCE, debit: fromAdvance, credit: 0, party: p.flat_no,
      docRef: p.receipt_no, memo: `${p.receipt_no} advance set against ${invoiceNo}`,
    });
  }
  for (const d of fromDocuments) {
    legs.push({
      accountCode: A.MAINTENANCE_RECEIVABLE, debit: d.amount, credit: 0, party: p.flat_no,
      docRef: d.docRef, memo: `${p.receipt_no} moved from ${d.docRef} to ${invoiceNo}`,
    });
  }
  legs.push({
    accountCode: A.MAINTENANCE_RECEIVABLE, debit: 0, credit: total, party: p.flat_no,
    docRef: invoiceNo as string, memo: `${p.receipt_no} against ${invoiceNo}`,
  });
  const entryId = await postEntry(tx, {
    societyId: input.societyId,
    entryDate: input.on,
    narration:
      `Receipt ${p.receipt_no} — flat ${p.flat_no} set against ${invoiceNo}, the invoice it was paid for ` +
      `(${fromDocuments.map(d => d.docRef).concat(fromAdvance > 0 ? ['advance'] : []).join(', ')} back as before)`,
    sourceKind: 'advance-adjustment',
    sourceRef: p.receipt_no,
    idempotencyKey: `settle-named:${p.payment_id}`,
    postedBy: null,
    postedByLabel: input.label,
    legs,
  });
  if (entryId === null) return { ...base, invoiceNo, fromAdvance: 0, fromDocuments: [], outcome: 'already-settled' };

  for (const m of moves) {
    if (m.whole) {
      await tx.query('UPDATE receipt_allocations SET document_id = $2, head = $3 WHERE id = $1::bigint',
        [m.rowId, named, 'maintenance']);
    } else {
      await tx.query('UPDATE receipt_allocations SET amount = amount - $2 WHERE id = $1::bigint', [m.rowId, m.amount]);
      await tx.query(
        'INSERT INTO receipt_allocations (payment_id, document_id, amount, head) VALUES ($1,$2,$3,$4)',
        [p.payment_id, named, m.amount, 'maintenance'],
      );
    }
  }
  await audit(tx, {
    societyId: input.societyId, actorUser: null, actorLabel: input.label,
    action: 'payment.settle-named', subjectTable: 'payments', subjectId: p.payment_id,
    detail: { receiptNo: p.receipt_no, flatNo: p.flat_no, invoiceNo, fromAdvance, fromDocuments, entryId },
    requestId: input.requestId,
  });
  return { ...base, invoiceNo, fromAdvance, fromDocuments, outcome: 'moved' };
}

export interface SettleRun {
  readonly lines: SettleLine[];
  readonly remaining: number;
}

/**
 * Every approved receipt request of the society. Each payment is its own
 * transaction when applying, so one refusal does not undo the rest; stops
 * at `budgetMs` and reports how many are left, for the caller to call again.
 */
export async function settleNamedInvoices(
  pool: { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> },
  input: { societyId: string; apply: boolean; label: string; requestId: string; budgetMs: number },
): Promise<SettleRun> {
  const started = Date.now();
  const { list, on } = await pool.transaction(async (tx) => {
    if (!input.apply) await tx.query('SET TRANSACTION READ ONLY');
    const today = (await tx.query<{ d: string }>(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
    return { list: await candidates(tx, input.societyId), on: today };
  });
  const lines: SettleLine[] = [];
  let i = 0;
  for (; i < list.length; i++) {
    if (Date.now() - started > input.budgetMs) break;
    lines.push(await pool.transaction(async (tx) => {
      if (!input.apply) await tx.query('SET TRANSACTION READ ONLY');
      return settleOne(tx, { societyId: input.societyId, on, apply: input.apply, label: input.label, requestId: input.requestId, payment: list[i] });
    }));
  }
  return { lines, remaining: list.length - i };
}
