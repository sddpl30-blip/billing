/**
 * Issuing tax invoices in bulk: for one flat's bill, or for every released
 * bill of a month.
 *
 * Each invoice is issued in its own transaction, so one flat's failure (an
 * unapproved GST treatment, say) never undoes the others. The copy of the PDF
 * is rendered and stored in the same transaction as the number and the ledger
 * entry, which is what freezes it: the owner's name, GSTIN and the figures on
 * it are the ones at issue, and a reprint serves that stored copy.
 *
 * Nothing here sends an e-mail. Issuing and sending are separate steps so the
 * office can look at the invoices before anyone receives one.
 */

import { audit } from './audit';
import { settleAdvanceFor } from './advances';
import { generateDocument } from './documents';
import { convertToTaxInvoice } from './posting';
import type { PgPool } from './pg';
import { gstTreatment, invoicePrefix } from './settings';

export interface IssueInput {
  readonly societyId: string;
  readonly documentId: string;
  readonly on: string;
  readonly because: 'payment-received' | 'due-date-reached' | 'manual';
  readonly postedBy: string | null;
  readonly postedByLabel: string;
  readonly requestId: string;
}

export async function issueTaxInvoice(
  pool: PgPool, input: IssueInput,
): Promise<{ taxInvoiceNo: string; gross: number }> {
  return pool.transaction(async (tx) => {
    const converted = await convertToTaxInvoice(tx, {
      societyId: input.societyId, documentId: input.documentId, on: input.on, because: input.because,
      postedBy: input.postedBy, postedByLabel: input.postedByLabel,
      gst: await gstTreatment(tx, input.societyId), invoicePrefix: await invoicePrefix(tx, input.societyId),
    });
    const advance = await settleAdvanceFor(tx, {
      societyId: input.societyId, documentId: input.documentId, on: input.on,
      postedBy: input.postedBy, postedByLabel: input.postedByLabel,
    });
    // The copy of record, stored now.
    await generateDocument(tx, {
      societyId: input.societyId, kind: 'tax-invoice', documentId: input.documentId, asAt: input.on, reprint: false,
    });
    await audit(tx, {
      societyId: input.societyId, actorUser: input.postedBy, actorLabel: input.postedByLabel,
      action: 'billing.convert', subjectTable: 'billing_documents', subjectId: input.documentId,
      detail: {
        taxInvoiceNo: converted.taxInvoiceNo, grossPaise: converted.gross, because: input.because,
        ...(advance === null ? {} : { advanceAppliedPaise: advance.appliedPaise }),
      },
      requestId: input.requestId,
    });
    return { taxInvoiceNo: converted.taxInvoiceNo, gross: converted.gross };
  });
}

export interface PeriodIssueResult {
  readonly issued: number;
  readonly failed: number;
  readonly alreadyIssued: number;
  /** Left for the next press because the time budget ran out. */
  readonly remaining: number;
  readonly results: ReadonlyArray<
    { flatNo: string; ok: true; taxInvoiceNo: string } | { flatNo: string; ok: false; error: string }
  >;
}

/**
 * Issues a tax invoice for every released bill of a period that does not have
 * one yet. Approved-but-unreleased and draft bills are left alone: a bill that
 * has not gone out is not yet a supply.
 */
export async function issueForPeriod(
  pool: PgPool,
  input: {
    societyId: string; period: string; on: string; postedBy: string | null; postedByLabel: string; requestId: string;
    /** Stop starting new ones after this moment (Date.now() ms), so one request never outlives the platform's limit. */
    deadline?: number;
  },
): Promise<PeriodIssueResult> {
  const docs = await pool.query<{ id: string; flat_no: string; state: string }>(
    `SELECT d.id, f.flat_no, d.state
       FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.society_id = $1 AND d.period = $2 AND d.opening_batch_id IS NULL
        AND d.state IN ('released', 'tax-invoice')
        -- The ICICI demo flat (docs/neon/demo-1-live.sql) never gets a tax invoice.
        AND f.flat_no <> 'DEMO-1'
      ORDER BY f.flat_no`,
    [input.societyId, input.period],
  );
  const results: Array<{ flatNo: string; ok: true; taxInvoiceNo: string } | { flatNo: string; ok: false; error: string }> = [];
  let alreadyIssued = 0;
  let remaining = 0;
  for (const doc of docs.rows) {
    if (doc.state === 'tax-invoice') { alreadyIssued += 1; continue; }
    if (input.deadline !== undefined && Date.now() > input.deadline) { remaining += 1; continue; }
    try {
      const done = await issueTaxInvoice(pool, {
        societyId: input.societyId, documentId: doc.id, on: input.on, because: 'manual',
        postedBy: input.postedBy, postedByLabel: input.postedByLabel, requestId: input.requestId,
      });
      results.push({ flatNo: doc.flat_no, ok: true, taxInvoiceNo: done.taxInvoiceNo });
    } catch (err) {
      results.push({ flatNo: doc.flat_no, ok: false, error: err instanceof Error ? err.message : 'failed' });
    }
  }
  const issued = results.filter(r => r.ok).length;
  return { issued, failed: results.length - issued, alreadyIssued, remaining, results };
}
