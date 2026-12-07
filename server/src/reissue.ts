/**
 * Re-issuing a month's tax invoices that went out with a wrong detail on them
 * (the association's address), under new numbers, with the correct details.
 *
 * An issued tax invoice is never edited (migration 019). It is cancelled with
 * a credit note, and the same bill is issued again as a new tax invoice. For
 * each old invoice, in one transaction:
 *
 *   1. what was already paid or applied against it (receipts, advances) is
 *      moved back to the flat's advance, so the old invoice is fully open;
 *   2. the old invoice is cancelled: its entry is reversed and a credit note
 *      records the reversal in the GST register (the existing cancellation);
 *   3. the same bill (same lines, same PI date and due date) is issued again,
 *      converted to a tax invoice under the current series, and the flat's
 *      advance is set against it, so a paid flat is still paid;
 *   4. the new PDF is rendered and stored, carrying the society profile as it
 *      is now;
 *   5. the old invoice's cancellation reason names the new number, and the
 *      audit trail records the pair.
 *
 * The new amount must equal the old one; a bill whose GST would come out
 * different under today's settings is left alone and reported. So is an
 * invoice with a credit or debit note against it, which needs a person.
 * Nothing is e-mailed here.
 */

import type { PgPool, Queryable } from './pg';
import { A, accountBalance, computeBillTax, convertToTaxInvoice, financialYearStart, postEntry, reverseEntry, taxInvoiceSeries, type BillLine } from './posting';
import { settleAdvanceFor } from './advances';
import { cancellationCreditNote, generateDocument } from './documents';
import { gstTreatment, invoicePrefix } from './settings';
import { lockFlatBalance } from './series';
import { audit } from './audit';
import { ownerMailSql, recipientsOf } from './contactEmails';

export interface ReissueCandidate {
  readonly documentId: string;
  readonly flatId: string;
  readonly flatNo: string;
  readonly taxInvoiceNo: string;
  readonly proformaNo: string;
  readonly grossPaise: number;
  readonly settledPaise: number;
  readonly newGrossPaise: number;
  readonly emails: string[];
  /** Why it would be left alone, or null when it can be re-issued. */
  readonly blocked: string | null;
}

/** Tax invoices of the period not in the current series: the ones to re-issue. */
export async function reissueCandidates(
  q: Queryable, input: { societyId: string; period: string; on: string },
): Promise<{ stem: string; candidates: ReissueCandidate[] }> {
  const stem = taxInvoiceSeries(await invoicePrefix(q, input.societyId), financialYearStart(input.on)).stem;
  const gst = await gstTreatment(q, input.societyId);
  const rows = await q.query<{
    id: string; flat_id: string; flat_no: string; tax_invoice_no: string; proforma_no: string; gross: string;
    outstanding: string; notes: string; recipients: string | null;
  }>(
    `SELECT d.id, d.flat_id, f.flat_no, d.tax_invoice_no, d.proforma_no, d.gross::text,
            COALESCE((SELECT SUM(p.debit - p.credit) FROM journal_postings p
                       WHERE p.society_id = d.society_id AND p.account_code = '1100' AND p.doc_ref = d.tax_invoice_no), 0)::text AS outstanding,
            (SELECT count(*) FROM invoice_adjustments a WHERE a.document_id = d.id)::text AS notes,
            (SELECT ${await ownerMailSql(q)} FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
              WHERE fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL LIMIT 1) AS recipients
       FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.society_id = $1 AND d.period = $2 AND d.state = 'tax-invoice' AND d.opening_batch_id IS NULL
        AND f.flat_no <> 'DEMO-1' AND d.tax_invoice_no NOT LIKE $3
      ORDER BY d.tax_invoice_no`,
    [input.societyId, input.period, `${stem}/%`],
  );
  const candidates: ReissueCandidate[] = [];
  for (const r of rows.rows) {
    const lines = (await q.query<{ head: string; amount: string; taxable: string }>(
      'SELECT head, amount::text, taxable::text FROM billing_document_lines WHERE document_id = $1 ORDER BY position', [r.id],
    )).rows.map(l => ({ head: l.head as BillLine['head'], amount: Number(l.amount), taxable: l.taxable === 't' || l.taxable === 'true' }));
    const net = lines.reduce((sum, l) => sum + l.amount, 0);
    const newGross = net + computeBillTax(lines, gst).total;
    const gross = Number(r.gross);
    const settled = gross - Number(r.outstanding);
    let blocked: string | null = null;
    if (Number(r.notes) > 0) blocked = 'a credit or debit note is recorded against it; correct it by hand';
    else if (settled < 0) blocked = 'more is owed on it than it was issued for; check it by hand';
    else if (newGross !== gross) blocked = `today's GST settings give ${newGross / 100} instead of ${gross / 100}; re-issuing would change the amount`;
    else if (gst.chargeGst && !gst.approved) blocked = 'the GST treatment is not signed off';
    candidates.push({
      documentId: r.id, flatId: r.flat_id, flatNo: r.flat_no, taxInvoiceNo: r.tax_invoice_no, proformaNo: r.proforma_no,
      grossPaise: gross, settledPaise: settled, newGrossPaise: newGross,
      emails: r.recipients === null ? [] : recipientsOf(r.recipients), blocked,
    });
  }
  return { stem, candidates };
}

/** A proforma number for the re-issued bill: the old one, marked. */
async function reissueProformaNo(tx: Queryable, societyId: string, old: string): Promise<string> {
  for (let n = 1; n < 100; n += 1) {
    const candidate = `${old}-R${n}`;
    const taken = await tx.query('SELECT 1 FROM billing_documents WHERE society_id = $1 AND proforma_no = $2', [societyId, candidate]);
    if (taken.rows.length === 0) return candidate;
  }
  throw new Error(`No free re-issue number for ${old}.`);
}

/** Cancels one old invoice and issues its bill again. Runs in the caller's transaction. */
export async function reissueOne(
  tx: Queryable,
  input: {
    societyId: string; documentId: string; on: string; reason: string;
    userId: string; userLabel: string; requestId: string;
  },
): Promise<{ oldNo: string; newNo: string; newDocumentId: string; flatNo: string; grossPaise: number; movedPaise: number }> {
  const old = (await tx.query<{
    flat_id: string; flat_no: string; tax_invoice_no: string; proforma_no: string; posted_entry_id: string;
    period: string; issued_on: string; due_on: string; gross: string; estimated_tax: string; approved_by: string | null;
    approved_on: string | null; state: string;
  }>(
    `SELECT d.flat_id, f.flat_no, d.tax_invoice_no, d.proforma_no, d.posted_entry_id, d.period, d.issued_on::text,
            d.due_on::text, d.gross::text, d.estimated_tax::text, d.approved_by, d.approved_on::text, d.state
       FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.id = $1 AND d.society_id = $2 FOR UPDATE OF d`,
    [input.documentId, input.societyId],
  )).rows[0];
  if (old === undefined || old.state !== 'tax-invoice') throw new Error('Not an issued tax invoice (already re-issued?).');
  await lockFlatBalance(tx, { societyId: input.societyId, flatId: old.flat_id });

  // 1. What was paid or applied against it goes back to the flat's advance.
  const gross = Number(old.gross);
  const outstanding = await accountBalance(tx, { societyId: input.societyId, code: A.MAINTENANCE_RECEIVABLE, docRef: old.tax_invoice_no });
  const moved = gross - outstanding;
  if (moved < 0) throw new Error(`${old.tax_invoice_no}: more is owed than it was issued for.`);
  if (moved > 0) {
    const entry = await postEntry(tx, {
      societyId: input.societyId, entryDate: input.on,
      narration: `Payments on ${old.tax_invoice_no} (flat ${old.flat_no}) held as advance while the invoice is re-issued: ${input.reason}`,
      sourceKind: 'advance-adjustment', sourceRef: old.tax_invoice_no,
      idempotencyKey: `reissue-unapply:${input.documentId}`,
      postedBy: input.userId, postedByLabel: input.userLabel,
      legs: [
        { accountCode: A.MAINTENANCE_RECEIVABLE, debit: moved, credit: 0, party: old.flat_no, docRef: old.tax_invoice_no, memo: 'Settlement moved to advance for re-issue' },
        { accountCode: A.MEMBER_ADVANCE, debit: 0, credit: moved, party: old.flat_no, docRef: old.tax_invoice_no, memo: 'Held for the re-issued invoice' },
      ],
    });
    if (entry === null) throw new Error(`${old.tax_invoice_no}: its payments were already moved.`);
  }

  // 2. Cancel: reverse the entry, credit note in the GST register.
  const reversalId = await reverseEntry(tx, {
    societyId: input.societyId, entryId: old.posted_entry_id, date: input.on,
    reason: `Cancellation of ${old.tax_invoice_no} for re-issue: ${input.reason}`,
    postedBy: input.userId, postedByLabel: input.userLabel,
  });
  const creditNoteNo = await cancellationCreditNote(tx, {
    societyId: input.societyId, documentId: input.documentId, reversalEntryId: reversalId,
    on: input.on, reason: `Re-issue: ${input.reason}`, by: input.userId,
  });
  await tx.query(
    `UPDATE billing_documents SET state = 'cancelled', cancelled_by = $1, cancelled_reason = $2 WHERE id = $3`,
    [input.userId, `Re-issue: ${input.reason}`, input.documentId],
  );

  // 3. The same bill again: same lines, same PI date and due date, same approval.
  const proformaNo = await reissueProformaNo(tx, input.societyId, old.proforma_no);
  const newId = (await tx.query<{ id: string }>(
    `INSERT INTO billing_documents (society_id, proforma_no, flat_id, period, estimated_tax, gross, issued_on, due_on, state, approved_by, approved_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::date,'released',$9,$10::date) RETURNING id`,
    [input.societyId, proformaNo, old.flat_id, old.period, old.estimated_tax, old.gross, old.issued_on, old.due_on,
     old.approved_by ?? input.userId, old.approved_on ?? old.issued_on],
  )).rows[0].id;
  await tx.query(
    `INSERT INTO billing_document_lines (document_id, head, amount, taxable, position)
     SELECT $1, head, amount, taxable, position FROM billing_document_lines WHERE document_id = $2 ORDER BY position`,
    [newId, input.documentId],
  );
  const converted = await convertToTaxInvoice(tx, {
    societyId: input.societyId, documentId: newId, on: input.on, because: 'manual',
    postedBy: input.userId, postedByLabel: input.userLabel,
    gst: await gstTreatment(tx, input.societyId), invoicePrefix: await invoicePrefix(tx, input.societyId),
  });
  if (converted.gross !== gross) {
    throw new Error(`${old.tax_invoice_no}: the re-issued amount ${converted.gross / 100} differs from ${gross / 100}.`);
  }
  await settleAdvanceFor(tx, {
    societyId: input.societyId, documentId: newId, on: input.on, postedBy: input.userId, postedByLabel: input.userLabel,
  });

  // 4. The pair on the old record, before the new PDF, which names what it replaces.
  await tx.query(
    `UPDATE billing_documents SET cancelled_reason = $2 WHERE id = $1`,
    [input.documentId, `Re-issued as ${converted.taxInvoiceNo} (credit note ${creditNoteNo ?? '-'}): ${input.reason}`],
  );

  // 5. The new PDF, as the profile now stands.
  await generateDocument(tx, { societyId: input.societyId, kind: 'tax-invoice', documentId: newId, asAt: input.on, reprint: false });

  await audit(tx, {
    societyId: input.societyId, actorUser: input.userId, actorLabel: input.userLabel,
    action: 'tax-invoice.reissue', subjectTable: 'billing_documents', subjectId: newId,
    detail: {
      oldDocumentId: input.documentId, oldNo: old.tax_invoice_no, newNo: converted.taxInvoiceNo, creditNoteNo,
      flatNo: old.flat_no, grossPaise: gross, movedToAdvancePaise: moved, reason: input.reason,
    },
    requestId: input.requestId,
  });
  return { oldNo: old.tax_invoice_no, newNo: converted.taxInvoiceNo, newDocumentId: newId, flatNo: old.flat_no, grossPaise: gross, movedPaise: moved };
}

/**
 * Dry-run of one: does the whole re-issue inside a transaction, renders the
 * new PDF, and rolls everything back. Nothing is kept.
 */
export async function reissueSample(
  pool: PgPool,
  input: { societyId: string; documentId: string; on: string; reason: string; userId: string; userLabel: string; requestId: string },
): Promise<{ pdf: Buffer; oldNo: string; newNo: string }> {
  const ROLLBACK = new Error('dry-run rollback');
  let captured: { pdf: Buffer; oldNo: string; newNo: string } | null = null;
  try {
    await pool.transaction(async (tx) => {
      const done = await reissueOne(tx, input);
      const pdf = await generateDocument(tx, { societyId: input.societyId, kind: 'tax-invoice', documentId: done.newDocumentId, asAt: input.on, reprint: true });
      captured = { pdf: pdf.pdf, oldNo: done.oldNo, newNo: done.newNo };
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  if (captured === null) throw new Error('The sample could not be made.');
  return captured;
}

/** The old and new numbers of every re-issue so far, for a period. */
export async function reissueMapping(
  q: Queryable, input: { societyId: string; period: string },
): Promise<Array<{ flatNo: string; oldNo: string; newNo: string; creditNoteNo: string | null; grossPaise: number; at: string }>> {
  const rows = await q.query<{ detail: string; at: string }>(
    `SELECT a.detail::text AS detail, a.at::text FROM audit_log a
       JOIN billing_documents d ON d.id::text = a.subject_id
      WHERE a.society_id = $1 AND a.action = 'tax-invoice.reissue' AND d.period = $2
      ORDER BY a.detail->>'oldNo'`,
    [input.societyId, input.period],
  );
  return rows.rows.map(r => {
    const d = JSON.parse(r.detail) as { flatNo: string; oldNo: string; newNo: string; creditNoteNo: string | null; grossPaise: number };
    return { flatNo: d.flatNo, oldNo: d.oldNo, newNo: d.newNo, creditNoteNo: d.creditNoteNo ?? null, grossPaise: d.grossPaise, at: r.at };
  });
}
